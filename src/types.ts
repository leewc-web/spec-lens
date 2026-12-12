export interface Chunk {
  id: string
  file: string
  pkg: string
  symbol: string
  kind: string
  startLine: number
  endLine: number
  code: string
  /** i18n keys used in this chunk, resolved to Korean text: "KEY → 문구" */
  i18n: string[]
}

export interface IndexMeta {
  commit: string
  repoUrl: string | null
  embedModel: string
  dim: number
  count: number
  createdAt: string
}
