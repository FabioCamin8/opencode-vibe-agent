// Teardown, fencing and the allowance of a live turn (SPEC §3.3, §9.7, §9.8).
//
// Three things this file proves, each of which the review found missing:
//   - a fence reaches queued, starting and utility turns, so no child is spawned
//     after `session.deleted` or dispose, and a pending assertion is joined;
//   - a confirmed teardown is what clears the admission marker;
//   - a teardown that cannot be confirmed is reported, keeps the Job Object handle
//     (so kill-on-close remains the guarantee) and fails the turn instead of being
//     discarded.
//
// The unconfirmed case runs last in the file: it deliberately keeps one
// registration, so it cannot colour another test's `running()` count.

import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { STORAGE_ADMISSION } from "../src/config.ts"
import { TurnRefused } from "../src/acp/turn.ts"
import { running } from "../src/runtime/process.ts"
import type { AssertRequest } from "../src/acp/permission.ts"
import { harness, userPrompt, waitFor } from "./lib/harness.ts"

const WINDOWS = process.platform === "win32"
const KEY = STORAGE_ADMISSION + "session-1"

/** A job that cannot report its members until `confirm` is called. */
function unprovableJob() {
  let closed = 0
  let state: number | undefined = undefined
  return {
    job: {
      active: () => state,
      terminate: () => {},
      close: () => {
        closed += 1
      },
    },
    closed: () => closed,
    confirm: () => {
      state = 0
    },
  }
}

describe("the fence", () => {
  test("a queued turn never spawns after session.deleted", async () => {
    const h = harness({ turns: [[{ text: "started" }], [{ text: "second" }]], onCancel: "hang" })
    const first = h.drive({ prompt: userPrompt("first") })
    await waitFor(() => (h.entries("hang").length > 0 ? true : undefined))
    const second = h.drive({ prompt: userPrompt("second") })
    await h.turns.stop("session-1", "session deleted")
    await first
    await expect(second).rejects.toThrow(/session was deleted/)
    // Only the first turn ever reached a prompt.
    expect(h.entries("recv").filter((entry) => entry.method === "session/prompt").length).toBe(1)
    expect(running()).toBe(0)
    await h.dispose()
  })

  test("a turn that starts after dispose is refused without a child", async () => {
    const h = harness({ turns: [[{ text: "never" }]] })
    await h.dispose()
    await expect(h.drive({ prompt: userPrompt("late") })).rejects.toThrow(/shutting down/)
    expect(h.log()).toEqual([])
  })

  test("dispose fences a utility turn", async () => {
    const h = harness({ turns: [[{ text: "started" }]], onCancel: "hang" })
    const title = h.drive({ prompt: userPrompt("a title"), kind: "title" })
    await waitFor(() => (h.entries("hang").length > 0 ? true : undefined))
    expect(running()).toBe(1)
    await h.turns.dispose()
    await expect(title).rejects.toThrow()
    expect(running()).toBe(0)
  })

  test("an aborted turn joins the assertion fiber it interrupts", async () => {
    const seen: AssertRequest[] = []
    let finalizers = 0
    const h = harness(
      {
        turns: [
          [
            { call: { id: "c1", tool: "read_file", input: { filePath: "a.txt", offset: null, limit: 2000 } } },
            { permission: { id: "c1" } },
          ],
        ],
      },
      {
        // A pending assertion whose finalizer is what a fence has to reach.
        assert: (input) =>
          Effect.sync(() => {
            seen.push(input)
          }).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(
              Effect.sync(() => {
                finalizers += 1
              }),
            ),
          ),
      },
    )
    const abort = new AbortController()
    const turn = h.drive({ prompt: userPrompt("read"), signal: abort.signal })
    await waitFor(() => (seen.length > 0 ? true : undefined))
    abort.abort()
    await turn
    // Joined: the fence returned only after the interrupted fiber's finalizer ran.
    expect(finalizers).toBe(1)
    expect(seen[0]?.action).toBe("read")
    expect(running()).toBe(0)
    await h.dispose()
  })
})

describe.skipIf(!WINDOWS)("the Windows job handle", () => {
  test("a confirmed teardown clears the marker", async () => {
    const h = harness({ turns: [[{ text: "ok" }]] })
    await h.drive({ prompt: userPrompt("hello") })
    expect(h.storage.values.has(KEY)).toBe(false)
    expect(running()).toBe(0)
    await h.dispose()
  })

  test("a teardown that cannot prove the tree is gone fails the turn and keeps the marker", async () => {
    const unprovable = unprovableJob()
    const h = harness({ turns: [[{ text: "ok" }]] }, { contain: () => unprovable.job })
    const error = await h
      .drive({ prompt: userPrompt("hello") })
      .then(() => undefined)
      .catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(TurnRefused)
    expect(String((error as Error).message)).toContain("could not be confirmed gone")
    // Kill-on-close remains the guarantee, so the handle is not released.
    expect(unprovable.closed()).toBe(0)
    expect(h.events.some((event) => event.event === "teardown.unconfirmed")).toBe(true)
    // The turn may have acted, so its marker is not cleared.
    expect(h.storage.values.has(KEY)).toBe(true)
    // The retained registration can still be reconciled, and dispose proves it.
    unprovable.confirm()
    await h.dispose()
    expect(unprovable.closed()).toBe(1)
    expect(running()).toBe(0)
  })
})
