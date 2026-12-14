import type { FileChunk } from "../types.ts"
import { lineWindows, MAX_CHARS, mergeSmall, packPieces, type Range } from "./chunk.ts"

/** What the chunker needs to know about a language and the repo it is used in. */
export interface NativeLang {
  /** Matches the start of a declaration on a line with its indentation removed; group 1 is the keyword. */
  decl: RegExp
  kindOf: (keyword: string, line: string) => string
  /** Finds label references in code (`R.string.KEY`, `L10n.name`); group 1 is the key in `labels`. */
  labelRef: RegExp
  /** Label key → Korean text shown on screen. */
  labels: Record<string, string>
  domainOf: (file: string) => string | null
  pkg: string
}

const KOTLIN_MODIFIERS =
  "public|private|internal|protected|open|abstract|sealed|data|enum|inline|value|annotation|suspend|override|const|lateinit|inner|companion|final|expect|actual|tailrec|operator|infix|external|fun"
export const KOTLIN_DECL = new RegExp(
  `^(?:@[\\w.:]+(?:\\([^)]*\\))?\\s+)*(?:(?:${KOTLIN_MODIFIERS})\\s+)*(class|interface|object|fun|val|var|typealias)\\b`,
)

const SWIFT_MODIFIERS =
  "public|private|fileprivate|internal|open|final|static|class|override|mutating|nonmutating|indirect|lazy|weak|unowned|required|convenience|dynamic|nonisolated|(?:private|fileprivate|internal|public)\\(set\\)"
export const SWIFT_DECL = new RegExp(
  `^(?:@\\w+(?:\\([^)]*\\))?\\s+)*(?:(?:${SWIFT_MODIFIERS})\\s+)*(class|struct|enum|protocol|extension|func|var|let|typealias|actor|init|deinit|subscript)\\b`,
)

/**
 * Kinds are mapped onto the ones the search step already knows: enum/interface/type are kept
 * standalone and pulled in as definitions when a hit mentions them.
 */
export function kotlinKind(keyword: string, line: string): string {
  if (keyword === "class") return /\benum\s+class\b/.test(line) ? "enum" : /\b(data|sealed|value|annotation)\s+class\b/.test(line) ? "type" : "class"
  return { interface: "interface", object: "class", fun: "function", typealias: "type" }[keyword] ?? "const"
}

export function swiftKind(keyword: string): string {
  return (
    { enum: "enum", protocol: "interface", struct: "type", typealias: "type", class: "class", actor: "class", extension: "extension", var: "const", let: "const" }[
      keyword
    ] ?? "function"
  )
}

function nameOf(line: string, m: RegExpMatchArray): string {
  const keyword = m[1]
  const rest = line.slice(m[0].length)
  const lastWord = (text: string) => text.replace(/<[^<>]*>/g, "").match(/(\w+)\W*$/)?.[1]
  if (keyword === "fun" || keyword === "func") return lastWord(rest.split("(")[0]) ?? keyword
  if (keyword === "val" || keyword === "var" || keyword === "let") return lastWord(rest.split(/[:={]/)[0]) ?? keyword
  // init, deinit, subscript have no name of their own
  return rest.match(/^\s+([\w.]+)/)?.[1] ?? keyword
}

/**
 * Splits a Kotlin or Swift file at declarations that start in column 0. Measured on both app repos:
 * in 99.9% of files nothing else starts there except imports, comments, annotations and closing
 * braces, so "from one column-0 declaration to the next" is one top-level symbol without parsing.
 * The file header and imports above the first declaration are dropped.
 */
export function chunkNative(file: string, source: string, lang: NativeLang): FileChunk[] {
  const lines = source.split("\n")
  const offsets = [0]
  for (const line of lines) offsets.push(offsets.at(-1)! + line.length + 1)
  const lineOf = (pos: number) => offsets.findLastIndex((o) => o <= pos) + 1

  const indentOf = (line: string) => line.match(/^[ \t]*/)![0]
  /** Doc comments and annotations directly above a declaration belong to it. */
  const withLeading = (i: number) => {
    const indent = indentOf(lines[i])
    const isLeading = (line: string) => (line.startsWith(indent) && /^(@|\/\/|\/\*)/.test(line.slice(indent.length))) || /^\s*\*/.test(line)
    while (i > 0 && isLeading(lines[i - 1])) i--
    return i
  }

  const make = (r: Range, symbol: string, kind: string, part?: [number, number]): FileChunk => {
    const raw = source.slice(r.start, r.end)
    const code = raw.trim()
    const startLine = lineOf(r.start + raw.length - raw.trimStart().length)
    const keys = new Set([...code.matchAll(lang.labelRef)].map((m) => m[1]))
    return {
      id: `${file}#${symbol}@${startLine}`,
      file,
      pkg: lang.pkg,
      domain: lang.domainOf(file),
      symbol,
      kind,
      ...(part && { part }),
      startLine,
      endLine: startLine + code.split("\n").length - 1,
      code,
      i18n: [...keys].filter((key) => key in lang.labels).map((key) => `${key} → ${lang.labels[key]}`),
      refs: [],
    }
  }

  /** Member declarations (the least-indented ones) are the cut points of a symbol too large for one chunk. */
  const memberCuts = (from: number, to: number): number[] => {
    const members = []
    for (let i = from; i < to; i++) {
      const indent = indentOf(lines[i])
      if (indent && lang.decl.test(lines[i].slice(indent.length))) members.push({ i, width: indent.length })
    }
    const width = Math.min(...members.map((m) => m.width))
    return members.filter((m) => m.width === width).map((m) => offsets[withLeading(m.i)])
  }

  const tops = lines.flatMap((line, i) => (/^\S/.test(line) && lang.decl.test(line) ? [i] : []))
  const starts = tops.map(withLeading)
  const chunks: FileChunk[] = []
  tops.forEach((top, k) => {
    const endLine = starts[k + 1] ?? lines.length
    const whole = { start: offsets[starts[k]], end: offsets[endLine] - 1 }
    const m = lines[top].match(lang.decl)!
    const symbol = nameOf(lines[top], m)
    const kind = lang.kindOf(m[1], lines[top])

    let ranges = [whole]
    if (source.slice(whole.start, whole.end).trim().length > MAX_CHARS) {
      const cuts = memberCuts(top + 1, endLine)
      ranges = cuts.length ? packPieces(whole, cuts, source) : lineWindows(whole, source)
    }
    ranges = ranges.filter((r) => source.slice(r.start, r.end).trim())
    ranges.forEach((r, i) => chunks.push(make(r, symbol, kind, ranges.length > 1 ? [i + 1, ranges.length] : undefined)))
  })
  return mergeSmall(chunks, file, source, (line) => offsets[line - 1])
}
