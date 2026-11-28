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
import { withCleanup } from "../src/runtime/cleanup.ts"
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

  test("two overlapping assertions are both joined, and each deregisters itself", async () => {
    // The first assertion completes; the second is still pending. A registry that
    // is cleared by the first completion would lose the second, and the fence would
    // then interrupt nothing (R4).
    const started: string[] = []
    let finalizers = 0
    const h = harness(
      {
        turns: [
          [
            { call: { id: "c1", tool: "read_file", input: { filePath: "a.txt", offset: null, limit: 2000 } } },
            { call: { id: "c2", tool: "read_file", input: { filePath: "b.txt", offset: null, limit: 2000 } } },
            { permissions: [{ id: "c1" }, { id: "c2" }] },
          ],
        ],
      },
      {
        assert: (input) => {
          const target = String(input.resources[0])
          return Effect.sync(() => {
            started.push(target)
          }).pipe(
            Effect.andThen(target === "a.txt" ? Effect.void : Effect.never),
            Effect.ensuring(
              Effect.promise(async () => {
                // Delayed on purpose: the fence has to *join* the finalizer, not
                // merely request the interrupt.
                await new Promise((resolve) => setTimeout(resolve, 50))
                finalizers += 1
              }),
            ),
          )
        },
      },
    )
    const turn = h.drive({ prompt: userPrompt("read both") }).catch(() => [])
    await waitFor(() => (started.length >= 2 ? true : undefined))
    // The first assertion has completed and deregistered; the second is outstanding.
    await waitFor(() => (finalizers >= 1 ? true : undefined))
    await h.turns.stop("session-1", "session deleted")
    await turn
    // Joined before the fence returned, so both finalizers have run.
    expect(finalizers).toBe(2)
    expect(running()).toBe(0)
    await h.dispose()
  })

  test("an abort and a prompt failure share one join and wait for its delayed finalizer", async () => {
    // Two terminal paths overlap: the abort fences the turn, and the prompt fails on
    // its own while the approval is still outstanding. Both must await *the same*
    // join, so neither the turn nor the stop can complete before the finalizer ran.
    let starts = 0
    let finalizedAt = 0
    const h = harness(
      {
        turns: [
          [
            { call: { id: "c1", tool: "read_file", input: { filePath: "a.txt", offset: null, limit: 2000 } } },
            { backgroundPermission: { id: "c1" } },
            // Lands inside the drain window: the finalizer below is slower than this.
            { afterMs: 80 },
            { failPrompt: "the runtime ended the prompt" },
          ],
        ],
        // The child keeps the ask outstanding until the job kill ends it.
        onCancel: "hang",
      },
      {
        assert: () =>
          Effect.sync(() => {
            starts += 1
          }).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(
              Effect.promise(async () => {
                await new Promise((resolve) => setTimeout(resolve, 250))
                finalizedAt = Date.now()
              }),
            ),
          ),
      },
    )
    const abort = new AbortController()
    const turn = h.drive({ prompt: userPrompt("read"), signal: abort.signal })
    await waitFor(() => (starts > 0 ? true : undefined))
    abort.abort()
    const settledAt = await turn.then(
      () => Date.now(),
      () => Date.now(),
    )
    // The finalizer ran, and the turn could not settle before it did.
    expect(finalizedAt).toBeGreaterThan(0)
    expect(settledAt).toBeGreaterThanOrEqual(finalizedAt)
    // One ask, asserted once: a second path never re-opened admission.
    expect(starts).toBe(1)
    expect(running()).toBe(0)
    await h.dispose()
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

  test("a utility turn with its own failure keeps it and attaches the teardown", async () => {
    // The request already failed for its own reason: that error is what the host
    // acts on, and the unproven teardown rides along as its cause instead of
    // replacing it or being dropped.
    const unprovable = unprovableJob()
    const h = harness(
      { turns: [[{ failPrompt: "the runtime ended the request" }]] },
      { contain: () => unprovable.job },
    )
    const { error } = await h.settle({ prompt: userPrompt("a title"), kind: "title" })
    expect(error).toBeInstanceOf(Error)
    expect(String((error as Error).message)).toContain("ended the request")
    const cause = (error as { cause?: unknown }).cause
    expect(cause).toBeInstanceOf(TurnRefused)
    expect(String((cause as Error).message)).toContain("could not be confirmed gone")
    expect(h.events.some((event) => event.event === "teardown.unconfirmed")).toBe(true)
    unprovable.confirm()
    await h.dispose()
    expect(running()).toBe(0)
  })

  test("a utility turn cannot return a result without a proven teardown", async () => {
    const unprovable = unprovableJob()
    const h = harness({ turns: [[{ text: "Title" }]] }, { contain: () => unprovable.job })
    const { parts, error } = await h.settle({ prompt: userPrompt("a title"), kind: "title" })
    expect(error).toBeInstanceOf(TurnRefused)
    expect(String((error as Error).message)).toContain("for this title request could not be confirmed gone")
    // No successful finish and no result left the turn.
    expect(parts.filter((part) => part.type === "finish")).toEqual([])
    unprovable.confirm()
    await h.dispose()
    expect(running()).toBe(0)
  })

  test("a teardown that cannot prove the tree is gone fails the turn and keeps the marker", async () => {
    const unprovable = unprovableJob()
    const h = harness({ turns: [[{ text: "ok" }]] }, { contain: () => unprovable.job })
    const { parts, error } = await h.settle({ prompt: userPrompt("hello") })
    expect(error).toBeInstanceOf(TurnRefused)
    expect(String((error as Error).message)).toContain("could not be confirmed gone")
    // The terminal success is withheld until the tree is confirmed gone: an
    // unconfirmed teardown emits the error, never a successful finish (R6).
    expect(parts.filter((part) => part.type === "finish")).toEqual([])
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

describe("the cleanup record", () => {
  test("with no earlier failure, the cleanup failure is the failure", () => {
    const cleanup = new Error("close failed")
    expect(withCleanup(undefined, cleanup)).toBe(cleanup)
  })

  test("an earlier failure keeps its type and message, with the cleanup as its cause", () => {
    const original = new TurnRefused("the request failed")
    expect(withCleanup(original, new Error("close failed"))).toBe(original)
    const cause = (original as { cause?: unknown }).cause
    expect(cause).toBeInstanceOf(Error)
    expect((cause as Error).message).toBe("close failed")
  })

  test("an error that cannot carry a cause becomes an aggregate that holds both", () => {
    // A frozen error refuses the cause, and the cleanup must still be recorded.
    const frozen = Object.freeze(new Error("frozen"))
    const cleanup = new Error("close failed")
    const error = withCleanup(frozen, cleanup) as AggregateError
    expect(error).toBeInstanceOf(AggregateError)
    expect(error.errors).toEqual([frozen, cleanup])
  })
})
