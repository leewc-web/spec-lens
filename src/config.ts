import path from "node:path"

const env = process.env

export interface RepoConfig {
  name: string
  path: string
  /** Commit to index: a branch on origin, or a SHA to pin it */
  ref: string
}

export const config = {
  repos: [
    { name: "front-service", path: path.resolve(env.REPO_PATH ?? "../front-service"), ref: env.INDEX_REF ?? "origin/main" },
    { name: "mobile-android", path: path.resolve(env.ANDROID_REPO_PATH ?? "../mobile-android"), ref: env.ANDROID_INDEX_REF ?? "origin/develop" },
    { name: "mobile-ios", path: path.resolve(env.IOS_REPO_PATH ?? "../mobile-ios"), ref: env.IOS_INDEX_REF ?? "origin/develop" },
  ] as RepoConfig[],
  dataDir: path.resolve(env.DATA_DIR ?? "./data"),
  ollamaUrl: env.OLLAMA_URL ?? "http://localhost:11434",
  embedModel: env.EMBED_MODEL ?? "qwen3-embedding:4b",
  chatModel: env.CHAT_MODEL ?? "qwen3.5:35b",
  // Ollama's default context window is small; evidence from several files needs more.
  chatContext: Number(env.CHAT_CONTEXT ?? 32768),
  topK: Number(env.TOP_K ?? 12),
  // Comma-separated Slack channel IDs the bot answers in. Empty = everywhere it is invited.
  allowedChannels: (env.ALLOWED_CHANNEL_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
}

/** Each repo has its own index under data/<repo>/, so one can be rebuilt without touching the others. */
export const files = (repo: string) => ({
  chunks: path.join(config.dataDir, repo, "chunks.jsonl"),
  vectors: path.join(config.dataDir, repo, "embeddings.bin"),
  meta: path.join(config.dataDir, repo, "meta.json"),
})
