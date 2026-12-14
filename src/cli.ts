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
  let printed = 0
  const { sources } = await answer(index, question, "text", (soFar) => {
    process.stdout.write(soFar.slice(printed))
    printed = soFar.length
  })
  console.log(`\n\n${sources}`)
}
