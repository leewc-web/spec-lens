import { config } from "./config.ts"
import { chat, type Usage } from "./ollama.ts"
import type { CodeIndex } from "./search/index.ts"
import type { Chunk } from "./types.ts"

const SYSTEM = `너는 한 제품의 코드베이스에 대한 질문에 답하는 도우미다. 근거는 레포 세 곳에서 온다: front-service(웹사이트와 앱 안의 웹뷰), mobile-android(안드로이드 앱), mobile-ios(iOS 앱). 근거마다 첫 줄에 레포가 적혀 있다.
규칙:
- 아래 [근거] 코드에 있는 내용만으로 한국어로 답한다. 근거에 없는 값·파일·동작을 지어내지 않는다.
- 근거가 부족하면 "코드에서 확인하지 못했다"고 말하고, 찾은 부분까지만 답한다.
- 첫 문장에서 질문에 바로 답한다. 근거에서 답을 찾지 못했으면 첫 문장에서 그렇게 말한다. "제공된 근거에 따르면" 같은 말로 시작하지 않는다.
- 먼저 근거 전체를 훑어 질문과 관련된 도메인(배달, 호텔, 커머스, 공통 컴포넌트 등)을 모두 찾는다. 관련 도메인이 여럿이면 하나도 빠뜨리지 말고 도메인별 소제목으로 나눠 답한다. 첫 번째로 찾은 도메인만 답하고 끝내지 않는다.
- 값을 나열할 때는 "• \`코드값\` — 화면 문구(있으면) [번호]" 형식의 글머리표를 쓴다. 표는 쓰지 않는다.
- 문장 끝에 근거 번호를 [1], [2]처럼 붙인다.
- 근거끼리 맞지 않는 부분(한쪽에만 있는 값, 처리되지 않는 값)이 있을 때만 마지막에 "주의:"로 두 줄 이내로 적는다. 그런 부분이 없으면 "주의:"를 쓰지 않는다. 본문에 쓴 내용을 되풀이하지 않는다. 어떤 값이 "없다"거나 "처리되지 않는다"고 쓰기 전에, 그 값을 다룰 수 있는 근거를 하나씩 다시 확인한다. 확인하지 못했으면 쓰지 않는다.
- 근거가 여러 레포에서 왔으면 레포(플랫폼)별 소제목으로 나눠 답한다. 한 플랫폼의 근거로 다른 플랫폼의 동작을 말하지 않는다. 플랫폼끼리 조건이나 값이 다르면(예: 한쪽은 초과, 다른 쪽은 이상) 그 차이를 적는다.
- 문서(md)와 코드가 서로 다르면 코드를 따르고, 문서와 다르다는 점을 적는다.
- 질문과 관련 없는 근거는 무시한다.`

const MAX_CODE_CHARS = 4000
/** What fits the model's context: about 2.2 chars per token measured on this code, minus room for the answer. */
const MAX_EVIDENCE_CHARS = Math.floor(config.chatContext * 1.8)

/** Keeps the best-ranked chunks that fit. Sent whole, the overflow would be cut off without notice. */
function withinContext(chunks: Chunk[]): Chunk[] {
  let total = 0
  return chunks.filter((c) => (total += Math.min(c.code.length, MAX_CODE_CHARS) + c.i18n.join("\n").length) <= MAX_EVIDENCE_CHARS)
}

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
      const lang = c.file.split(".").pop()
      return `[${i + 1}] ${c.repo} · ${c.file}:${c.startLine}-${c.endLine} (${notes.join(", ")})\n\`\`\`${lang}\n${code}\n\`\`\`${labels}`
    })
    .join("\n\n")
}

export type Format = "slack" | "text"

/** Lists only the evidence numbers the reply cites; all of them if it cites none. */
function sources(index: CodeIndex, chunks: Chunk[], reply: string, format: Format): string {
  const cited = new Set([...reply.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])))
  const repos = new Set<string>()
  const lines = chunks.flatMap((c, i) => {
    const n = i + 1
    if (cited.size && !cited.has(n)) return []
    repos.add(c.repo)
    const { repoUrl, commit } = index.metas[c.repo]
    const loc = `${c.repo}/${c.file}:${c.startLine}`
    // GitHub ignores #L anchors on rendered markdown; ?plain=1 shows the source so the lines resolve.
    const plain = c.file.endsWith(".md") ? "?plain=1" : ""
    const url = repoUrl ? `${repoUrl}/blob/${commit}/${c.file}${plain}#L${c.startLine}-L${c.endLine}` : null
    return format === "slack" && url ? [`[${n}] <${url}|${loc}>`] : [`[${n}] ${loc}`]
  })
  const commits = [...repos].map((repo) => `${repo} ${index.metas[repo].commit.slice(0, 9)}`)
  return `근거 (${commits.join(", ")}):\n${lines.join("\n")}`
}

/** Slack mrkdwn shows "###" and "**" literally; convert them instead of trusting the model. */
// The model leaves a space wherever Korean meets a digit, Latin text or a bracket ("3 개월",
// "iOS 는", "한도 (`x`)"); Korean closes these up. Removes those spaces and nothing else.
const UNIT = "(?:개월|만 ?원|만|원|회|번|개|일|시간|분|초|년|건|명|가지|단계)"
// A unit counts only when a particle or a non-Korean character follows, so "3 일반" keeps its space.
const AFTER_UNIT = "(?:$|[^가-힣]|이|가|은|는|을|를|의|에|만|도|로|으로|과|와|까지|부터|마다|씩|째|간|동안)"
const PARTICLE = "(?:에서|에게|으로|이나|이면|이고|이며|이거나|이어야|입니다|이다|까지|부터|처럼|보다|은|는|이|가|을|를|의|에|로|와|과|도|만|나|인)(?:는|도|만)?"
const LOOSE_SPACES = [
  /(?<=[가-힣]\*{0,2}) (?=\()/g,
  new RegExp(`(?<=\\d) (?=${UNIT}${AFTER_UNIT})`, "gm"),
  new RegExp(`(?<=[A-Za-z0-9\`)\\]"']) (?=${PARTICLE}(?:$|[\\s.,;:!?)\\]]))`, "gm"),
  /(?<=[A-Za-z0-9`)\]"']) (?=일 (?:때|경우|수))/g,
]
const tidySpacing = (text: string) => LOOSE_SPACES.reduce((tidied, loose) => tidied.replace(loose, ""), text)

const toSlackMrkdwn =(text: string) => text.replace(/^#{1,6}\s*(.+)$/gm, "*$1*").replace(/\*\*(.+?)\*\*/g, "*$1*")

/** `onPartial` receives the answer so far (already formatted) while the model is still writing. */
export async function answer(
  index: CodeIndex,
  question: string,
  format: Format = "text",
  onPartial?: (soFar: string) => void,
): Promise<{ body: string; sources: string; usage: Usage }> {
  const formatBody = (text: string) => (format === "slack" ? toSlackMrkdwn(tidySpacing(text)) : tidySpacing(text))
  const chunks = withinContext(await index.search(question, config.topK))
  const { text: reply, usage } = await chat(
    SYSTEM,
    `[근거]\n${evidence(chunks)}\n\n[질문]\n${question}`,
    onPartial && ((soFar) => onPartial(formatBody(soFar))),
  )
  return { body: formatBody(reply), sources: sources(index, chunks, reply, format), usage }
}
