import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { config, files } from "../config.ts"
import { embed } from "../ollama.ts"
import type { Chunk, IndexMeta } from "../types.ts"
import { chunkFile, searchText } from "./chunk.ts"

const I18N_FILE = "packages/core/src/app/i18n/locales/ko/translation.json"

const EXCLUDE = [
  /\/types\/api\//, // generated OpenAPI types (~57k lines) — would swamp every "status" query
  /\.(test|spec|stories)\.tsx?$/,
  /\/__mocks__\//,
]

const git = (...args: string[]) => execFileSync("git", ["-C", config.repoPath, ...args], { encoding: "utf8" }).trim()

function repoWebUrl(): string | null {
  try {
    const remote = git("remote", "get-url", "origin")
    const m = remote.match(/github\.com[:/](.+?)(\.git)?$/)
    return m ? `https://github.com/${m[1]}` : null
  } catch {
    return null
  }
}

async function main() {
  const commit = git("rev-parse", "HEAD")
  const sourceFiles = git("ls-files", "packages/*/src/**")
    .split("\n")
    .filter((f) => /\.tsx?$/.test(f) && !EXCLUDE.some((re) => re.test(f)))
  const i18n = JSON.parse(fs.readFileSync(path.join(config.repoPath, I18N_FILE), "utf8"))

  const chunks: Chunk[] = sourceFiles.flatMap((file) =>
    chunkFile(file, fs.readFileSync(path.join(config.repoPath, file), "utf8"), i18n),
  )
  console.log(`${sourceFiles.length} files → ${chunks.length} chunks @ ${commit.slice(0, 9)}`)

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
  fs.writeFileSync(files.chunks(), chunks.map((c) => JSON.stringify(c)).join("\n"))
  fs.writeFileSync(files.vectors(), Buffer.from(flat.buffer))
  const meta: IndexMeta = {
    commit,
    repoUrl: repoWebUrl(),
    embedModel: config.embedModel,
    dim,
    count: chunks.length,
    createdAt: new Date().toISOString(),
  }
  fs.writeFileSync(files.meta(), JSON.stringify(meta, null, 2))
  console.log(`saved → ${config.dataDir}`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
