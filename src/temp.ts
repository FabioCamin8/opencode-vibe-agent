// Temp hygiene for the discovery scratch area (ARCHITECTURE §3.7).
//
// One parent, one throwaway directory per refresh, and a sweep of what an earlier host
// left behind. A removal that fails must never cost a catalogue, so every path here is
// best effort and reports why it left something rather than throwing.

import { readdirSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** The one parent every discovery scratch directory lives under. */
export const SCRATCH_PARENT = "opencode-vibe-agent"

/** How old an abandoned scratch directory is before a sweep may remove it. */
export const SCRATCH_TTL_MS = 60 * 60 * 1000

/** How many times one removal is attempted before the failure is reported. */
const ATTEMPTS = 5

/** Where the discovery scratch area lives: one directory under the temp directory. */
export function scratchParent(): string {
  return join(tmpdir(), SCRATCH_PARENT)
}

/**
 * Removes a directory tree, retrying while a lock clears.
 *
 * `fs.rmSync` retries on its own in Node, but Bun 1.3.14 ignores `maxRetries` and
 * `retryDelay` here: against a directory a live child held as its cwd, `rmSync` with
 * `maxRetries: 20, retryDelay: 100` still threw `EBUSY` after 1 ms. That is exactly the
 * Windows case this function exists for — the child is still exiting when the plugin
 * discards its scratch directory — so the loop is written out.
 */
export function rmWithRetry(path: string, attempts = ATTEMPTS): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      rmSync(path, { recursive: true, force: true })
      return
    } catch (error) {
      if (attempt + 1 >= attempts) throw error
      pause(50 * 2 ** attempt)
    }
  }
}

/** A blocking wait: a removal must finish before the caller carries on. */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export interface Sweep {
  /** How many abandoned scratch directories were removed. */
  readonly removed: number
  /** Why one was left in place, when one was; the caller logs it as a single note. */
  readonly note?: string
}

/**
 * Removes the scratch directories `parent` holds that are older than `SCRATCH_TTL_MS`,
 * and nothing else: not a fresh directory (a refresh may be using it right now), not a
 * file, and nothing outside `parent`. Never throws — one directory that cannot be
 * removed is a note the host can log, because withholding a catalogue over it would
 * only turn a hygiene failure into no provider.
 *
 * `discard` is injectable so a removal that throws can be exercised, exactly as
 * `DiscoverInput.discard` injects the real one.
 */
export function sweepScratch(parent: string, discard: (path: string) => void = rmWithRetry): Sweep {
  let names: string[]
  try {
    names = readdirSync(parent)
  } catch {
    // No scratch area yet, or one that cannot be read: there is nothing to sweep.
    return { removed: 0 }
  }
  const horizon = Date.now() - SCRATCH_TTL_MS
  let removed = 0
  let note: string | undefined
  for (const name of names) {
    const path = join(parent, name)
    let stale: boolean
    try {
      const entry = statSync(path)
      stale = entry.isDirectory() && entry.mtimeMs <= horizon
    } catch {
      // Gone between the listing and the stat: someone else's sweep got there first.
      continue
    }
    if (!stale) continue
    try {
      discard(path)
      removed += 1
    } catch (error) {
      note ??= `An abandoned discovery scratch directory could not be removed (${
        error instanceof Error ? error.message : String(error)
      }), so it is left in place.`
    }
  }
  return note === undefined ? { removed } : { removed, note }
}
