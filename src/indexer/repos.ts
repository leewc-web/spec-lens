import path from "node:path"
import type { RepoConfig } from "../config.ts"
import type { Chunk, FileChunk } from "../types.ts"
import { chunkFile, chunkMarkdown } from "./chunk.ts"
import { chunkNative, KOTLIN_DECL, kotlinKind, SWIFT_DECL, swiftKind } from "./native.ts"
import { openCommit } from "./source.ts"

/** What to read from a repo and how to chunk it. */
interface Profile {
  isSource: (file: string) => boolean
  isDoc: (file: string) => boolean
  /** Files the chunker needs besides the sources (screen-label resources). */
  resources: string[]
  chunker: (contents: Map<string, string>, sourceFiles: string[]) => (file: string, source: string) => FileChunk[]
}

const isMarkdown = (f: string) => f.endsWith(".md") && !/^(\.claude|\.github|\.agents)\//.test(f) && !/node_modules|CHANGELOG/.test(f)

const FRONT_I18N = "packages/core/src/app/i18n/locales/ko/translation.json"

/** Maps an import specifier to an indexed file, following the repo's tsconfig path aliases. */
function makeResolver(indexed: Set<string>) {
  return (spec: string, from: string): string | null => {
    const pkgDir = from.split("/").slice(0, 2).join("/") // packages/<pkg>
    let base: string
    if (spec.startsWith("@core/")) base = `packages/core/src/${spec.slice("@core/".length)}`
    else if (spec.startsWith("@/component/")) base = `${pkgDir}/src/components/${spec.slice("@/component/".length)}`
    else if (spec.startsWith("@/")) base = `${pkgDir}/src/${spec.slice(2)}`
    else if (spec.startsWith(".")) base = path.posix.join(path.posix.dirname(from), spec)
    else return null
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
      if (indexed.has(candidate)) return candidate
    }
    return null
  }
}

const frontService: Profile = {
  isSource: (f) =>
    /^packages\/[^/]+\/src\/.+\.tsx?$/.test(f) &&
    !/\/types\/api\//.test(f) && // generated OpenAPI types (~57k lines) — would swamp every "status" query
    !/\.(test|spec|stories)\.tsx?$/.test(f) &&
    !/\/__mocks__\//.test(f),
  isDoc: (f) =>
    isMarkdown(f) &&
    f !== "static/hosts.md" && // internal hosts/IPs: must not end up in Slack answers
    !f.endsWith("/EMPTY.md"),
  resources: [FRONT_I18N],
  chunker: (contents, sourceFiles) => {
    const ctx = { i18n: JSON.parse(contents.get(FRONT_I18N)!), resolve: makeResolver(new Set(sourceFiles)) }
    return (file, source) => chunkFile(file, source, ctx)
  },
}

const unescape = (text: string) =>
  text
    .replace(/\\n/g, " ")
    .replace(/\\(['"])/g, "$1")
    .replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" })[e]!)

const ANDROID_STRINGS = "app/src/main/res/values-ko/strings.xml"

const mobileAndroid: Profile = {
  isSource: (f) => f.endsWith(".kt") && !/\/(test|androidTest|testFixtures)\//.test(f) && !/^(debug|buildSrc)\//.test(f),
  isDoc: isMarkdown,
  resources: [ANDROID_STRINGS],
  chunker: (contents) => {
    const labels: Record<string, string> = {}
    for (const m of contents.get(ANDROID_STRINGS)!.matchAll(/<string name="([^"]+)"[^>]*>([\s\S]*?)<\/string>/g)) labels[m[1]] = unescape(m[2])
    const lang = {
      decl: KOTLIN_DECL,
      kindOf: kotlinKind,
      labelRef: /\bR\.string\.(\w+)/g,
      labels,
      domainOf: (f: string) => f.match(/\/feature\/([^/]+)\//)?.[1] ?? null,
      pkg: "mobile-android",
    }
    return (file, source) => chunkNative(file, source, lang)
  },
}

const IOS_L10N = "Modules/L1_Platform/L10n/Interfaces/Generated/L10n+Strings.swift"
const IOS_STRINGS = "Modules/L1_Platform/L10n/Resources/ko.lproj/Localizable.strings"

const mobileIos: Profile = {
  isSource: (f) =>
    /^(Modules|Sources)\/.+\.swift$/.test(f) &&
    !/\/(Tests|UITests|Testing|Mocks?)\//.test(f) &&
    !/\/Generated\//.test(f) && // SwiftGen output: 1.3MB holding every Korean string, it would win every keyword match
    !f.startsWith("Sources/Debug/"),
  isDoc: (f) => isMarkdown(f) && !/^(swiftgen-6|fastlane|Scripts)\//.test(f),
  resources: [IOS_L10N, IOS_STRINGS],
  chunker: (contents) => {
    const text: Record<string, string> = {}
    for (const m of contents.get(IOS_STRINGS)!.matchAll(/^"((?:[^"\\]|\\.)+)"\s*=\s*"((?:[^"\\]|\\.)*)";/gm)) text[m[1]] = unescape(m[2])
    // Code says `L10n.accountDialogTitle`; the generated file maps that name to the resource key.
    const labels: Record<string, string> = {}
    for (const m of contents.get(IOS_L10N)!.matchAll(/\b(?:var|func)\s+(\w+)\b[^\n]*?(?:\n[^\n]*?)?\.tr\("Localizable",\s*"([^"]+)"/g)) {
      if (m[2] in text) labels[m[1]] = text[m[2]]
    }
    const lang = {
      decl: SWIFT_DECL,
      kindOf: swiftKind,
      labelRef: /\bL10n\.(\w+)/g,
      labels,
      domainOf: (f: string) => f.match(/\/Features\/([^/]+)\//)?.[1] ?? null,
      pkg: "mobile-ios",
    }
    return (file, source) => chunkNative(file, source, lang)
  },
}

const PROFILES: Record<string, Profile> = { "front-service": frontService, "mobile-android": mobileAndroid, "mobile-ios": mobileIos }

/** Author names in file headers and doc front matter must not travel into the index and Slack answers. */
const withoutAuthors = (source: string) =>
  source.replace(/^.*(?:Created by|@author).*$/gm, "//").replace(/^(owner|author|reviewers?):.*$/gm, "$1: -")

/** Reads one repo at its configured ref and returns its chunks. */
export function collectChunks(repo: RepoConfig, fetch: boolean) {
  const profile = PROFILES[repo.name]
  const git = openCommit(repo.path, repo.ref, fetch)
  const sourceFiles = git.files.filter(profile.isSource)
  const docFiles = git.files.filter(profile.isDoc)
  const contents = git.readAll([...sourceFiles, ...docFiles, ...profile.resources])
  const chunkSource = profile.chunker(contents, sourceFiles)
  const chunks: Chunk[] = [
    ...sourceFiles.flatMap((f) => chunkSource(f, withoutAuthors(contents.get(f)!))),
    ...docFiles.flatMap((f) => chunkMarkdown(f, withoutAuthors(contents.get(f)!))),
  ].map((c) => ({ ...c, repo: repo.name }))
  return { commit: git.commit, repoUrl: git.repoWebUrl(), chunks, sourceFiles: sourceFiles.length, docFiles: docFiles.length }
}
