// Process ownership across plugin instances (ARCHITECTURE §3.5, §9.8).
//
// The registry of children is global so a hot re-import and the exit hook still
// see every tree. Normal disposal must not use that reach: disposing one
// `Sessions` object stops the children it started and nothing else.

import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { running, spawn, stopAll, type SpawnInput } from "../src/runtime/process.ts"
import { conversation, harness, userPrompt, waitFor } from "./lib/harness.ts"

const IDLE = join(import.meta.dir, "fake", "idle.ts")

function script(): unknown {
  return {
    turns: [
      [{ text: "started" }, { afterMs: 400 }],
      [{ text: "second" }],
    ],
  }
}

describe("process ownership", () => {
  test("disposing one instance leaves another instance's child running", async () => {
    // A stays inside its turn; B finishes it. Both children exist at once, which
    // is what a global `stopAll()` got wrong.
    const a = harness(
      { turns: [[{ text: "started" }, { afterMs: 60_000 }], [{ text: "second" }]], onCancel: "hang" },
      { cancelSettleMs: 100 },
    )
    const b = harness(script())
    const turnA = a.drive({ prompt: userPrompt("a1") })
    const turnB = b.drive({ prompt: userPrompt("b1") })
    const received = (h: typeof a) =>
      h.entries("recv").some((entry) => entry.method === "session/prompt") ? true : undefined
    await waitFor(() => (received(a) && received(b) ? true : undefined))
    expect(running()).toBe(2)

    await a.dispose()
    await turnA.catch(() => undefined)
    // A's tree is gone; B's is untouched and still owned by B.
    expect(running()).toBe(1)

    // The same child serves B's next turn: it was never terminated.
    const parts = await b.drive({ prompt: conversation("b1", "b2") })
    expect(parts.some((part) => part.type === "text-delta")).toBe(true)
    await turnB
    expect(running()).toBe(1)

    await b.dispose()
    expect(running()).toBe(0)
  })

  test("an owner-scoped stop leaves other owners' children alone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-owner-"))
    const first = Symbol("owner-one")
    const second = Symbol("owner-two")
    const input = (name: string, owner: symbol): SpawnInput => ({
      binary: process.execPath,
      args: [IDLE, join(dir, name)],
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", SYSTEMROOT: process.env.SYSTEMROOT ?? "" },
      owner,
    })
    const one = spawn(input("one.pid", first))
    const two = spawn(input("two.pid", second))
    // Model discovery registers under its own owner, so it is not a Sessions
    // instance's child even while both are alive in the same host process.
    const discovery = spawn(input("discovery.pid", Symbol("discovery")))
    expect(running()).toBe(3)

    const stopped = await stopAll(first)
    expect([...stopped.keys()]).toEqual([one.child])
    expect(running()).toBe(2)
    const rest = await stopAll()
    expect([...rest.keys()].map((child) => child.pid).sort()).toEqual(
      [two.child.pid, discovery.child.pid].sort(),
    )
    expect(running()).toBe(0)
  })
})
