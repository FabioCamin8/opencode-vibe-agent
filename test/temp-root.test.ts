// The run root (CONTRIBUTING "Verification"): `bunfig.toml` preloads
// `./lib/temp-root.ts`, so every test in a run writes under one directory that is
// removed when the run ends — and a root a killed run left behind is swept at the
// next start.
//
// `process.on("exit")` cannot do that removal: under `bun test` Bun runs no exit
// listener, and a preload's top-level `afterAll` fires on registration. The removal
// is therefore a detached janitor that watches this process's pid; this file checks
// the observable result, not the mechanism.

import { describe, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { rmWithRetry } from "../src/temp.ts"
import { waitFor } from "./lib/harness.ts"

/** The one parent a run's root lives under, named by the preload. */
const PARENT = "opencode-vibe-agent-tests"

/** A pid no process holds: a real process that has already exited. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" })
  const pid = child.pid
  await new Promise<void>((resolve) => child.on("exit", () => resolve()))
  if (pid === undefined) throw new Error("the probe process never reported a pid")
  return pid
}

describe("this run's temp directory", () => {
  test("it is a run root, and a child process inherits it", () => {
    const root = tmpdir()
    expect(root).toContain(PARENT)
    // The preload's own directory name: this process's pid, then its random suffix.
    expect(basename(root)).toStartWith(`${process.pid}-`)
    // Every temp variable points at the same place, because a spawned child may read
    // any of them: the fake agent, the bridge and the node fixtures all inherit this.
    expect(process.env.TMPDIR).toBe(root)
    expect(process.env.TEMP).toBe(root)
    expect(process.env.TMP).toBe(root)

    // A spawned child reads the environment it is given, and every child this suite
    // starts — the fake agent, the bridge, the node fixtures — is given this process's
    // own, so the redirect reaches them without a line in any test. (Bun passes its
    // startup snapshot when `env` is omitted, which is why the handover is explicit.)
    const child = spawnSync(process.execPath, ["-e", "process.stdout.write(require('node:os').tmpdir())"], {
      encoding: "utf8",
      env: { ...process.env },
    })
    expect(child.status).toBe(0)
    expect(child.stdout.trim()).toBe(root)
  })
})

describe("a run that ends", () => {
  test("removes its own root and sweeps what a killed run left behind", async () => {
    const parent = join(tmpdir(), PARENT)
    mkdirSync(parent, { recursive: true })
    const past = new Date(Date.now() - 7 * 60 * 60 * 1000)
    // A root from a run whose process is gone: swept by pid liveness.
    const killed = join(parent, `${await deadPid()}-killed`)
    mkdirSync(killed)
    // A root whose name carries no pid: only age can decide, so an old one goes…
    const unreadable = join(parent, "no-pid-here")
    mkdirSync(unreadable)
    utimesSync(unreadable, past, past)
    // …and a fresh one stays, because it may be a run that is starting right now.
    const starting = join(parent, "also-no-pid")
    mkdirSync(starting)

    const dir = mkdtempSync(join(tmpdir(), "vibe-probe-run-"))
    const preload = join(import.meta.dir, "lib", "temp-root.ts").replaceAll("\\", "/")
    writeFileSync(join(dir, "bunfig.toml"), `[test]\npreload = [${JSON.stringify(preload)}]\n`, "utf8")
    writeFileSync(
      join(dir, "probe.test.ts"),
      [
        'import { expect, test } from "bun:test"',
        'import { mkdtempSync } from "node:fs"',
        'import { tmpdir } from "node:os"',
        'import { basename, join } from "node:path"',
        'test("the preload replaced the inherited temp directory", () => {',
        "  // The inherited value is this run's root, named after this run's parent pid:",
        "  // only the preload could have replaced it with one named after this process.",
        "  expect(basename(tmpdir())).toStartWith(`${process.pid}-`)",
        '  mkdtempSync(join(tmpdir(), "vibe-inner-"))',
        "})",
        "",
      ].join("\n"),
      "utf8",
    )

    try {
      // The child is given this process's environment, so its own preload nests its run
      // root under the one this run is using — exactly as every fixture here does.
      const child = spawnSync(process.execPath, ["test"], { cwd: dir, encoding: "utf8", env: { ...process.env } })
      // Bun reports a test run on stderr, so both streams are the run's own output.
      expect(`${child.stdout}${child.stderr}`).toContain("1 pass")
      expect(child.status).toBe(0)

      // The child's root is removed by its own janitor once the child is gone, so the
      // parent settles on the one entry the rules keep: a run may be starting right now.
      const settled = await waitFor(() => {
        const entries = readdirSync(parent)
        return entries.some((name) => /^\d+-/.test(name)) ? undefined : entries.sort()
      })
      expect(settled).toEqual([basename(starting)])
      expect(existsSync(killed)).toBe(false)
      expect(existsSync(unreadable)).toBe(false)
      // This run is still alive, and its own root was never a candidate.
      expect(existsSync(tmpdir())).toBe(true)
    } finally {
      // The child's janitor may still be exiting when the assertions finish; a retry is
      // what the suite's own removal needs here too.
      rmWithRetry(dir)
      rmSync(killed, { recursive: true, force: true })
      rmSync(unreadable, { recursive: true, force: true })
      rmSync(starting, { recursive: true, force: true })
    }
  })
})
