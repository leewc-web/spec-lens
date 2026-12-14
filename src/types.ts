export interface Chunk {
  id: string
  /** Repo the chunk comes from: "front-service", "mobile-android", "mobile-ios" */
  repo: string
  file: string
  /** front-service: packages/<pkg>/… → pkg, repo-root docs → "docs". App repos: the repo name */
  pkg: string
  /** Feature folder (e.g. "hotel", "delivery", "balancelimit"); null outside one */
  domain: string | null
  symbol: string
  /** function | const | type | interface | enum | class | export | group | doc */
  kind: string
  /** [index, total] when one large symbol was split into several chunks */
  part?: [number, number]
  startLine: number
  endLine: number
  code: string
  /** i18n keys used in this chunk, resolved to Korean text: "KEY → 문구" */
  i18n: string[]
  /** Imported symbols this chunk uses, resolved to their defining file: "path/to/file.ts#Name" */
  refs: string[]
}

/** A chunk as a file chunker produces it, before the repo it was read from is attached. */
export type FileChunk = Omit<Chunk, "repo">

/** One per repo, next to its chunks and vectors. */
export interface IndexMeta {
  commit: string
  ref: string
  repoUrl: string | null
  embedModel: string
  dim: number
  count: number
  createdAt: string
}
