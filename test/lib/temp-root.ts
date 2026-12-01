// The one temp root every test in this run writes under (CONTRIBUTING "Verification").
//
// `bunfig.toml` preloads this before any test module loads, so the redirect reaches
// every `tmpdir()` call there is — the harness's, each fixture's, the fake agent's and
// the bridge's — without a line of per-test code.
//
// The removal at the end is a detached janitor (`./temp-root-janitor.ts`): under
// `bun test` Bun runs no `process.on("exit")` listener (verified) and a preload's
// top-level `afterAll` fires on registration, so nothing in this process can remove the
// root when the run ends. A root whose run was killed outright is swept here, at the
// start of the next run, by pid liveness.
//
// Nothing outside `<os temp>/opencode-vibe-agent-tests/` is ever touched.

import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { rmWithRetry } from "../../src/temp.ts"

/** The one parent a run's root lives under. */
const PARENT = "opencode-vibe-agent-tests"

/** A name that carries no pid is swept only once it is this old. */
const UNKNOWN_PID_TTL_MS = 6 * 60 * 60 * 1000

/** How long the janitor watches a run before leaving its root to the next run. */
const JANITOR_CAP_MS = 6 * 60 * 60 * 1000

// A preload can be loaded again by a re-executed worker, and a second root would only
// add a directory to clean: the first one stays this process's temp directory.
const scope = globalThis as typeof globalThis & { vibeAgentTestTempRoot?: string }

/** A process that still exists is a run that may still need its root. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code === "EPERM"
  }
}

/**
 * Removes the roots an earlier run left behind.
 *
 * A root named after a live pid belongs to a run that is going right now and is never a
 * candidate — that is what makes concurrent runs safe. A name that carries no pid can
 * only be judged by age, and is kept while it is recent for the same reason.
 */
function sweep(parent: string): void {
  let names: string[]
  try {
    names = readdirSync(parent)
  } catch {
    return
  }
  const horizon = Date.now() - UNKNOWN_PID_TTL_MS
  for (const name of names) {
    const path = join(parent, name)
    try {
      const entry = statSync(path)
      if (!entry.isDirectory()) continue
      const pid = Number(/^(\d+)-/.exec(name)?.[1])
      const stale = Number.isInteger(pid) ? !alive(pid) : entry.mtimeMs < horizon
      if (stale) rmWithRetry(path)
    } catch {
      // Gone already, or not removable yet: the next run sweeps it.
    }
  }
}

function install(): void {
  // The inherited temp directory, read before the redirect below moves it.
  const parent = join(tmpdir(), PARENT)
  mkdirSync(parent, { recursive: true })
  sweep(parent)
  const root = mkdtempSync(join(parent, `${process.pid}-`))
  const janitor = join(import.meta.dir, "temp-root-janitor.ts")
  // Started before the environment moves: the janitor owes no temp directory of its own.
  // Its cwd is the parent rather than the caller's: an inherited cwd would keep that
  // directory locked for as long as the janitor lives, and the parent is never removed.
  // A janitor that cannot start is not the suite's problem — the next run sweeps the root.
  try {
    spawn(process.execPath, [janitor, root, String(process.pid), String(JANITOR_CAP_MS)], {
      cwd: parent,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    }).unref()
  } catch {
    // The run goes ahead with a root the next run will sweep.
  }
  process.env.TMPDIR = root
  process.env.TEMP = root
  process.env.TMP = root
  scope.vibeAgentTestTempRoot = root
}

if (scope.vibeAgentTestTempRoot === undefined) install()
