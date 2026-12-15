import { config } from "./config.ts"

// Ollama unloads an idle model after 5 minutes by default; questions arrive at random times, so a
// cold reload (measured: first text at 57s cold vs 23s with only the LLM warm) would hit most of
// them. Keep both resident.
const KEEP_ALIVE = -1

async function post<T>(endpoint: string, body: unknown): Promise<T> {
  const res = await fetch(`${config.ollamaUrl}${endpoint}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`Ollama ${endpoint} ${res.status}: ${await res.text()}`)
  return res.json() as Promise<T>
}

export async function embed(inputs: string[]): Promise<number[][]> {
  const { embeddings } = await post<{ embeddings: number[][] }>("/api/embed", {
    model: config.embedModel,
    input: inputs,
    keep_alive: KEEP_ALIVE,
    // The default 32k context makes Ollama reserve ~5GB and evict the LLM when memory is tight.
    // The longest chunk is ~2.3k tokens, so 8k never truncates.
    options: { num_ctx: 8192 },
  })
  return embeddings
}

// Without a cap, a reply that starts repeating itself runs on: one reached ~990k characters. The
// longest real answer measured 1,635 tokens.
const MAX_REPLY_TOKENS = 4096

/** Token counts as Ollama reports them on the last line of the stream. */
export interface Usage {
  inputTokens?: number
  outputTokens?: number
}

/** Streams the reply; `onText` receives the whole text so far after each token. */
export async function chat(
  system: string,
  user: string,
  onText?: (soFar: string) => void,
): Promise<{ text: string; usage: Usage }> {
  const res = await fetch(`${config.ollamaUrl}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: config.chatModel,
      keep_alive: KEEP_ALIVE,
      stream: true,
      think: false,
      options: { num_ctx: config.chatContext, temperature: 0.1, num_predict: MAX_REPLY_TOKENS },
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }),
  })
  if (!res.ok || !res.body) throw new Error(`Ollama /api/chat ${res.status}: ${await res.text()}`)

  // Ollama streams newline-delimited JSON: {"message":{"content":"…"},"done":false}
  let text = ""
  let buffered = ""
  let cut = false
  const usage: Usage = {}
  for await (const piece of res.body.pipeThrough(new TextDecoderStream())) {
    buffered += piece
    const lines = buffered.split("\n")
    buffered = lines.pop() ?? ""
    for (const line of lines.filter(Boolean)) {
      const msg = JSON.parse(line) as {
        message?: { content: string }
        error?: string
        done_reason?: string
        prompt_eval_count?: number
        eval_count?: number
      }
      if (msg.error) throw new Error(`Ollama /api/chat: ${msg.error}`)
      text += msg.message?.content ?? ""
      cut ||= msg.done_reason === "length"
      usage.inputTokens = msg.prompt_eval_count ?? usage.inputTokens
      usage.outputTokens = msg.eval_count ?? usage.outputTokens
      onText?.(text)
    }
  }
  if (cut) {
    // Sent through onText too, so a caller that prints the stream as it arrives shows it.
    text += "\n\n(답변이 길이 상한에 닿아 여기서 끊겼습니다.)"
    onText?.(text)
  }
  return { text: text.replace(/<think>[\s\S]*?<\/think>/g, "").trim(), usage }
}
