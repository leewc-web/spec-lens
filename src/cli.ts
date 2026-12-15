import { answer } from "./answer.ts"
import { CodeIndex } from "./search/index.ts"

const question = process.argv.slice(2).join(" ")
if (!question) {
  console.error('usage: npm run ask -- "웹뷰의 주문 상태는 뭐뭐 있어?"')
  process.exit(1)
}

const index = CodeIndex.load()
if (process.env.SEARCH_ONLY) {
  for (const c of await index.search(question, Number(process.env.TOP_K ?? 12))) {
    console.log(`${c.repo}/${c.file}:${c.startLine}  ${c.symbol}`)
  }
} else {
  // Whole lines only: the spacing cleanup can still change the line that is being written.
  let latest = ""
  let printed = 0
  const { sources, usage } = await answer(index, question, "text", (soFar) => {
    latest = soFar
    const done = soFar.split("\n").slice(0, -1)
    for (const line of done.slice(printed)) console.log(line)
    printed = done.length
  })
  console.log(latest.split("\n").slice(printed).join("\n"))
  console.log(`\n${sources}`)
  // Time since the process started, so loading the index counts too.
  const count = (tokens?: number) => tokens?.toLocaleString("en-US") ?? "?"
  console.log(`\n(${process.uptime().toFixed(1)}초 · 입력 ${count(usage.inputTokens)}토큰 · 출력 ${count(usage.outputTokens)}토큰)`)
}
