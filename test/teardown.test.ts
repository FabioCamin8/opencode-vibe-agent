// Fencing and teardown (SPEC §3.5, §9.1).
//
// A fence has one job: no child may start after `session.deleted` or dispose, and
// every outstanding assertion fiber of the fenced turn is *joined* — its finalizer
// is what removes a pending approval from the host's UI. The other half of this
// file is the cleanup record: failing and cleaning up are two facts, and the
// caller gets both.

import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { withCleanup } from "../src/runtime/cleanup.ts"
import { running } from "../src/runtime/process.ts"
import { harness, userPrompt, waitFor } from "./lib/harness.ts"

describe("the fence", () => {
  test("a queued turn never spawns after session.deleted", async () => {
    const h = harness(
      // The first turn stays inside a native command, which is where a cancel
      // finds it; the fixture then never answers the cancelled prompt.
      { turns: [[{ text: "started" }, { afterMs: 60_000 }], [{ text: "second" }]], onCancel: "hang" },
      // The fixture never answers a cancelled prompt, so the fence gives up fast
      // and retires the tree instead of waiting out the real budget.
      { cancelSettleMs: 100 },
    )
    const first = h.drive({ prompt: userPrompt("first") })
    await waitFor(() => (h.entries("recv").some((entry) => entry.method === "session/prompt") ? true : undefined))
    // Queued behind the first turn: it must observe the deletion, not the queue.
    const second = h.drive({ prompt: userPrompt("second") })
    await h.sessions.stop("session-1", "session deleted")
    await first
    await expect(second).rejects.toThrow(/session was deleted/)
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

  test("two overlapping assertions are both joined, and each deregisters itself", async () => {
    // The first assertion completes; the second is still pending. A registry that
    // is cleared by the first completion would lose the second, and the fence would
    // then interrupt nothing.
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
            Effect.andThen(target.startsWith("a.txt") ? Effect.void : Effect.never),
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
    await h.sessions.stop("session-1", "session deleted")
    await turn
    expect(finalizers).toBe(2)
    expect(running()).toBe(0)
    await h.dispose()
  })

  test("an abort joins the assertion fiber it interrupts", async () => {
    let starts = 0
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
        assert: () =>
          Effect.sync(() => {
            starts += 1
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
    await waitFor(() => (starts > 0 ? true : undefined))
    abort.abort()
    await turn
    // Joined: the turn could not settle before the interrupted fiber's finalizer ran.
    expect(finalizers).toBe(1)
    expect(starts).toBe(1)
    // Whether the child is kept or retired is the membership decision, covered
    // deterministically in cancel.test.ts; here only the join is measured.
    await h.dispose()
    expect(running()).toBe(0)
  })
})

describe("the cleanup record", () => {
  test("with no earlier failure, the cleanup failure is the failure", () => {
    const cleanup = new Error("close failed")
    expect(withCleanup(undefined, cleanup)).toBe(cleanup)
  })

  test("an earlier failure keeps its type and message, with the cleanup as its cause", () => {
    const original = new Error("the request failed")
    expect(withCleanup(original, new Error("close failed"))).toBe(original)
    const cause = (original as { cause?: unknown }).cause
    expect(cause).toBeInstanceOf(Error)
    expect((cause as Error).message).toBe("close failed")
  })

  test("an error that cannot carry a cause becomes an aggregate that holds both", () => {
    const frozen = Object.freeze(new Error("frozen"))
    const cleanup = new Error("close failed")
    const error = withCleanup(frozen, cleanup) as AggregateError
    expect(error).toBeInstanceOf(AggregateError)
    expect(error.errors).toEqual([frozen, cleanup])
  })
})
