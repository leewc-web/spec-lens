import fs from "node:fs"
import { files } from "../config.ts"
import { searchText, TYPE_KINDS } from "../indexer/chunk.ts"
import { embed } from "../ollama.ts"
import type { Chunk, IndexMeta } from "../types.ts"
import { tokenize } from "./tokenize.ts"

// Qwen3-Embedding expects an instruction on the query side only (documents are embedded as-is).
const QUERY_INSTRUCTION =
  "Instruct: Given a Korean question about a frontend codebase, retrieve the code that defines or uses the answer\nQuery: "

/** Which packages a question is about. Webview code imports core, so core always comes along. */
const PACKAGE_ALIASES: [RegExp, string[]][] = [
  // "앱 안" only as its own word ("앱 안에서"), not the start of "앱 안내"
  [/웹뷰|webview|앱 ?안(?=에서|에|의|[^가-힣]|$)|인앱/i, ["wowpass-webview", "core"]],
  [/웹사이트|모바일 ?웹|wowpass 웹|pc ?웹/i, ["wowpass", "core"]],
  [/디자인 ?시스템|design[- ]?system/i, ["design-system"]],
]

const PARTICLE = "(?:에서|의|에|은|는|이|가|을|를|도)?"

/**
 * `topic` is the question without the scope word ("웹뷰의 주문 상태는?" → "주문 상태는?"). The
 * scope word already did its job as a package filter. Left in the query it pulls both rankings
 * toward anything that merely says "webview": chunks under packages/wowpass-webview/ outrank the
 * core definitions the question is about (measured: core `OrderStatus` dense #13 → #1 without it),
 * and docs mentioning 웹뷰 fill the keyword ranking.
 */
export function scopeOf(question: string): { pkgs: string[] | null; topic: string } {
  for (const [re, pkgs] of PACKAGE_ALIASES) {
    if (!re.test(question)) continue
    const topic = question.replace(new RegExp(`(?:${re.source})${PARTICLE}`, re.flags), " ").trim()
    return { pkgs, topic: topic || question }
  }
  return { pkgs: null, topic: question }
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

const MAX_EXPANDED = 6
/**
 * Definitions worth pulling in next to a hit: types, and small data consts such as status → label
 * maps. Consts holding a function (components like `Text15`, hooks) are not definitions of anything
 * the question asks about; they would only use up the slots.
 */
const isExpandable = (c: Chunk) =>
  !c.part &&
  (TYPE_KINDS.has(c.kind) ||
    ((c.kind === "const" || c.kind === "group") && c.code.length <= 1500 && !/=>|\bfunction\b/.test(c.code)))

export class CodeIndex {
  /** "file#Name" → definition chunk, for references resolved through imports. */
  private bySymbol = new Map<string, Chunk>()
  /** Type name → its definitions anywhere, the fallback when a reference was not imported. */
  private typesByName = new Map<string, Chunk[]>()

  private constructor(
    readonly meta: IndexMeta,
    readonly chunks: Chunk[],
    private vectors: Float32Array,
    private bm25: Bm25,
  ) {
    for (const c of chunks.filter(isExpandable)) {
      // A group's symbol lists only its first few names, so read every declared name from its code.
      const names = c.kind === "group" ? [...c.code.matchAll(/\b(?:const|let|var)\s+(\w+)/g)].map((m) => m[1]) : c.symbol.split(", ")
      for (const name of names) this.bySymbol.set(`${c.file}#${name}`, c)
      if (TYPE_KINDS.has(c.kind)) this.typesByName.set(c.symbol, [...(this.typesByName.get(c.symbol) ?? []), c])
    }
  }

  /**
   * Hits like `statusToTextMap` only mention `DeliveryOrderStatusEnum.INIT`; the definition itself
   * rarely ranks on its own. Pull in the definitions the hits reference: imports resolved to their
   * file, names defined in the hit's own file, and type names defined exactly once in the repo (an
   * ambiguous `Props` is skipped). A definition several hits share is what the question is about,
   * so the most-referenced come first; ties go to the higher-ranked hit.
   */
  private expand(hits: Chunk[]): Chunk[] {
    const inHits = new Set(hits.map((c) => c.id))
    const votes = new Map<Chunk, { count: number; firstHit: number }>()
    hits.forEach((hit, rank) => {
      const referenced = new Set<Chunk>()
      const note = (def: Chunk | undefined) => def && referenced.add(def)
      for (const ref of hit.refs) note(this.bySymbol.get(ref))
      for (const name of new Set(hit.code.match(/\b[A-Za-z_][A-Za-z0-9_]+\b/g) ?? [])) {
        note(this.bySymbol.get(`${hit.file}#${name}`))
        const defs = this.typesByName.get(name)
        if (defs?.length === 1) note(defs[0])
      }
      for (const def of referenced) {
        if (inHits.has(def.id)) continue
        const v = votes.get(def) ?? { count: 0, firstHit: rank }
        v.count++
        votes.set(def, v)
      }
    })
    const extra = [...votes]
      .sort((a, b) => b[1].count - a[1].count || a[1].firstHit - b[1].firstHit)
      .slice(0, MAX_EXPANDED)
      .map(([def]) => def)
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
    const { pkgs, topic } = scopeOf(question)
    // Repo-root docs (CONTEXT.md glossary, ADRs) apply to every package.
    const allowed = (id: number) => !pkgs || pkgs.includes(this.chunks[id].pkg) || this.chunks[id].pkg === "docs"

    const [q] = await embed([QUERY_INSTRUCTION + topic])
    const qNorm = Math.hypot(...q) || 1
    const { dim } = this.meta
    const dense = new Map<number, number>()
    for (let i = 0; i < this.chunks.length; i++) {
      let dot = 0
      for (let j = 0; j < dim; j++) dot += this.vectors[i * dim + j] * q[j]
      dense.set(i, dot / qNorm)
    }

    const fused = new Map<number, number>()
    for (const ranking of [rankOf(dense, allowed), rankOf(this.bm25.score(topic), allowed)]) {
      ranking.forEach((id, rank) => fused.set(id, (fused.get(id) ?? 0) + 1 / (60 + rank)))
    }
    return this.expand([...fused].sort((a, b) => b[1] - a[1]).slice(0, topK).map(([id]) => this.chunks[id]))
  }
}
