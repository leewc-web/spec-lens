import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { config, files, type RepoConfig } from "../config.ts"
import { embed } from "../ollama.ts"
import type { IndexMeta } from "../types.ts"
import { searchText } from "./chunk.ts"
import { collectChunks } from "./repos.ts"

const BATCH = 32

/**
 * Builds data/<repo>/. The app repos take hours to embed, so vectors are appended batch by batch to
 * `*.next` files and a rerun continues where the last one stopped. The previous index stays in
 * place, and usable, until the new one is complete.
 */
async function indexRepo(repo: RepoConfig) {
  const { commit, repoUrl, chunks, sourceFiles, docFiles } = collectChunks(repo, process.env.INDEX_FETCH !== "0")
  console.log(`${repo.name} ${repo.ref} @ ${commit.slice(0, 9)}: ${sourceFiles} source + ${docFiles} docs → ${chunks.length} chunks`)

  const out = files(repo.name)
  const next = { chunks: `${out.chunks}.next`, vectors: `${out.vectors}.next`, progress: `${out.meta}.next` }
  fs.mkdirSync(path.dirname(out.chunks), { recursive: true })

  const body = chunks.map((c) => JSON.stringify(c)).join("\n")
  const digest = createHash("sha1").update(config.embedModel).update(body).digest("hex")
  const progress: { digest: string; dim: number } | null = fs.existsSync(next.progress) ? JSON.parse(fs.readFileSync(next.progress, "utf8")) : null

  let dim = 0
  let done = 0
  if (progress?.digest === digest && fs.existsSync(next.vectors)) {
    dim = progress.dim
    done = Math.floor(fs.statSync(next.vectors).size / (dim * 4))
    fs.truncateSync(next.vectors, done * dim * 4) // drop a half-written batch
    console.log(`continuing from ${done}/${chunks.length}`)
  } else {
    fs.writeFileSync(next.chunks, body)
    fs.writeFileSync(next.vectors, "")
  }

  for (let i = done; i < chunks.length; i += BATCH) {
    const vectors = await embed(chunks.slice(i, i + BATCH).map((c) => searchText(c)))
    if (!dim) {
      dim = vectors[0].length
      fs.writeFileSync(next.progress, JSON.stringify({ digest, dim }))
    }
    const flat = new Float32Array(vectors.length * dim)
    vectors.forEach((v, n) => {
      const norm = Math.hypot(...v) || 1
      v.forEach((x, j) => (flat[n * dim + j] = x / norm))
    })
    fs.appendFileSync(next.vectors, Buffer.from(flat.buffer))
    process.stdout.write(`\rembedding ${Math.min(i + BATCH, chunks.length)}/${chunks.length}`)
  }
  process.stdout.write("\n")

  fs.renameSync(next.chunks, out.chunks)
  fs.renameSync(next.vectors, out.vectors)
  const meta: IndexMeta = { commit, ref: repo.ref, repoUrl, embedModel: config.embedModel, dim, count: chunks.length, createdAt: new Date().toISOString() }
  fs.writeFileSync(out.meta, JSON.stringify(meta, null, 2))
  fs.rmSync(next.progress)
  console.log(`saved → ${path.dirname(out.chunks)}`)
}

/** `npm run index` builds every repo; `npm run index -- mobile-android` only the ones named. */
async function main() {
  const names = process.argv.slice(2)
  const unknown = names.filter((n) => !config.repos.some((r) => r.name === n))
  if (unknown.length) throw new Error(`unknown repo: ${unknown.join(", ")} (known: ${config.repos.map((r) => r.name).join(", ")})`)
  for (const repo of config.repos.filter((r) => !names.length || names.includes(r.name))) await indexRepo(repo)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
