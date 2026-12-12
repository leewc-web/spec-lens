import fs from "node:fs"
import { files } from "../config.ts"
import { searchText } from "../indexer/chunk.ts"
import { embed } from "../ollama.ts"
import type { Chunk, IndexMeta } from "../types.ts"
import { tokenize } from "./tokenize.ts"

// Qwen3-Embedding expects an instruction on the query side only (documents are embedded as-is).
const QUERY_INSTRUCTION =
  "Instruct: Given a Korean question about a frontend codebase, retrieve the code that defines or uses the answer\nQuery: "

/** Which packages a question is about. Webview code imports core, so core always comes along. */
const PACKAGE_ALIASES: [RegExp, string[]][] = [
  [/웹뷰|webview|앱 ?안|인앱/i, ["wowpass-webview", "core"]],
  [/웹사이트|모바일 ?웹|wowpass 웹|pc ?웹/i, ["wowpass", "core"]],
  [/디자인 ?시스템|design[- ]?system/i, ["design-system"]],
]

export function detectPackages(question: string): string[] | null {
  for (const [re, pkgs] of PACKAGE_ALIASES) if (re.test(question)) return pkgs
  return null
}

class Bm25 {
  private postings = new Map<string, Map<number, number>>()
  private lengths: number[] = []
  private avgLength = 0

  constructor(docs: string[]) {
    docs.forEach((doc, id) => {
      const tokens = tokenize(doc)
      this.lengths.push(tokens.length)
      for (const t of tokens) {
        const p = this.postings.get(t) ?? new Map<number, number>()
        p.set(id, (p.get(id) ?? 0) + 1)
        this.postings.set(t, p)
      }
    })
    this.avgLength = this.lengths.reduce((a, b) => a + b, 0) / docs.length
  }

  score(query: string, k1 = 1.2, b = 0.75): Map<number, number> {
    const scores = new Map<number, number>()
    const n = this.lengths.length
    for (const t of new Set(tokenize(query))) {
      const p = this.postings.get(t)
      if (!p) continue
      const idf = Math.log(1 + (n - p.size + 0.5) / (p.size + 0.5))
      for (const [id, tf] of p) {
        const norm = tf + k1 * (1 - b + (b * this.lengths[id]) / this.avgLength)
        scores.set(id, (scores.get(id) ?? 0) + (idf * tf * (k1 + 1)) / norm)
      }
    }
    return scores
  }
}

const rankOf = (scores: Map<number, number>, allowed: (id: number) => boolean) =>
  [...scores].filter(([id]) => allowed(id)).sort((a, b) => b[1] - a[1]).slice(0, 50).map(([id]) => id)

const TYPE_KINDS = new Set(["enum", "type", "interface"])
const MAX_EXPANDED = 6

export class CodeIndex {
  /** Type-like symbol name → its definition chunks, for one-hop reference expansion. */
  private definitions = new Map<string, Chunk[]>()

  private constructor(
    readonly meta: IndexMeta,
    readonly chunks: Chunk[],
    private vectors: Float32Array,
    private bm25: Bm25,
  ) {
    for (const c of chunks.filter((c) => TYPE_KINDS.has(c.kind))) {
      this.definitions.set(c.symbol, [...(this.definitions.get(c.symbol) ?? []), c])
    }
  }

  /**
   * Hits like `statusToTextMap` only mention `DeliveryOrderStatusEnum.INIT`; the definition itself
   * rarely ranks on its own. Pull in definitions of enums/types the hits reference. Names defined
   * more than once in the repo (e.g. `Props`) are skipped: we cannot tell which one is meant.
   */
  private expand(hits: Chunk[]): Chunk[] {
    const seen = new Set(hits.map((c) => c.id))
    const extra: Chunk[] = []
    for (const hit of hits) {
      for (const name of new Set(hit.code.match(/\b[A-Z][A-Za-z0-9]+\b/g) ?? [])) {
        const defs = this.definitions.get(name)
        if (defs?.length !== 1 || seen.has(defs[0].id) || extra.length >= MAX_EXPANDED) continue
        seen.add(defs[0].id)
        extra.push(defs[0])
      }
    }
    return [...hits, ...extra]
  }

  static load(): CodeIndex {
    const meta: IndexMeta = JSON.parse(fs.readFileSync(files.meta(), "utf8"))
    const chunks: Chunk[] = fs.readFileSync(files.chunks(), "utf8").split("\n").map((l) => JSON.parse(l))
    const buf = fs.readFileSync(files.vectors())
    const vectors = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4)
    return new CodeIndex(meta, chunks, vectors, new Bm25(chunks.map((c) => searchText(c))))
  }

  /** Hybrid search: dense + BM25, merged with reciprocal rank fusion. */
  async search(question: string, topK: number): Promise<Chunk[]> {
    const pkgs = detectPackages(question)
    const allowed = (id: number) => !pkgs || pkgs.includes(this.chunks[id].pkg)

    const [q] = await embed([QUERY_INSTRUCTION + question])
    const qNorm = Math.hypot(...q) || 1
    const { dim } = this.meta
    const dense = new Map<number, number>()
    for (let i = 0; i < this.chunks.length; i++) {
      let dot = 0
      for (let j = 0; j < dim; j++) dot += this.vectors[i * dim + j] * q[j]
      dense.set(i, dot / qNorm)
    }

    const fused = new Map<number, number>()
    for (const ranking of [rankOf(dense, allowed), rankOf(this.bm25.score(question), allowed)]) {
      ranking.forEach((id, rank) => fused.set(id, (fused.get(id) ?? 0) + 1 / (60 + rank)))
    }
    return this.expand([...fused].sort((a, b) => b[1] - a[1]).slice(0, topK).map(([id]) => this.chunks[id]))
  }
}
