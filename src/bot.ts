import bolt from "@slack/bolt"
import { answer } from "./answer.ts"
import { config } from "./config.ts"
import { CodeIndex } from "./search/index.ts"

const UPDATE_EVERY_MS = 1500

const index = CodeIndex.load()
console.log(`index loaded: ${Object.entries(index.metas).map(([repo, m]) => `${repo} ${m.count} chunks @ ${m.commit.slice(0, 9)}`).join(", ")}`)

// Socket Mode: the bot dials out to Slack, so no public URL or open port is needed.
const app = new bolt.App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
  socketMode: true,
})

app.event("app_mention", async ({ event, client }) => {
  if (config.allowedChannels.length && !config.allowedChannels.includes(event.channel)) return

  const question = event.text.replace(/<@[^>]+>/g, "").trim()
  const thread_ts = event.thread_ts ?? event.ts
  if (!question) return

  const pending = await client.chat.postMessage({ channel: event.channel, thread_ts, text: "🔎 코드에서 찾는 중…" })
  const update = (text: string) => client.chat.update({ channel: event.channel, ts: pending.ts!, text })

  // Show the answer while it is being written. chat.update is rate-limited, so send at most one
  // edit per interval, chained so an older partial never lands after a newer one.
  let lastSentAt = 0
  let inFlight: Promise<unknown> = Promise.resolve()
  const onPartial = (soFar: string) => {
    if (Date.now() - lastSentAt < UPDATE_EVERY_MS) return
    lastSentAt = Date.now()
    inFlight = inFlight.then(() => update(`${soFar} ▌`)).catch((e) => console.warn("partial update failed:", e.data?.error ?? e))
  }

  let text: string
  try {
    const { body, sources } = await answer(index, question, "slack", onPartial)
    text = `${body}\n\n${sources}`
  } catch (e) {
    console.error(e)
    text = "답변을 만들지 못했어요. 잠시 뒤 다시 물어봐 주세요."
  }
  await inFlight
  await update(text)
})

await app.start()
console.log("spec-lens bot is running (Socket Mode)")
