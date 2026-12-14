import { config } from "./config.ts"
import { chat } from "./ollama.ts"
import type { CodeIndex } from "./search/index.ts"
import type { Chunk } from "./types.ts"

const SYSTEM = `너는 front-service 프론트엔드 코드베이스에 대한 질문에 답하는 도우미다.
규칙:
- 아래 [근거] 코드에 있는 내용만으로 한국어로 답한다. 근거에 없는 값·파일·동작을 지어내지 않는다.
- 근거가 부족하면 "코드에서 확인하지 못했다"고 말하고, 찾은 부분까지만 답한다.
- 먼저 근거 전체를 훑어 질문과 관련된 도메인(배달, 호텔, 커머스, 공통 컴포넌트 등)을 모두 찾는다. 관련 도메인이 여럿이면 하나도 빠뜨리지 말고 도메인별 소제목으로 나눠 답한다. 첫 번째로 찾은 도메인만 답하고 끝내지 않는다.
- 값을 나열할 때는 "• \`코드값\` — 화면 문구(있으면) [번호]" 형식의 글머리표를 쓴다. 표는 쓰지 않는다.
- 문장 끝에 근거 번호를 [1], [2]처럼 붙인다.
- 근거끼리 맞지 않는 부분(한쪽에만 있는 값, 처리되지 않는 값)이 보이면 마지막에 "주의:"로 짧게 적는다. 어떤 값이 "없다"거나 "처리되지 않는다"고 쓰기 전에, 그 값을 다룰 수 있는 근거를 하나씩 다시 확인한다. 확인하지 못했으면 쓰지 않는다.
- 질문과 관련 없는 근거는 무시한다.`

const MAX_CODE_CHARS = 4000

function evidence(chunks: Chunk[]): string {
  return chunks
    .map((c, i) => {
      const code = c.code.length > MAX_CODE_CHARS ? `${c.code.slice(0, MAX_CODE_CHARS)}\n// …(생략)` : c.code
      const labels = c.i18n.length ? `\n화면 문구(ko):\n${c.i18n.join("\n")}` : ""
      const notes = [
        c.symbol,
        c.part && `${c.part[1]}개로 나뉜 것 중 ${c.part[0]}번째`,
        c.domain && `도메인: ${c.domain}`,
        c.kind === "doc" && "문서",
      ].filter(Boolean)
      const lang = c.kind === "doc" ? "md" : "ts"
      return `[${i + 1}] ${c.file}:${c.startLine}-${c.endLine} (${notes.join(", ")})\n\`\`\`${lang}\n${code}\n\`\`\`${labels}`
    })
    .join("\n\n")
}

export type Format = "slack" | "text"

/** Lists only the evidence numbers the reply cites; all of them if it cites none. */
function sources(index: CodeIndex, chunks: Chunk[], reply: string, format: Format): string {
  const { repoUrl, commit } = index.meta
  const cited = new Set([...reply.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])))
  const lines = chunks.flatMap((c, i) => {
    const n = i + 1
    if (cited.size && !cited.has(n)) return []
    const loc = `${c.file}:${c.startLine}`
    // GitHub ignores #L anchors on rendered markdown; ?plain=1 shows the source so the lines resolve.
    const plain = c.file.endsWith(".md") ? "?plain=1" : ""
    const url = repoUrl ? `${repoUrl}/blob/${commit}/${c.file}${plain}#L${c.startLine}-L${c.endLine}` : null
    return format === "slack" && url ? [`[${n}] <${url}|${loc}>`] : [`[${n}] ${loc}`]
  })
  return `근거 (commit ${commit.slice(0, 9)}):\n${lines.join("\n")}`
}

/** Slack mrkdwn shows "###" and "**" literally; convert them instead of trusting the model. */
const toSlackMrkdwn = (text: string) => text.replace(/^#{1,6}\s*(.+)$/gm, "*$1*").replace(/\*\*(.+?)\*\*/g, "*$1*")

/** `onPartial` receives the answer so far (already formatted) while the model is still writing. */
export async function answer(
  index: CodeIndex,
  question: string,
  format: Format = "text",
  onPartial?: (soFar: string) => void,
): Promise<{ body: string; sources: string }> {
  const formatBody = (text: string) => (format === "slack" ? toSlackMrkdwn(text) : text)
  const chunks = await index.search(question, config.topK)
  const reply = await chat(
    SYSTEM,
    `[근거]\n${evidence(chunks)}\n\n[질문]\n${question}`,
    onPartial && ((soFar) => onPartial(formatBody(soFar))),
  )
  return { body: formatBody(reply), sources: sources(index, chunks, reply, format) }
}
