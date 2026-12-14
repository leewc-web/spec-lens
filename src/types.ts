export interface Chunk {
  id: string
  file: string
  /** packages/<pkg>/… → pkg; repo-root docs → "docs" */
  pkg: string
  /** Folder under src/domains or src/features (e.g. "hotel", "delivery"); null outside them */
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

export interface IndexMeta {
  commit: string
  ref: string
  repoUrl: string | null
  embedModel: string
  dim: number
  count: number
  createdAt: string
}
