import fs from "node:fs"
import path from "node:path"
import { config, files as dataFiles } from "../config.ts"
import { embed } from "../ollama.ts"
import type { Chunk, IndexMeta } from "../types.ts"
import { chunkFile, chunkMarkdown, searchText } from "./chunk.ts"
import { openCommit } from "./source.ts"

const I18N_FILE = "packages/core/src/app/i18n/locales/ko/translation.json"

const isSource = (f: string) =>
  /^packages\/[^/]+\/src\/.+\.tsx?$/.test(f) &&
  !/\/types\/api\//.test(f) && // generated OpenAPI types (~57k lines) — would swamp every "status" query
  !/\.(test|spec|stories)\.tsx?$/.test(f) &&
  !/\/__mocks__\//.test(f)

const isDoc = (f: string) =>
  f.endsWith(".md") &&
  !/^(\.claude|\.github|\.agents)\//.test(f) &&
  !/node_modules|CHANGELOG/.test(f) &&
  f !== "static/hosts.md" && // internal hosts/IPs: must not end up in Slack answers
  !f.endsWith("/EMPTY.md")

/** Maps an import specifier to an indexed file, following the repo's tsconfig path aliases. */
function makeResolver(indexed: Set<string>) {
  return (spec: string, from: string): string | null => {
    const pkgDir = from.split("/").slice(0, 2).join("/") // packages/<pkg>
    let base: string
    if (spec.startsWith("@core/")) base = `packages/core/src/${spec.slice("@core/".length)}`
    else if (spec.startsWith("@/component/")) base = `${pkgDir}/src/components/${spec.slice("@/component/".length)}`
    else if (spec.startsWith("@/")) base = `${pkgDir}/src/${spec.slice(2)}`
    else if (spec.startsWith(".")) base = path.posix.join(path.posix.dirname(from), spec)
    else return null
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
      if (indexed.has(candidate)) return candidate
    }
    return null
  }
}

async function main() {
  const ref = process.env.INDEX_REF ?? "origin/main"
  const repo = openCommit(config.repoPath, ref, process.env.INDEX_FETCH !== "0")

  const sourceFiles = repo.files.filter(isSource)
  const docFiles = repo.files.filter(isDoc)
  const contents = repo.readAll([...sourceFiles, ...docFiles, I18N_FILE])
  const ctx = { i18n: JSON.parse(contents.get(I18N_FILE)!), resolve: makeResolver(new Set(sourceFiles)) }

  const chunks: Chunk[] = [
    ...sourceFiles.flatMap((f) => chunkFile(f, contents.get(f)!, ctx)),
    ...docFiles.flatMap((f) => chunkMarkdown(f, contents.get(f)!)),
  ]
  console.log(
    `${ref} @ ${repo.commit.slice(0, 9)}: ${sourceFiles.length} source + ${docFiles.length} docs → ${chunks.length} chunks`,
  )

  const BATCH = 32
  const vectors: number[][] = []
  for (let i = 0; i < chunks.length; i += BATCH) {
    vectors.push(...(await embed(chunks.slice(i, i + BATCH).map((c) => searchText(c)))))
    process.stdout.write(`\rembedding ${Math.min(i + BATCH, chunks.length)}/${chunks.length}`)
  }
  process.stdout.write("\n")

  const dim = vectors[0].length
  const flat = new Float32Array(chunks.length * dim)
  vectors.forEach((v, i) => {
    const norm = Math.hypot(...v) || 1
    v.forEach((x, j) => (flat[i * dim + j] = x / norm))
  })

  fs.mkdirSync(config.dataDir, { recursive: true })
  fs.writeFileSync(dataFiles.chunks(), chunks.map((c) => JSON.stringify(c)).join("\n"))
  fs.writeFileSync(dataFiles.vectors(), Buffer.from(flat.buffer))
  const meta: IndexMeta = {
    commit: repo.commit,
    ref,
    repoUrl: repo.repoWebUrl(),
    embedModel: config.embedModel,
    dim,
    count: chunks.length,
    createdAt: new Date().toISOString(),
  }
  fs.writeFileSync(dataFiles.meta(), JSON.stringify(meta, null, 2))
  console.log(`saved → ${config.dataDir}`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
