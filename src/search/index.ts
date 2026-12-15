import fs from "node:fs"
import { config, files } from "../config.ts"
import { searchText, TYPE_KINDS } from "../indexer/chunk.ts"
import { embed } from "../ollama.ts"
import type { Chunk, IndexMeta } from "../types.ts"
import { tokenize } from "./tokenize.ts"

// Qwen3-Embedding expects an instruction on the query side only (documents are embedded as-is).
const QUERY_INSTRUCTION =
  "Instruct: Given a Korean question about a frontend codebase, retrieve the code that defines or uses the answer\nQuery: "

/** App repos a question names. Letter boundaries keep "ios" from matching inside "kiosk". */
const REPO_ALIASES: [RegExp, string][] = [
  [/안드로이드|(?<![a-z])(?:android|aos)(?![a-z])/i, "mobile-android"],
  [/아이폰|(?<![a-z])ios(?![a-z])/i, "mobile-ios"],
]

/** Which front-service packages a question is about. Webview code imports core, so core always comes along. */
const PACKAGE_ALIASES: [RegExp, string[]][] = [
  // "앱 안" only as its own word ("앱 안에서"), not the start of "앱 안내"
  [/웹뷰|webview|앱 ?안(?=에서|에|의|[^가-힣]|$)|인앱/i, ["wowpass-webview", "core"]],
  [/웹사이트|홈페이지|모바일 ?웹|wowpass 웹|pc ?웹/i, ["wowpass", "core"]],
  [/디자인 ?시스템|design[- ]?system/i, ["design-system"]],
]

const PARTICLE = "(?:에서는|에서|이랑|랑|하고|의|에|은|는|이|가|을|를|도|와|과)?"

export interface Scope {
  /** Repos to search; null = all */
  repos: string[] | null
  /** front-service packages to search; null = all */
  pkgs: string[] | null
  topic: string
}

/**
 * `topic` is the question without the scope word ("웹뷰의 주문 상태는?" → "주문 상태는?"). The
 * scope word already did its job as a package filter. Left in the query it pulls both rankings
 * toward anything that merely says "webview": chunks under packages/wowpass-webview/ outrank the
 * core definitions the question is about (measured: core `OrderStatus` dense #13 → #1 without it),
 * and docs mentioning 웹뷰 fill the keyword ranking.
 */
export function scopeOf(question: string): Scope {
  const without = (text: string, re: RegExp) => text.replace(new RegExp(`(?:${re.source})${PARTICLE}`, `${re.flags}g`), " ").replace(/\s+/g, " ").trim()

  // A named platform wins: "안드로이드 웹뷰는…" asks about the Android app, not the webview package.
  const named = REPO_ALIASES.filter(([re]) => re.test(question))
  if (named.length) {
    const topic = named.reduce((text, [re]) => without(text, re), question)
    return { repos: named.map(([, repo]) => repo), pkgs: null, topic: topic || question }
  }
  for (const [re, pkgs] of PACKAGE_ALIASES) {
    if (re.test(question)) return { repos: ["front-service"], pkgs, topic: without(question, re) || question }
  }
  return { repos: null, pkgs: null, topic: question }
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

const RANKED = 50
const rankOf = (scores: Map<number, number>, allowed: (id: number) => boolean) =>
  [...scores].filter(([id]) => allowed(id)).sort((a, b) => b[1] - a[1]).slice(0, RANKED).map(([id]) => id)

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
  /** "repo:file#Name" → definition chunk, for references resolved through imports. */
  private bySymbol = new Map<string, Chunk>()
  /** "repo:TypeName" → its definitions in that repo, the fallback when a reference was not imported. */
  private typesByName = new Map<string, Chunk[]>()

  private constructor(
    /** Per repo: the commit its chunks were read from */
    readonly metas: Record<string, IndexMeta>,
    readonly chunks: Chunk[],
    private vectors: Float32Array,
    private dim: number,
    private bm25: Bm25,
  ) {
    for (const c of chunks.filter(isExpandable)) {
      // A group's symbol lists only its first few names, so read every declared name from its code.
      const names = c.kind === "group" ? [...c.code.matchAll(/\b(?:const\s+val|val|const|let|var)\s+(\w+)/g)].map((m) => m[1]) : c.symbol.split(", ")
      for (const name of names) this.bySymbol.set(`${c.repo}:${c.file}#${name}`, c)
      const key = `${c.repo}:${c.symbol}`
      if (TYPE_KINDS.has(c.kind)) this.typesByName.set(key, [...(this.typesByName.get(key) ?? []), c])
    }
  }

  /**
   * Hits like `statusToTextMap` only mention `DeliveryOrderStatusEnum.INIT`; the definition itself
   * rarely ranks on its own. Pull in the definitions the hits reference: imports resolved to their
   * file, names defined in the hit's own file, and type names defined exactly once in the hit's repo
   * (an ambiguous `Props` is skipped; the same name in another repo is another platform's type). A definition several hits share is what the question is about,
   * so the most-referenced come first; ties go to the higher-ranked hit.
   */
  private expand(hits: Chunk[]): Chunk[] {
    const inHits = new Set(hits.map((c) => c.id))
    const votes = new Map<Chunk, { count: number; firstHit: number }>()
    hits.forEach((hit, rank) => {
      const referenced = new Set<Chunk>()
      const note = (def: Chunk | undefined) => def && referenced.add(def)
      for (const ref of hit.refs) note(this.bySymbol.get(`${hit.repo}:${ref}`))
      for (const name of new Set(hit.code.match(/\b[A-Za-z_][A-Za-z0-9_]+\b/g) ?? [])) {
        note(this.bySymbol.get(`${hit.repo}:${hit.file}#${name}`))
        const defs = this.typesByName.get(`${hit.repo}:${name}`)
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

  /** Loads every repo index that is complete (has a meta.json) and searches them as one. */
  static load(): CodeIndex {
    const metas: Record<string, IndexMeta> = {}
    const chunks: Chunk[] = []
    const parts: Float32Array[] = []
    for (const { name } of config.repos) {
      const file = files(name)
      if (!fs.existsSync(file.meta)) continue
      metas[name] = JSON.parse(fs.readFileSync(file.meta, "utf8"))
      for (const line of fs.readFileSync(file.chunks, "utf8").split("\n")) chunks.push({ ...JSON.parse(line), repo: name })
      const buf = fs.readFileSync(file.vectors)
      parts.push(new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4))
    }
    const dims = new Set(Object.values(metas).map((m) => m.dim))
    if (dims.size !== 1) throw new Error(`need indexes built with one embedding model under ${config.dataDir}, found dims: ${[...dims].join(", ") || "none"}`)
    const vectors = new Float32Array(parts.reduce((n, p) => n + p.length, 0))
    let offset = 0
    for (const p of parts) {
      vectors.set(p, offset)
      offset += p.length
    }
    return new CodeIndex(metas, chunks, vectors, [...dims][0], new Bm25(chunks.map((c) => searchText(c))))
  }

  /** Hybrid search: dense + BM25, merged with reciprocal rank fusion. */
  async search(question: string, topK: number): Promise<Chunk[]> {
    const { repos, pkgs, topic } = scopeOf(question)

    const [q] = await embed([QUERY_INSTRUCTION + topic])
    const qNorm = Math.hypot(...q) || 1
    const dense = new Map<number, number>()
    for (let i = 0; i < this.chunks.length; i++) {
      let dot = 0
      for (let j = 0; j < this.dim; j++) dot += this.vectors[i * this.dim + j] * q[j]
      dense.set(i, dot / qNorm)
    }
    const keyword = this.bm25.score(topic)

    const top = (count: number, allowed: (c: Chunk) => boolean) => {
      const rankings = [rankOf(dense, (id) => allowed(this.chunks[id])), rankOf(keyword, (id) => allowed(this.chunks[id]))]
      const fused = new Map<number, number>()
      for (const ranking of rankings) {
        ranking.forEach((id, rank) => fused.set(id, (fused.get(id) ?? 0) + 1 / (60 + rank)))
      }
      // A chunk in only one list scores as if it sat just past the end of the other. With nothing
      // for the missing list, the best single-list chunk (1/60) loses to any chunk in both (worst
      // 2/109), so a top dense hit whose text shares no word with the question could fall out.
      for (const [id, score] of fused) {
        if (rankings.filter((ranking) => ranking.includes(id)).length === 1) fused.set(id, score + 1 / (60 + RANKED))
      }
      return [...fused].sort((a, b) => b[1] - a[1]).slice(0, count).map(([id]) => this.chunks[id])
    }
    // Repo-root docs of front-service (CONTEXT.md glossary, ADRs) apply to every package.
    const inScope = (c: Chunk) => (!repos || repos.includes(c.repo)) && (!pkgs || pkgs.includes(c.pkg) || c.pkg === "docs")

    // Several repos share the slots, and the one with the most matching code would take them all,
    // so there are more to share (measured on 47 expected chunks over three repos: 36 found with
    // 12 slots, 37 with 18; with two repos loaded, 33 → 35 of 40).
    const slots = (repos ?? Object.keys(this.metas)).length === 1 ? topK : Math.ceil(topK * 1.5)
    // "iOS랑 안드로이드에서 같아?" needs both sides: each named repo gets its own share of the slots,
    // otherwise whichever platform words the feature closer to the question takes all of them.
    const hits =
      repos && repos.length > 1
        ? repos.flatMap((repo) => top(Math.ceil(slots / repos.length), (c) => c.repo === repo))
        : top(slots, inScope)
    return this.expand(hits)
  }
}
