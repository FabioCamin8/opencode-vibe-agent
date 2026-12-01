// Temp hygiene (ARCHITECTURE §3.7): every discovery scratch directory lives under
// one parent, one an earlier host abandoned is swept, and a Windows lock is retried
// instead of left behind.
//
// `fs.rmSync`'s own `maxRetries`/`retryDelay` is not this: under Bun 1.3.14 both are
// ignored — a directory a live child held as its cwd still threw `EBUSY` after 1 ms
// with `maxRetries: 20` — so the retry loop is written here and is this file's subject.

import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { rmWithRetry, SCRATCH_PARENT, SCRATCH_TTL_MS, scratchParent, sweepScratch } from "../src/temp.ts"
import { waitFor } from "./lib/harness.ts"

const WINDOWS = process.platform === "win32"

/** A directory of this test's own, for fixtures no sweep is meant to reach. */
function own(): string {
  return mkdtempSync(join(tmpdir(), "vibe-scratch-"))
}

/** An entry an earlier host left behind: older than the sweep's horizon. */
function abandoned(path: string): string {
  mkdirSync(path)
  const past = new Date(Date.now() - SCRATCH_TTL_MS - 60_000)
  utimesSync(path, past, past)
  return path
}

describe("the discovery scratch parent", () => {
  test("it is one directory under the temp directory", () => {
    expect(scratchParent()).toBe(join(tmpdir(), SCRATCH_PARENT))
  })
})

describe("sweeping an abandoned scratch directory", () => {
  test("an entry older than the horizon goes and a fresh one stays", () => {
    const parent = own()
    try {
      const stale = abandoned(join(parent, "discovery-stale"))
      const fresh = join(parent, "discovery-fresh")
      mkdirSync(fresh)

      expect(sweepScratch(parent)).toEqual({ removed: 1 })
      expect(existsSync(stale)).toBe(false)
      expect(existsSync(fresh)).toBe(true)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  test("nothing outside the parent is in reach", () => {
    const base = own()
    try {
      // The sweep is handed one parent; a directory of the same age beside it is not its
      // business, whatever its name looks like.
      const parent = join(base, "parent")
      mkdirSync(parent)
      const neighbour = abandoned(join(base, "discovery-neighbour"))
      abandoned(join(parent, "discovery-stale"))

      sweepScratch(parent)

      expect(existsSync(neighbour)).toBe(true)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  test("a missing parent is nothing to sweep, not a failure", () => {
    const base = own()
    try {
      expect(sweepScratch(join(base, "never-created"))).toEqual({ removed: 0 })
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  test("an entry that cannot be removed is a note, and the rest are still swept", () => {
    const parent = own()
    try {
      const locked = abandoned(join(parent, "discovery-locked"))
      const stale = abandoned(join(parent, "discovery-stale"))
      const note = sweepScratch(parent, (path) => {
        if (path === locked) throw new Error("EBUSY: resource busy or locked")
        rmSync(path, { recursive: true, force: true })
      })

      // The sweep is best effort: one stubborn directory never costs the others, and
      // it never throws — the host gets one line it can log instead.
      expect(note.removed).toBe(1)
      expect(note.note).toContain("EBUSY")
      expect(existsSync(locked)).toBe(true)
      expect(existsSync(stale)).toBe(false)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })
})

describe("removing a directory a child still holds", () => {
  // A Windows directory that is a live process's cwd cannot be deleted: the first
  // attempt throws EBUSY. The retry is what turns that into a removal once the child
  // is gone, which is why the loop exists at all.
  test.skipIf(!WINDOWS)("the retry outlives the child holding it", async () => {
    const base = own()
    const dir = join(base, "held")
    mkdirSync(dir)
    const child = spawn(
      process.execPath,
      ["-e", 'require("node:fs").writeFileSync("ready", "1"); setTimeout(() => {}, 500)'],
      { cwd: dir, stdio: "ignore" },
    )
    const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()))
    try {
      // `ready` proves the child has the directory as its cwd and is holding it.
      await waitFor(() => (existsSync(join(dir, "ready")) ? true : undefined))
      expect(() => rmWithRetry(dir)).not.toThrow()
      expect(existsSync(dir)).toBe(false)
    } finally {
      await exited
      rmSync(base, { recursive: true, force: true })
    }
  })
})
