import path from "node:path"

const env = process.env

export const config = {
  repoPath: path.resolve(env.REPO_PATH ?? "../front-service"),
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

export const files = {
  chunks: () => path.join(config.dataDir, "chunks.jsonl"),
  vectors: () => path.join(config.dataDir, "embeddings.bin"),
  meta: () => path.join(config.dataDir, "meta.json"),
}
