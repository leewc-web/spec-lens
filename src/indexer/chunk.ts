import path from "node:path"
import ts from "typescript"
import type { FileChunk } from "../types.ts"

type I18n = Record<string, string>
export interface Range {
  start: number
  end: number
}

/** Large symbols are split into parts of about this size (the answer step shows up to 4000 chars). */
export const TARGET_CHARS = 3000
export const MAX_CHARS = 4000
/** Adjacent top-level consts/statements smaller than this are merged into one "group" chunk. */
const SMALL_CHARS = 200
/** Type definitions stay standalone even when small: they are what "what values exist?" asks for. */
export const TYPE_KINDS = new Set(["enum", "type", "interface"])

export function pkgOf(file: string): string {
  return file.startsWith("packages/") ? file.split("/")[1] : "docs"
}

export function domainOf(file: string): string | null {
  return file.match(/\/src\/(?:domains|features)\/([^/]+)/)?.[1] ?? null
}

function symbolOf(node: ts.Statement): { name: string; kind: string } {
  if (ts.isFunctionDeclaration(node)) return { name: node.name?.text ?? "default", kind: "function" }
  if (ts.isClassDeclaration(node)) return { name: node.name?.text ?? "default", kind: "class" }
  if (ts.isInterfaceDeclaration(node)) return { name: node.name.text, kind: "interface" }
  if (ts.isTypeAliasDeclaration(node)) return { name: node.name.text, kind: "type" }
  if (ts.isEnumDeclaration(node)) return { name: node.name.text, kind: "enum" }
  if (ts.isVariableStatement(node)) {
    return { name: node.declarationList.declarations.map((d) => d.name.getText()).join(", "), kind: "const" }
  }
  if (ts.isExportAssignment(node)) return { name: "default", kind: "export" }
  return { name: ts.SyntaxKind[node.kind], kind: "statement" }
}

/**
 * Statements with no meaning of their own: directives like "use client" (355 chunks of them
 * before) and `export default Name` re-exporting a symbol already chunked above (226).
 */
const isNoise = (node: ts.Statement) =>
  ts.isImportDeclaration(node) ||
  ts.isExportDeclaration(node) ||
  ts.isEmptyStatement(node) ||
  (ts.isExpressionStatement(node) && ts.isStringLiteral(node.expression)) ||
  (ts.isExportAssignment(node) && ts.isIdentifier(node.expression))

/** Inner units of a symbol, used as cut points when it is too large for one chunk. */
function innerUnits(node: ts.Statement): readonly ts.Node[] | null {
  const fromExpr = (n: ts.Node | undefined): readonly ts.Node[] | null => {
    if (!n) return null
    if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && ts.isBlock(n.body)) return n.body.statements
    if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n)) return fromExpr(n.expression)
    if (ts.isObjectLiteralExpression(n)) return n.properties
    if (ts.isArrayLiteralExpression(n)) return n.elements
    if (ts.isCallExpression(n)) {
      // memo(() => …), forwardRef(function …)
      for (const arg of n.arguments) {
        const units = fromExpr(arg)
        if (units) return units
      }
    }
    return null
  }
  if (ts.isFunctionDeclaration(node) && node.body) return node.body.statements
  if (ts.isClassDeclaration(node)) return node.members
  if (ts.isVariableStatement(node) && node.declarationList.declarations.length === 1) {
    return fromExpr(node.declarationList.declarations[0].initializer)
  }
  if (ts.isExportAssignment(node)) return fromExpr(node.expression)
  return null
}

/** Cuts a range at line boundaries into windows of about TARGET_CHARS. */
export function lineWindows(r: Range, source: string): Range[] {
  const out: Range[] = []
  let start = r.start
  while (r.end - start > TARGET_CHARS) {
    let cut = source.lastIndexOf("\n", start + TARGET_CHARS)
    if (cut <= start) cut = start + TARGET_CHARS
    out.push({ start, end: cut })
    start = cut + 1
  }
  out.push({ start, end: r.end })
  return out
}

/** Cuts a range at the given positions and packs the pieces into parts of about TARGET_CHARS. */
export function packPieces(whole: Range, cutPoints: number[], source: string): Range[] {
  const cuts = [whole.start, ...cutPoints.map((p) => Math.max(whole.start, p)), whole.end]
  const pieces = cuts.slice(1).flatMap((end, i) => {
    const piece = { start: cuts[i], end }
    return end - piece.start > MAX_CHARS ? lineWindows(piece, source) : [piece]
  })
  const packed: Range[] = []
  for (const piece of pieces) {
    const last = packed.at(-1)
    if (last && piece.end - last.start <= TARGET_CHARS) last.end = piece.end
    else packed.push({ ...piece })
  }
  return packed
}

/** One range if the symbol fits; otherwise inner units packed into parts of about TARGET_CHARS. */
function partRanges(node: ts.Statement, whole: Range, source: string): Range[] {
  if (whole.end - whole.start <= MAX_CHARS) return [whole]
  const units = innerUnits(node)
  if (!units?.length) return lineWindows(whole, source)
  return packPieces(whole, units.map((u) => u.getFullStart()), source)
}

/** Local name → "file#ImportedName" for imports that resolve to an indexed file. */
function importMap(sf: ts.SourceFile, file: string, resolve: (spec: string, from: string) => string | null) {
  const map = new Map<string, string>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const target = resolve(stmt.moduleSpecifier.text, file)
    const clause = stmt.importClause
    if (!target || !clause) continue
    if (clause.name) map.set(clause.name.text, `${target}#default`)
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const el of clause.namedBindings.elements) {
        map.set(el.name.text, `${target}#${(el.propertyName ?? el.name).text}`)
      }
    }
  }
  return map
}

function collectLiterals(node: ts.Node, out: { pos: number; text: string }[]) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push({ pos: node.getStart(), text: node.text })
  ts.forEachChild(node, (child) => collectLiterals(child, out))
}

export interface ChunkContext {
  i18n: I18n
  resolve: (spec: string, from: string) => string | null
}

/** Splits one source file into chunks: one per top-level symbol, large ones in parts, small ones merged. */
export function chunkFile(file: string, source: string, ctx: ChunkContext): FileChunk[] {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind)
  const imports = importMap(sf, file, ctx.resolve)
  const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1

  const make = (r: Range, symbol: string, kindName: string, literals: { pos: number; text: string }[], part?: [number, number]): FileChunk => {
    const raw = source.slice(r.start, r.end)
    const lead = raw.length - raw.trimStart().length
    const code = raw.trim()
    const startLine = lineOf(r.start + lead)
    const idents = new Set(code.match(/\b[A-Za-z_$][\w$]*\b/g) ?? [])
    return {
      id: `${file}#${symbol}@${startLine}`,
      file,
      pkg: pkgOf(file),
      domain: domainOf(file),
      symbol,
      kind: kindName,
      ...(part && { part }),
      startLine,
      endLine: lineOf(r.start + lead + code.length),
      code,
      i18n: [...new Set(literals.filter((l) => l.pos >= r.start && l.pos < r.end && l.text in ctx.i18n).map((l) => l.text))].map(
        (key) => `${key} → ${ctx.i18n[key]}`,
      ),
      refs: [...idents].flatMap((name) => imports.get(name) ?? []),
    }
  }

  const chunks: FileChunk[] = []
  for (const node of sf.statements.filter((n) => !isNoise(n))) {
    const whole = { start: node.getStart(sf, true), end: node.getEnd() }
    const { name, kind: kindName } = symbolOf(node)
    const literals: { pos: number; text: string }[] = []
    collectLiterals(node, literals)
    const ranges = partRanges(node, whole, source)
    ranges.forEach((r, i) => chunks.push(make(r, name, kindName, literals, ranges.length > 1 ? [i + 1, ranges.length] : undefined)))
  }
  return mergeSmall(chunks, file, source, (line) => sf.getPositionOfLineAndCharacter(line - 1, 0))
}

/**
 * Merges runs of adjacent small non-type chunks ("export const ko = 'ko'" …) into one group chunk.
 * `lineStart` gives the offset where a 1-based line begins.
 */
export function mergeSmall(chunks: FileChunk[], file: string, source: string, lineStart: (line: number) => number): FileChunk[] {
  const mergeable = (c: FileChunk) => !c.part && !TYPE_KINDS.has(c.kind) && c.code.length < SMALL_CHARS
  const out: FileChunk[] = []
  let run: FileChunk[] = []
  const flush = () => {
    if (run.length === 1) out.push(run[0])
    if (run.length > 1) {
      const first = run[0]
      const last = run.at(-1)!
      const start = lineStart(first.startLine)
      const lastLine = lineStart(last.endLine)
      const end = source.includes("\n", lastLine) ? source.indexOf("\n", lastLine) : source.length
      const names = run.map((c) => c.symbol)
      out.push({
        ...first,
        id: `${file}#group@${first.startLine}`,
        symbol: names.length > 6 ? `${names.slice(0, 6).join(", ")} 외 ${names.length - 6}개` : names.join(", "),
        kind: "group",
        endLine: last.endLine,
        code: source.slice(start, end).trim(),
        i18n: [...new Set(run.flatMap((c) => c.i18n))],
        refs: [...new Set(run.flatMap((c) => c.refs))],
      })
    }
    run = []
  }
  for (const c of chunks) {
    if (mergeable(c)) {
      // 139 one-line color constants in a row would otherwise become one 5,000-char group
      if (run.length && lineStart(c.endLine) + c.code.length - lineStart(run[0].startLine) > MAX_CHARS) flush()
      run.push(c)
    } else {
      flush()
      out.push(c)
    }
  }
  flush()
  return out
}

/** Splits a markdown file at headings (#, ##, ###), packing sections into chunks of about TARGET_CHARS. */
export function chunkMarkdown(file: string, source: string): FileChunk[] {
  const lines = source.split("\n")
  const sections: { heading: string; startLine: number; endLine: number }[] = []
  let inFence = false
  lines.forEach((line, i) => {
    if (line.startsWith("```")) inFence = !inFence
    // "# comment" inside a ``` block is shell, not a heading
    const heading = inFence ? undefined : line.match(/^#{1,3}\s+(.+)/)?.[1]
    if (heading || i === 0) sections.push({ heading: heading ?? path.basename(file), startLine: i + 1, endLine: i + 1 })
    else sections.at(-1)!.endLine = i + 1
  })

  const chunks: FileChunk[] = []
  const offsets = [0]
  for (const line of lines) offsets.push(offsets.at(-1)! + line.length + 1)
  const lineStart = (n: number) => offsets[Math.min(n, lines.length + 1) - 1]
  const push = (heading: string, from: number, to: number) => {
    const start = lineStart(from)
    const end = lineStart(to) + lines[to - 1].length
    for (const r of lineWindows({ start, end }, source)) {
      const code = source.slice(r.start, r.end).trim()
      if (!code) continue
      const startLine = offsets.findLastIndex((o) => o <= r.start + (source.slice(r.start, r.end).length - source.slice(r.start, r.end).trimStart().length)) + 1
      chunks.push({
        id: `${file}#${heading}@${startLine}`,
        file,
        pkg: pkgOf(file),
        domain: domainOf(file),
        symbol: heading,
        kind: "doc",
        startLine,
        endLine: startLine + code.split("\n").length - 1,
        code,
        i18n: [],
        refs: [],
      })
    }
  }
  let group: typeof sections = []
  const flush = () => {
    if (group.length) push(group[0].heading, group[0].startLine, group.at(-1)!.endLine)
    group = []
  }
  for (const s of sections) {
    const size = lineStart(s.endLine + 1) - lineStart(group[0]?.startLine ?? s.startLine)
    if (group.length && size > TARGET_CHARS) flush()
    group.push(s)
  }
  flush()
  return chunks
}

/** Text the embedding and keyword index see: location + code + resolved Korean labels. */
export function searchText(c: FileChunk, maxCodeChars = 6000): string {
  const part = c.part ? ` 부분 ${c.part[0]}/${c.part[1]}` : ""
  const domain = c.domain ? `\n도메인: ${c.domain}` : ""
  const labels = c.i18n.length ? `\n화면 문구(ko):\n${c.i18n.join("\n")}` : ""
  return `파일: ${c.file}\n심볼: ${c.symbol} (${c.kind}${part})${domain}\n${c.code.slice(0, maxCodeChars)}${labels}`
}
