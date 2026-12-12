import ts from "typescript"
import type { Chunk } from "../types.ts"

type I18n = Record<string, string>

function symbolOf(node: ts.Statement): { name: string; kind: string } {
  if (ts.isFunctionDeclaration(node)) return { name: node.name?.text ?? "default", kind: "function" }
  if (ts.isClassDeclaration(node)) return { name: node.name?.text ?? "default", kind: "class" }
  if (ts.isInterfaceDeclaration(node)) return { name: node.name.text, kind: "interface" }
  if (ts.isTypeAliasDeclaration(node)) return { name: node.name.text, kind: "type" }
  if (ts.isEnumDeclaration(node)) return { name: node.name.text, kind: "enum" }
  if (ts.isVariableStatement(node)) {
    const names = node.declarationList.declarations.map((d) => d.name.getText())
    return { name: names.join(", "), kind: "const" }
  }
  if (ts.isExportAssignment(node)) return { name: "default", kind: "export" }
  return { name: ts.SyntaxKind[node.kind], kind: "statement" }
}

function stringLiterals(node: ts.Node, out: Set<string>) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.add(node.text)
  ts.forEachChild(node, (child) => stringLiterals(child, out))
}

const SKIP = new Set([ts.SyntaxKind.ImportDeclaration, ts.SyntaxKind.EmptyStatement])

/** Splits one source file into one chunk per top-level symbol (JSDoc included). */
export function chunkFile(file: string, source: string, i18n: I18n): Chunk[] {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind)
  const pkg = file.split("/")[1] ?? "root"

  return sf.statements
    .filter((node) => !SKIP.has(node.kind) && !ts.isExportDeclaration(node))
    .map((node) => {
      const start = node.getStart(sf, true)
      const { name, kind } = symbolOf(node)
      const literals = new Set<string>()
      stringLiterals(node, literals)
      const startLine = sf.getLineAndCharacterOfPosition(start).line + 1
      return {
        id: `${file}#${name}@${startLine}`,
        file,
        pkg,
        symbol: name,
        kind,
        startLine,
        endLine: sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1,
        code: source.slice(start, node.getEnd()),
        i18n: [...literals].filter((s) => s in i18n).map((key) => `${key} → ${i18n[key]}`),
      }
    })
}

/** Text the embedding and keyword index see: location + code + resolved Korean labels. */
export function searchText(c: Chunk, maxCodeChars = 6000): string {
  const labels = c.i18n.length ? `\n화면 문구(ko):\n${c.i18n.join("\n")}` : ""
  return `파일: ${c.file}\n심볼: ${c.symbol} (${c.kind})\n${c.code.slice(0, maxCodeChars)}${labels}`
}
