// Process ownership (SPEC §11; Oracle re-check 1 #5).
//
// The registry owns a tree, not a root. These tests use real process trees:
// a root that keeps running while it has a long-lived grandchild, and a root
// that exits before anything was removed from the registry.

import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawn, stop, running } from "../src/runtime/process.ts"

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

/** A grandchild that writes its own pid and then stays alive. */
function grandchild(path: string, pidFile: string) {
  writeFileSync(
    path,
    `import { writeFileSync } from "node:fs"\n` +
      `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))\n` +
      `setInterval(() => {}, 1000)\n`,
    "utf8",
  )
}

function roots(): { dir: string; child: string; pidFile: string } {
  const dir = mkdtempSync(join(tmpdir(), "vibe-tree-"))
  return { dir, child: join(dir, "grandchild.ts"), pidFile: join(dir, "grandchild.pid") }
}

describe("process tree", () => {
  test.skipIf(process.platform !== "win32")(
    "a live root is stopped together with its descendants and verified",
    async () => {
      const { dir, child, pidFile } = roots()
      const root = join(dir, "root.ts")
      grandchild(child, pidFile)
      writeFileSync(
        root,
        `import { spawn } from "node:child_process"\n` +
          // `detached` keeps the grandchild out of the root's own job object, so
          // it survives whatever happens to the root's own children.
          `const c = spawn(process.execPath, [${JSON.stringify(child)}], { stdio: "ignore", detached: true })\n` +
          `c.unref()\n` +
          `process.stdin.resume()\n` +
          `setInterval(() => {}, 1000)\n`,
        "utf8",
      )

      const handle = spawn({ binary: process.execPath, args: [root], cwd: dir, env: process.env as Record<string, string> })
      try {
        await waitFor(() => (existsSync(pidFile) ? true : undefined))
        const id = Number(readFileSync(pidFile, "utf8"))
        expect(id).toBeGreaterThan(0)
        expect(alive(id)).toBe(true)
        expect(running()).toBe(1)

        // stdin EOF is not enough: the root ignores it, so the teardown has to
        // take the whole recorded tree.
        const teardown = await stop(handle, 1_500)
        expect(teardown.confirmed).toBe(true)
        await waitFor(() => (alive(id) ? undefined : true))
        expect(alive(id)).toBe(false)
        expect(running()).toBe(0)
      } finally {
        await stop(handle).catch(() => {})
      }
    },
    120_000,
  )

  test.skipIf(process.platform !== "win32")(
    "a root that exits first keeps ownership until the teardown confirms it",
    async () => {
      const { dir, child, pidFile } = roots()
      const root = join(dir, "root.ts")
      grandchild(child, pidFile)
      writeFileSync(
        root,
        `import { spawn } from "node:child_process"\n` +
          `const c = spawn(process.execPath, [${JSON.stringify(child)}], { stdio: "ignore", detached: true })\n` +
          `c.unref()\n` +
          `setTimeout(() => process.exit(0), 400)\n`,
        "utf8",
      )

      const handle = spawn({ binary: process.execPath, args: [root], cwd: dir, env: process.env as Record<string, string> })
      try {
        await waitFor(() => (existsSync(pidFile) ? true : undefined))
        const id = Number(readFileSync(pidFile, "utf8"))
        await waitFor(() => (handle.exitCode !== null ? true : undefined))
        // Root exit does not discard tree ownership: the child stays registered
        // until a teardown has confirmed the tree (Oracle re-check 1 #5).
        expect(running()).toBe(1)

        const teardown = await stop(handle)
        expect(teardown.confirmed).toBe(true)
        expect(running()).toBe(0)
        expect(alive(id)).toBe(false)
      } finally {
        await stop(handle).catch(() => {})
      }
    },
    120_000,
  )
})
