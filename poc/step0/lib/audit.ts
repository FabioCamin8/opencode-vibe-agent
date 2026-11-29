// The isolation audit for the Phase D step 0 gate.
//
// What this can prove, and what it cannot:
//   - proven: the isolated process environment names only paths inside this run's
//     directory, and every path OpenCode wrote to is under it;
//   - proven: the owner's configuration and Vibe home kept exactly the same entries
//     (name, size, mtime) across the run, at every depth;
//   - not proven: the owner's OpenCode *data* and *cache* roots are excluded by a mtime
//     comparison, because the owner's own `opencode serve --service` keeps writing to
//     them while this gate runs. They are audited at depth one, and the run's own
//     database is shown to live elsewhere.

import { readdirSync, statSync } from "node:fs"
import { join } from "node:path"

export interface Entry {
  readonly path: string
  readonly size: number
  readonly mtime: number
}

export interface RootAudit {
  readonly root: string
  readonly depth: number | "all"
  readonly exists: boolean
  readonly entries: Entry[]
}

function walk(root: string, depth: number | "all", prefix = "", level = 0, out: Entry[] = []): Entry[] {
  let names: string[]
  try {
    names = readdirSync(join(root, prefix))
  } catch {
    return out
  }
  for (const name of names) {
    const relative = prefix.length === 0 ? name : `${prefix}/${name}`
    const absolute = join(root, relative)
    let info
    try {
      info = statSync(absolute)
    } catch {
      continue
    }
    out.push({ path: relative, size: info.isDirectory() ? -1 : info.size, mtime: Math.floor(info.mtimeMs) })
    if (info.isDirectory() && (depth === "all" || level + 1 < depth)) walk(root, depth, relative, level + 1, out)
  }
  return out
}

/** One root, listed to `depth`; `"all"` walks the whole tree. */
export function audit(root: string, depth: number | "all"): RootAudit {
  try {
    statSync(root)
  } catch {
    return { root, depth, exists: false, entries: [] }
  }
  return { root, depth, exists: true, entries: walk(root, depth) }
}

export interface Difference {
  readonly root: string
  readonly added: string[]
  readonly removed: string[]
  readonly changed: string[]
}

function compare(before: RootAudit, after: RootAudit): Difference {
  const left = new Map(before.entries.map((entry) => [entry.path, `${entry.size}:${entry.mtime}`]))
  const right = new Map(after.entries.map((entry) => [entry.path, `${entry.size}:${entry.mtime}`]))
  const added = [...right.keys()].filter((key) => !left.has(key))
  const removed = [...left.keys()].filter((key) => !right.has(key))
  const changed = [...right.keys()].filter((key) => left.has(key) && left.get(key) !== right.get(key))
  return { root: after.root, added, removed, changed }
}

export function diff(before: RootAudit[], after: RootAudit[]): Difference[] {
  return before.map((entry, index) => compare(entry, after[index] ?? entry))
}
