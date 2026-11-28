// Process ownership (SPEC §11; Oracle re-check 1 #5, re-check 2 Blockers 1–2).
//
// The registry owns a tree, not a root. The Windows tests use real process trees
// (Bun fixtures only): a root that keeps running while it has a long-lived
// grandchild, a grandchild whose intermediate parent exited, a child spawned
// while the teardown is already running, and roots that need to be killed.
//
// Three cases cannot be produced with real processes, so they are injected
// through the documented hooks: a root that cannot be killed, a process table
// that cannot be read, and a pid that was reused by a stranger.

import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { __forget, readTable, running, spawn, stop, type ProcessEntry } from "../src/runtime/process.ts"

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code === "EPERM"
  }
}

async function waitFor<T>(probe: () => T | undefined, timeoutMs = 20_000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const value = probe()
    if (value !== undefined) return value
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out")
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "vibe-tree-"))
}

function kill(pid: number | undefined) {
  if (pid === undefined) return
  try {
    process.kill(pid, "SIGKILL")
  } catch {
    // Already gone.
  }
}

/** A Bun fixture that writes its own pid and then stays alive. */
function sleeper(dir: string, name: string, pidFile: string): string {
  const path = join(dir, `${name}.ts`)
  writeFileSync(
    path,
    `import { writeFileSync } from "node:fs"\n` +
      `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))\n` +
      `process.stdin.resume()\n` +
      `setInterval(() => {}, 1000)\n`,
    "utf8",
  )
  return path
}

/**
 * root → middle → grandchild, where `middle` exits immediately: the grandchild's
 * parent is gone and the parent chain no longer reaches the root.
 */
function orphanChain(dir: string): {
  root: string
  rootPid: string
  middlePid: string
  grandchildPid: string
} {
  const grandchildPid = join(dir, "grandchild.pid")
  const grandchild = sleeper(dir, "grandchild", grandchildPid)
  const middlePid = join(dir, "middle.pid")
  const middle = join(dir, "middle.ts")
  writeFileSync(
    middle,
    `import { spawn } from "node:child_process"\n` +
      `import { writeFileSync } from "node:fs"\n` +
      `writeFileSync(${JSON.stringify(middlePid)}, String(process.pid))\n` +
      `const c = spawn(process.execPath, [${JSON.stringify(grandchild)}], { stdio: "ignore", detached: true })\n` +
      `c.unref()\n` +
      `setTimeout(() => process.exit(0), 300)\n`,
    "utf8",
  )
  const rootPid = join(dir, "root.pid")
  const root = join(dir, "root.ts")
  writeFileSync(
    root,
    `import { spawn } from "node:child_process"\n` +
      `import { writeFileSync } from "node:fs"\n` +
      `const middle = spawn(process.execPath, [${JSON.stringify(middle)}], { stdio: "ignore" })\n` +
      `writeFileSync(${JSON.stringify(rootPid)}, String(process.pid))\n` +
      `process.stdin.resume()\n` +
      `setInterval(() => {}, 1000)\n`,
    "utf8",
  )
  return { root, rootPid, middlePid, grandchildPid }
}

describe("process tree", () => {
  test.skipIf(process.platform !== "win32")(
    "a live root is stopped together with its descendants and verified",
    async () => {
      const dir = tempDir()
      const child = sleeper(dir, "grandchild", join(dir, "grandchild.pid"))
      const root = join(dir, "root.ts")
      writeFileSync(
        root,
        `import { spawn } from "node:child_process"\n` +
          `const c = spawn(process.execPath, [${JSON.stringify(child)}], { stdio: "ignore", detached: true })\n` +
          `c.unref()\n` +
          `process.stdin.resume()\n` +
          `setInterval(() => {}, 1000)\n`,
        "utf8",
      )

      const handle = spawn({ binary: process.execPath, args: [root], cwd: dir, env: process.env as Record<string, string> })
      const grandchild = join(dir, "grandchild.pid")
      try {
        await waitFor(() => (existsSync(grandchild) ? true : undefined))
        const id = Number(readFileSync(grandchild, "utf8"))
        expect(alive(id)).toBe(true)
        expect(running()).toBe(1)

        // stdin EOF is not enough: the root ignores it, so the teardown has to
        // take the whole tree.
        const teardown = await stop(handle, 1_500)
        expect(teardown.confirmed).toBe(true)
        await waitFor(() => (alive(id) ? undefined : true))
        expect(alive(id)).toBe(false)
        expect(running()).toBe(0)
      } finally {
        await stop(handle, 200).catch(() => {})
        __forget(handle)
      }
    },
    120_000,
  )

  test.skipIf(process.platform !== "win32")(
    "a root that exits first keeps ownership until the teardown confirms it",
    async () => {
      const dir = tempDir()
      const child = sleeper(dir, "grandchild", join(dir, "grandchild.pid"))
      const root = join(dir, "root.ts")
      writeFileSync(
        root,
        `import { spawn } from "node:child_process"\n` +
          `const c = spawn(process.execPath, [${JSON.stringify(child)}], { stdio: "ignore", detached: true })\n` +
          `c.unref()\n` +
          `setTimeout(() => process.exit(0), 400)\n`,
        "utf8",
      )

      const handle = spawn({ binary: process.execPath, args: [root], cwd: dir, env: process.env as Record<string, string> })
      const grandchild = join(dir, "grandchild.pid")
      try {
        await waitFor(() => (existsSync(grandchild) ? true : undefined))
        const id = Number(readFileSync(grandchild, "utf8"))
        await waitFor(() => (handle.exitCode !== null ? true : undefined))
        // Root exit does not discard tree ownership: the child stays registered
        // until a teardown has confirmed the tree.
        expect(running()).toBe(1)

        const teardown = await stop(handle)
        expect(teardown.confirmed).toBe(true)
        expect(running()).toBe(0)
        expect(alive(id)).toBe(false)
      } finally {
        await stop(handle, 200).catch(() => {})
        __forget(handle)
      }
    },
    120_000,
  )

  test.skipIf(process.platform !== "win32")(
    "a grandchild whose intermediate parent exited is still taken",
    async () => {
      const dir = tempDir()
      const chain = orphanChain(dir)
      const handle = spawn({
        binary: process.execPath,
        args: [chain.root],
        cwd: dir,
        env: process.env as Record<string, string>,
      })
      let grandchild: number | undefined
      try {
        await waitFor(() => (existsSync(chain.grandchildPid) ? true : undefined))
        grandchild = Number(readFileSync(chain.grandchildPid, "utf8"))
        const middle = Number(readFileSync(chain.middlePid, "utf8"))
        // The intermediate parent is gone, so the parent chain no longer reaches
        // the root: only launch-time containment can still see the grandchild.
        await waitFor(() => (alive(middle) ? undefined : true))
        expect(alive(grandchild)).toBe(true)

        const teardown = await stop(handle, 1_500)
        expect(teardown.confirmed).toBe(true)
        expect(running()).toBe(0)
        await waitFor(() => (alive(grandchild!) ? undefined : true))
        expect(alive(grandchild)).toBe(false)
      } finally {
        await stop(handle, 200).catch(() => {})
        __forget(handle)
        kill(grandchild)
      }
    },
    120_000,
  )

  test.skipIf(process.platform !== "win32")(
    "a child spawned while the teardown runs is still taken",
    async () => {
      const dir = tempDir()
      const late = sleeper(dir, "late", join(dir, "late.pid"))
      const root = join(dir, "root.ts")
      writeFileSync(
        root,
        `import { spawn } from "node:child_process"\n` +
          `import { writeFileSync } from "node:fs"\n` +
          // Spawns its child only once stdin closes: after the teardown started.
          `process.stdin.on("end", () => {\n` +
          `  const c = spawn(process.execPath, [${JSON.stringify(late)}], { stdio: "ignore", detached: true })\n` +
          `  c.unref()\n` +
          `  writeFileSync(${JSON.stringify(join(dir, "late.pid"))}, String(c.pid))\n` +
          `  setTimeout(() => process.exit(0), 100)\n` +
          `})\n` +
          `process.stdin.resume()\n` +
          `setInterval(() => {}, 1000)\n`,
        "utf8",
      )

      const handle = spawn({ binary: process.execPath, args: [root], cwd: dir, env: process.env as Record<string, string> })
      let latePid: number | undefined
      try {
        const stopping = stop(handle, 5_000)
        const pidFile = join(dir, "late.pid")
        await waitFor(() => (existsSync(pidFile) ? true : undefined))
        latePid = Number(readFileSync(pidFile, "utf8"))
        expect(alive(latePid)).toBe(true)
        const teardown = await stopping
        expect(teardown.confirmed).toBe(true)
        await waitFor(() => (alive(latePid!) ? undefined : true))
        expect(alive(latePid)).toBe(false)
      } finally {
        await stop(handle, 200).catch(() => {})
        __forget(handle)
        kill(latePid)
      }
    },
    120_000,
  )
})

describe("enumeration fallback", () => {
  test.skipIf(process.platform !== "win32")(
    "an intermediate parent that exited leaves the tree unconfirmed and untouched",
    async () => {
      const dir = tempDir()
      const chain = orphanChain(dir)
      const handle = spawn({
        binary: process.execPath,
        args: [chain.root],
        cwd: dir,
        env: process.env as Record<string, string>,
      })
      let grandchild: number | undefined
      try {
        await waitFor(() => (existsSync(chain.grandchildPid) ? true : undefined))
        grandchild = Number(readFileSync(chain.grandchildPid, "utf8"))
        const middle = Number(readFileSync(chain.middlePid, "utf8"))
        await waitFor(() => (alive(middle) ? undefined : true))
        expect(alive(middle)).toBe(false)

        // With containment unavailable, the chain is broken: the grandchild is
        // invisible to enumeration, so the teardown may not claim the tree.
        // Only this fixture's rows are read, so an unrelated process of the
        // machine cannot change the outcome of the assertion below.
        const chainPids = new Set([handle.pid, middle, grandchild])
        const snapshot = async (timeout: number) =>
          (await readTable(timeout))?.filter((entry) => chainPids.has(entry.pid) || chainPids.has(entry.parent))
        const teardown = await stop(handle, 500, { budgetMs: 20_000, hooks: { job: null, snapshot } })
        expect(teardown.confirmed).toBe(false)
        expect(teardown.note ?? "").toContain("no live parent")
        // The pid was never killed: an unattributable process is left alone.
        expect(alive(grandchild)).toBe(true)
        // And the registration is kept, so a later attempt can finish the job.
        expect(running()).toBe(1)
      } finally {
        await stop(handle, 200).catch(() => {})
        __forget(handle)
        kill(grandchild)
      }
    },
    120_000,
  )

  test.skipIf(process.platform !== "win32")(
    "a missing process snapshot is never an empty list",
    async () => {
      const dir = tempDir()
      const root = sleeper(dir, "root", join(dir, "root.pid"))
      const handle = spawn({ binary: process.execPath, args: [root], cwd: dir, env: process.env as Record<string, string> })
      const pid = join(dir, "root.pid")
      try {
        await waitFor(() => (existsSync(pid) ? true : undefined))
        const teardown = await stop(handle, 500, {
          budgetMs: 2_000,
          hooks: { job: null, snapshot: async () => undefined },
        })
        expect(teardown.confirmed).toBe(false)
        expect(teardown.note ?? "").toContain("no process snapshot")
        expect(running()).toBe(1)
      } finally {
        await stop(handle, 200).catch(() => {})
        __forget(handle)
      }
    },
    60_000,
  )

  test.skipIf(process.platform !== "win32")(
    "a root that refuses to die stays registered and unconfirmed",
    async () => {
      const dir = tempDir()
      const root = sleeper(dir, "root", join(dir, "root.pid"))
      const handle = spawn({ binary: process.execPath, args: [root], cwd: dir, env: process.env as Record<string, string> })
      const pid = join(dir, "root.pid")
      const rootPid = await waitFor(() => {
        if (!existsSync(pid)) return undefined
        return Number(readFileSync(pid, "utf8"))
      })
      const killed: number[] = []
      try {
        const teardown = await stop(handle, 200, {
          budgetMs: 500,
          hooks: {
            job: null,
            alive: (candidate) => candidate === rootPid,
            kill: async (candidate) => {
              killed.push(candidate)
              return false
            },
            snapshot: async () => [{ pid: rootPid, parent: 0, started: 0 }],
          },
        })
        expect(teardown.confirmed).toBe(false)
        expect(teardown.note ?? "").toContain(`${rootPid} survived its kill`)
        expect(teardown.note ?? "").toContain("not observed exited")
        expect(running()).toBe(1)
        expect(killed).toEqual([rootPid])
      } finally {
        __forget(handle)
        kill(rootPid)
      }
    },
    60_000,
  )

  test.skipIf(process.platform !== "win32")(
    "a reused pid is never killed and makes the teardown unconfirmed",
    async () => {
      const dir = tempDir()
      const root = sleeper(dir, "root", join(dir, "root.pid"))
      const stranger = sleeper(dir, "stranger", join(dir, "stranger.pid"))
      const handle = spawn({ binary: process.execPath, args: [root], cwd: dir, env: process.env as Record<string, string> })
      const strangerHandle = spawn({
        binary: process.execPath,
        args: [stranger],
        cwd: dir,
        env: process.env as Record<string, string>,
      })
      const rootPid = await waitFor(() => {
        if (!existsSync(join(dir, "root.pid"))) return undefined
        return Number(readFileSync(join(dir, "root.pid"), "utf8"))
      })
      const strangerPid = await waitFor(() => {
        if (!existsSync(join(dir, "stranger.pid"))) return undefined
        return Number(readFileSync(join(dir, "stranger.pid"), "utf8"))
      })
      const killed: number[] = []
      // Creation times are FILETIMEs; both are newer than the spawn floor.
      const newer = (Date.now() + 11_644_473_600_000) * 10_000
      const tables: ProcessEntry[][] = [
        // Capture: the stranger is recorded as a child of the root.
        [
          { pid: rootPid, parent: 0, started: 0 },
          { pid: strangerPid, parent: rootPid, started: newer + 1_000 },
        ],
        // Revalidation: the pid now carries a different creation time.
        [
          { pid: rootPid, parent: 0, started: 0 },
          { pid: strangerPid, parent: 1, started: newer + 2_000 },
        ],
        // After the kill: the stranger is still there, as its own process.
        [{ pid: strangerPid, parent: 1, started: newer + 2_000 }],
      ]
      try {
        const teardown = await stop(handle, 200, {
          budgetMs: 2_000,
          hooks: {
            job: null,
            alive: (candidate) => candidate === strangerPid || candidate === rootPid,
            kill: async (candidate) => {
              killed.push(candidate)
              return true
            },
            snapshot: async () => tables.shift() ?? [],
          },
        })
        expect(teardown.confirmed).toBe(false)
        expect(teardown.note ?? "").toContain("was reused; not killed")
        // Only the root was targeted: the reused pid belongs to somebody else.
        expect(killed).toEqual([rootPid])
        expect(alive(strangerPid)).toBe(true)
      } finally {
        __forget(handle)
        kill(rootPid)
        await stop(strangerHandle, 200).catch(() => {})
        __forget(strangerHandle)
      }
    },
    60_000,
  )

  test.skipIf(process.platform !== "win32")(
    "tearing down several sessions does not stall the event loop",
    async () => {
      const dir = tempDir()
      // Three roots that ignore stdin EOF, so each teardown has to enumerate,
      // kill and verify a tree. A synchronous helper (the previous
      // `spawnSync` path) would freeze the loop for seconds per child and any
      // parked bridge request would miss its own deadline.
      const handles = [0, 1, 2].map((index) => {
        const root = sleeper(dir, `root-${index}`, join(dir, `root-${index}.pid`))
        return spawn({ binary: process.execPath, args: [root], cwd: dir, env: process.env as Record<string, string> })
      })
      const ticks: number[] = []
      const timer = setInterval(() => ticks.push(Date.now()), 20)
      const roots = new Set(handles.map((handle) => handle.pid))
      // The real table (a real powershell round trip per snapshot) with the
      // rows of this test kept: an unrelated process of the machine that loses
      // its parent during the window is not this teardown's business.
      const snapshot = async (timeout: number) =>
        (await readTable(timeout))?.filter((entry) => roots.has(entry.pid) || roots.has(entry.parent))
      try {
        await waitFor(() => (handles.every((_, index) => existsSync(join(dir, `root-${index}.pid`))) ? true : undefined))
        const results = await Promise.all(
          handles.map((handle) => stop(handle, 300, { budgetMs: 9_000, hooks: { job: null, snapshot } })),
        )
        expect(results.every((result) => result.confirmed)).toBe(true)
        expect(running()).toBe(0)
        // The longest gap between two loop turns: with a blocking helper this is
        // the whole enumeration (about a second per child, back to back).
        const gaps = ticks.slice(1).map((tick, index) => tick - ticks[index]!)
        expect(ticks.length).toBeGreaterThan(4)
        expect(Math.max(0, ...gaps)).toBeLessThan(1_500)
      } finally {
        clearInterval(timer)
        for (const handle of handles) {
          await stop(handle, 200).catch(() => {})
          __forget(handle)
        }
      }
    },
    180_000,
  )
})
