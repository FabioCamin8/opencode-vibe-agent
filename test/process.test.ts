// Child ownership (SPEC §3.3, §9.8).
//
// The Windows path is proven with real Bun fixture processes: a Job Object is
// created and verified before the caller can write to stdin, a refused
// containment kills the child instead of running it, and teardown empties the
// whole tree — including a grandchild whose parent is the fixture.

import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ContainmentError, running, spawn, stop, stopAll, type SpawnInput } from "../src/runtime/process.ts"

const HANG = join(import.meta.dir, "fake", "hang.ts")
const TREE = join(import.meta.dir, "fake", "tree.ts")
const WINDOWS = process.platform === "win32"

function dir(): string {
  return mkdtempSync(join(tmpdir(), "vibe-process-"))
}

function input(args: string[]): SpawnInput {
  return {
    binary: process.execPath,
    args,
    cwd: dir(),
    env: { PATH: process.env.PATH ?? "", SYSTEMROOT: process.env.SYSTEMROOT ?? "" },
  }
}

function read(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, "utf8").trim() : undefined
}

async function waitFor<T>(probe: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const value = probe()
    if (value !== undefined) return value
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out")
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code === "EPERM"
  }
}

describe("fail closed", () => {
  test("no containment path refuses the run and kills the child", async () => {
    const pidFile = join(dir(), "pid")
    const error = await (async () => {
      try {
        spawn(input([HANG, pidFile]), { contain: null })
        return undefined
      } catch (cause) {
        return cause
      }
    })()
    expect(error).toBeInstanceOf(ContainmentError)
    expect(String((error as Error).message)).toContain("Job Object")
    expect(running()).toBe(0)
    // The child was started and then killed before it could run: a fixture that
    // writes its pid immediately never gets to write it.
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    expect(read(pidFile)).toBeUndefined()
  })

  test("a containment factory that returns nothing is the same refusal", () => {
    expect(() => spawn(input([HANG, join(dir(), "pid")]), { contain: () => undefined })).toThrow(ContainmentError)
    expect(running()).toBe(0)
  })

  test("a factory that throws is wrapped, and the child is not owned", () => {
    const thrown = new Error("no ffi")
    let error: unknown
    try {
      spawn(input([HANG, join(dir(), "pid")]), {
        contain: () => {
          throw thrown
        },
      })
    } catch (cause) {
      error = cause
    }
    expect(error).toBeInstanceOf(ContainmentError)
    expect((error as Error).cause).toBe(thrown)
    expect(running()).toBe(0)
  })
})

describe.skipIf(!WINDOWS)("the Windows job object", () => {
  test("the child is contained and a stop empties its tree", async () => {
    const pidFile = join(dir(), "pid")
    const spawned = spawn(input([HANG, pidFile]))
    expect(spawned.job).toBeDefined()
    expect(running()).toBe(1)
    const pid = Number(await waitFor(() => read(pidFile)))
    const teardown = await stop(spawned.child, 50)
    expect(teardown.confirmed).toBe(true)
    expect(running()).toBe(0)
    expect(alive(pid)).toBe(false)
  })

  test("a grandchild is in the job and dies with it", async () => {
    const root = dir()
    const pidFile = join(root, "pid")
    const grandchildFile = join(root, "grandchild")
    const spawned = spawn(input([TREE, pidFile, grandchildFile]))
    const pid = Number(await waitFor(() => read(pidFile)))
    const grandchild = Number(await waitFor(() => read(grandchildFile)))
    expect(alive(grandchild)).toBe(true)
    const teardown = await stop(spawned.child, 50)
    expect(teardown.confirmed).toBe(true)
    await waitFor(() => (!alive(grandchild) && !alive(pid) ? true : undefined))
  })

  test("a second stop is a no-op", async () => {
    const spawned = spawn(input([HANG, join(dir(), "pid")]))
    expect((await stop(spawned.child, 50)).confirmed).toBe(true)
    expect(await stop(spawned.child, 50)).toEqual({ confirmed: true, note: "already stopped" })
  })

  test("stopAll joins every owned child", async () => {
    spawn(input([HANG, join(dir(), "a")]))
    spawn(input([HANG, join(dir(), "b")]))
    expect(running()).toBe(2)
    const results = await stopAll()
    expect(results.size).toBe(2)
    expect([...results.values()].every((result) => result.confirmed)).toBe(true)
    expect(running()).toBe(0)
  })

  test("a child that ignores stdin is still killed within the budget", async () => {
    const spawned = spawn(input([HANG, join(dir(), "pid")]))
    const started = Date.now()
    const teardown = await stop(spawned.child, 50)
    expect(teardown.confirmed).toBe(true)
    expect(Date.now() - started).toBeLessThan(5_000)
  })
})

describe.skipIf(WINDOWS)("the POSIX process group", () => {
  test("the group is signalled, even after the root exits", async () => {
    const root = dir()
    const pidFile = join(root, "pid")
    const grandchildFile = join(root, "grandchild")
    const spawned = spawn(input([TREE, pidFile, grandchildFile]))
    const grandchild = Number(await waitFor(() => read(grandchildFile)))
    expect(alive(grandchild)).toBe(true)
    const teardown = await stop(spawned.child, 50)
    expect(teardown.confirmed).toBe(true)
    expect(alive(grandchild)).toBe(false)
  })
})
