import { execFileSync, spawnSync } from "node:child_process"

/**
 * Reads files from a commit, not the working tree, so indexed code always matches the commit SHA
 * in the answer's source links (uncommitted edits or a stale checkout cannot leak in).
 */
export function openCommit(repoPath: string, ref: string, fetch: boolean) {
  const git = (...args: string[]) => execFileSync("git", ["-C", repoPath, ...args], { encoding: "utf8", maxBuffer: 64 << 20 }).trim()

  if (fetch) {
    try {
      git("fetch", "--quiet", "origin")
    } catch (e) {
      // e.g. a read-only mount in Docker or no credentials: index the last fetched ref, but say so
      console.warn(`⚠ git fetch failed, indexing ${ref} as last fetched: ${(e as Error).message.split("\n")[0]}`)
    }
  }
  const commit = git("rev-parse", `${ref}^{commit}`)
  // -z: without it git quotes non-ASCII paths and cat-file cannot find them
  const files = git("ls-tree", "-r", "-z", "--name-only", commit).split("\0").filter(Boolean)

  /** Reads many files in one `git cat-file --batch` call (one process instead of ~1300). */
  function readAll(paths: string[]): Map<string, string> {
    const { stdout, status, stderr } = spawnSync("git", ["-C", repoPath, "cat-file", "--batch"], {
      input: paths.map((p) => `${commit}:${p}`).join("\n") + "\n",
      maxBuffer: 1 << 30,
    })
    if (status !== 0) throw new Error(`git cat-file failed: ${stderr}`)
    const out = new Map<string, string>()
    let pos = 0
    for (const p of paths) {
      const headerEnd = stdout.indexOf(0x0a, pos)
      const [, type, size] = stdout.subarray(pos, headerEnd).toString().split(" ")
      if (type !== "blob") throw new Error(`git cat-file: ${p} is ${type ?? "missing"}`)
      const bodyStart = headerEnd + 1
      out.set(p, stdout.subarray(bodyStart, bodyStart + Number(size)).toString("utf8"))
      pos = bodyStart + Number(size) + 1
    }
    return out
  }

  function repoWebUrl(): string | null {
    try {
      const m = git("remote", "get-url", "origin").match(/github\.com[:/](.+?)(\.git)?$/)
      return m ? `https://github.com/${m[1]}` : null
    } catch {
      return null
    }
  }

  return { commit, files, readAll, repoWebUrl }
}
