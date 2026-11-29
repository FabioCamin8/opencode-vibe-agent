// Cancellation and cleanup (ARCHITECTURE §3.5; A10).
//
// The cancel path is the one place where the child may have to die: a prompt that
// does not settle, a job that still holds something other than `vibe-acp`, or a
// membership that cannot be read all end with the tree terminated. The next turn
// then respawns and `session/load`s, so the session survives its own cancellation.
//
// Nothing here signals a process this plugin did not start: every kill goes
// through the containment of the child that was spawned for the session.

import { describe, expect, test } from "bun:test"
import { STORAGE_SESSION } from "../src/config.ts"
import { running } from "../src/runtime/process.ts"
import {
  asking,
  conversation,
  driveTurn,
  fakeJob,
  finish,
  harness,
  settleTurn,
  text,
  userPrompt,
  waitFor,
} from "./lib/harness.ts"

const WINDOWS = process.platform === "win32"

describe("A10 cancellation", () => {
  test("a cancel during a native command settles and answers with a cancelled finish", async () => {
    const h = harness({ turns: [[{ text: "starting" }, { afterMs: 5_000 }, { text: "late" }]] }, { cancelSettleMs: 500 })
    const abort = new AbortController()
    const turn = settleTurn(h.sessions, { prompt: userPrompt("run it"), signal: abort.signal })
    await waitFor(() => (h.entries("recv").some((entry) => entry.method === "session/prompt") ? true : undefined))
    abort.abort()
    const result = await turn
    expect(text(result.parts)).not.toContain("late")
    expect(finish(result.parts)?.finishReason.raw).toBe("cancelled")
    // A cancelled turn is a normal stop for the host, not `other`.
    expect(finish(result.parts)?.finishReason.unified).toBe("stop")
    expect(h.entries("cancel")).toHaveLength(1)
    // The session id survives, so the next turn can reopen it.
    expect(h.storage.values.get(STORAGE_SESSION + "session-1")).toMatchObject({ vibeSessionId: "sess-1" })
    await h.dispose()
  })

  test("an abort while the session is still opening retires the child and settles", async () => {
    // The handshake is stalled, so the abort lands in setup: there is no prompt to
    // settle, and waiting would hold the session's queue open.
    const h = harness(
      // One turn list: the aborted setup never prompts, so the next turn's prompt
      // is the first one this fixture answers.
      { stallInitializeMs: 400, turns: [[{ text: "recovered" }]] },
      { cancelSettleMs: 100 },
    )
    const abort = new AbortController()
    const first = settleTurn(h.sessions, { prompt: userPrompt("one"), signal: abort.signal })
    await new Promise((resolve) => setTimeout(resolve, 80))
    abort.abort()
    const result = await first
    expect(result.error).toBeUndefined()
    expect(finish(result.parts)?.finishReason.raw).toBe("cancelled")
    expect(finish(result.parts)?.finishReason.unified).toBe("stop")
    expect(h.events.some((entry) => entry.event === "session.retired" && entry.data?.reason === "setup")).toBe(true)
    await waitFor(() => (running() === 0 ? true : undefined))
    // Nothing was delivered, so the next turn starts a session of its own.
    const second = await settleTurn(h.sessions, { prompt: userPrompt("one") })
    expect(second.error).toBeUndefined()
    expect(text(second.parts)).toBe("recovered")
    // A fresh session, not a load: the aborted setup delivered nothing to reopen.
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
    expect(h.prompts()).toHaveLength(1)
    await h.dispose()
  })

  test("an unsettled cancel terminates the tree, and the next turn respawns and loads", async () => {
    const h = harness(
      {
        onCancel: "hang",
        // The first turn is still running when the cancel arrives, and this
        // fixture never answers it: only the tree kill ends it.
        turns: [[{ text: "partial" }, { afterMs: 60_000 }], [{ text: "recovered" }]],
      },
      { cancelSettleMs: 200 },
    )
    const abort = new AbortController()
    const first = settleTurn(h.sessions, { prompt: userPrompt("one"), signal: abort.signal })
    await waitFor(() => (h.entries("recv").some((entry) => entry.method === "session/prompt") ? true : undefined))
    abort.abort()
    await first
    // The retirement left no member of the job behind.
    await waitFor(() => (running() === 0 ? true : undefined))
    expect(running()).toBe(0)
    expect(h.events.some((entry) => entry.event === "session.retired")).toBe(true)

    // The next turn spawns a fresh child and reopens the same Vibe session.
    const second = await settleTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(second.error).toBeUndefined()
    expect(text(second.parts)).toBe("recovered")
    expect(h.entries("start")).toHaveLength(2)
    expect(h.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(1)
    // Only the new input is delivered after the load.
    expect(h.prompts()[1]).toContain("two")
    expect(h.prompts()[1]).not.toContain("one")
    await h.dispose()
  })

  test.skipIf(!WINDOWS)("a settled cancel keeps the child when the job holds only vibe-acp", async () => {
    // A job that reports exactly one member is `vibe-acp` alone, which is the case
    // a settled cancel must keep. A real job can briefly count a helper process,
    // so the membership is the fixture here, exactly as the seam intends.
    const members = fakeJob(1)
    const h = harness({ turns: [[{ text: "starting" }, { afterMs: 5_000 }, { text: "late" }]] }, {
      contain: () => members.instance,
    })
    const abort = new AbortController()
    const turn = settleTurn(h.sessions, { prompt: userPrompt("run it"), signal: abort.signal })
    await waitFor(() => (h.entries("recv").some((entry) => entry.method === "session/prompt") ? true : undefined))
    abort.abort()
    await turn
    expect(h.events.some((entry) => entry.event === "session.retired")).toBe(false)
    expect(running()).toBe(1)
    await h.dispose()
  })

  test.skipIf(!WINDOWS)("membership that cannot be read retires the child", async () => {
    // `active()` answering `undefined` is a job whose membership is unknown, which
    // §3.5 treats as unreadable rather than as empty.
    const members = fakeJob(undefined)
    const h = harness({ turns: [[{ text: "starting" }, { afterMs: 5_000 }, { text: "late" }]] }, {
      contain: () => members.instance,
    })
    const abort = new AbortController()
    const turn = settleTurn(h.sessions, { prompt: userPrompt("run it"), signal: abort.signal })
    await waitFor(() => (h.entries("recv").some((entry) => entry.method === "session/prompt") ? true : undefined))
    abort.abort()
    await turn
    expect(h.events.some((entry) => entry.event === "session.retired")).toBe(true)
    expect(h.events.find((entry) => entry.event === "session.retired")?.data?.members).toBe("unreadable")
    await h.dispose()
  })

  test("an abort while awaiting approval settles without a prompt outcome", async () => {
    const seen: Parameters<typeof asking>[0] = []
    const h = harness(
      {
        turns: [
          [
            { call: { id: "c1", tool: "bash", input: { command: "rm -rf build" } } },
            { permission: { id: "c1" } },
            { text: "done" },
          ],
        ],
      },
      { assert: asking(seen), cancelSettleMs: 300 },
    )
    const abort = new AbortController()
    const turn = settleTurn(h.sessions, { prompt: userPrompt("clean up"), signal: abort.signal })
    await waitFor(() => (seen.length > 0 ? true : undefined))
    abort.abort()
    const result = await turn
    expect(result.error).toBeUndefined()
    expect(finish(result.parts)?.finishReason.raw).toBe("cancelled")
    expect(finish(result.parts)?.finishReason.unified).toBe("stop")
    expect(h.entries("permission-answer").at(-1)?.answer).toEqual({ outcome: { outcome: "cancelled" } })
    await h.dispose()
  })

  test("a failing prompt reports the failure and leaves the session reusable", async () => {
    const h = harness({ turns: [[{ failPrompt: "the model answered an error" }], [{ text: "again" }]] })
    const first = await h.settle({ prompt: userPrompt("one") })
    expect(String((first.error as Error).message)).toContain("the model answered an error")
    // A real failure is not a normal stop: only a fenced turn is, so nothing about
    // this one is hidden behind a clean finish.
    expect(finish(first.parts)?.finishReason.unified).toBe("other")
    // The child stays for the next turn, which reuses the same ACP session.
    const second = await driveTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(text(second)).toBe("again")
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
    await h.dispose()
  })

  test.skipIf(!WINDOWS)("an abort during a held retirement never spawns the replacement", async () => {
    // The old tree's job cannot report itself empty until the test says so, so the
    // lineage restart is still retiring it when the abort arrives — a state in
    // which the entry has no child, so a spawn here would start one for a turn
    // nobody is left to use. The fake's `start` log is the proof it does not.
    let members = 1
    const job = {
      active: () => members,
      terminate: () => {},
      close: () => {},
    }
    const h = harness(
      { turns: [[{ text: "first" }], [{ text: "second" }]] },
      { contain: () => job, cancelSettleMs: 100 },
    )
    await driveTurn(h.sessions, { prompt: conversation("original") })
    const abort = new AbortController()
    // An edited history is a lineage restart: the old child is retired first.
    const restarted = settleTurn(h.sessions, { prompt: conversation("edited"), signal: abort.signal })
    const queued = settleTurn(h.sessions, { prompt: userPrompt("queued"), signal: abort.signal })
    await waitFor(() => (h.events.some((entry) => entry.event === "session.restarted") ? true : undefined))
    abort.abort()
    await new Promise((resolve) => setTimeout(resolve, 50))
    // Released only after the abort: the retirement confirms into a fenced turn.
    members = 0
    const [restart, next] = await Promise.all([restarted, queued])
    expect(restart.error).toBeUndefined()
    expect(finish(restart.parts)?.finishReason.raw).toBe("cancelled")
    // The queued turn observes the same abort instead of waiting on the new child.
    expect(next.error).toBeUndefined()
    expect(finish(next.parts)?.finishReason.raw).toBe("aborted before start")
    // One child in the whole test: the replacement was never spawned.
    expect(h.entries("start")).toHaveLength(1)
    await h.dispose()
  })

  test.skipIf(!WINDOWS)("a replacement is refused while the old tree cannot be confirmed gone", async () => {
    // `active()` answering `undefined` is a job whose emptiness cannot be proven, so
    // the teardown ends unconfirmed and the entry has to keep that outcome.
    let members: number | undefined
    const job = {
      active: () => members,
      terminate: () => {},
      close: () => {},
    }
    const h = harness(
      { turns: [[{ text: "partial" }, { afterMs: 5_000 }], [{ text: "recovered" }]] },
      { contain: () => job, cancelSettleMs: 500 },
    )
    const abort = new AbortController()
    const first = settleTurn(h.sessions, { prompt: userPrompt("one"), signal: abort.signal })
    await waitFor(() => (h.entries("recv").some((entry) => entry.method === "session/prompt") ? true : undefined))
    abort.abort()
    await first
    expect(h.events.some((entry) => entry.event === "teardown.unconfirmed")).toBe(true)

    // No replacement starts beside a tree nobody proved gone, and the error says so.
    const refused = await settleTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(String((refused.error as Error).message)).toContain("could not be confirmed gone")
    expect(h.entries("start")).toHaveLength(1)

    // Once the membership can be read, the retry confirms the old teardown.
    members = 0
    const third = await settleTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(third.error).toBeUndefined()
    expect(text(third.parts)).toBe("recovered")
    expect(h.entries("start")).toHaveLength(2)
    expect(h.events.some((entry) => entry.event === "teardown.confirmed")).toBe(true)
    await h.dispose()
  })
})

describe("A10 cleanup", () => {
  test("dispose terminates the child and leaves the registry empty", async () => {
    const h = harness({ turns: [[{ text: "a" }]] })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    await h.dispose()
    expect(running()).toBe(0)
  })

  test("session.deleted leaves no member and refuses a later request", async () => {
    const h = harness({ turns: [[{ text: "a" }]] })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    await h.sessions.stop("session-1", "session deleted")
    expect(running()).toBe(0)
    const later = await h.settle({ prompt: conversation("one", "two") })
    expect(String((later.error as Error).message)).toContain("was deleted")
    await h.dispose()
  })

  test("stopping one session leaves another session's child alone", async () => {
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] })
    await driveTurn(h.sessions, { prompt: userPrompt("one"), sessionID: "session-1" })
    await driveTurn(h.sessions, { prompt: userPrompt("two"), sessionID: "session-2" })
    expect(running()).toBe(2)
    await h.sessions.stop("session-1", "session deleted")
    expect(running()).toBe(1)
    await h.dispose()
    expect(running()).toBe(0)
  })

  test("two sessions run concurrently and keep their own settings", async () => {
    const h = harness({
      models: [
        { id: "one", name: "One", thinking: ["low"] },
        { id: "two", name: "Two", thinking: ["high"] },
      ],
      turns: [[{ text: "first", afterMs: 120 }], [{ text: "second" }]],
    })
    const [a, b] = await Promise.all([
      driveTurn(h.sessions, { prompt: userPrompt("a"), sessionID: "session-a", model: "one", thinking: "low" }),
      driveTurn(h.sessions, { prompt: userPrompt("b"), sessionID: "session-b", model: "two", thinking: "high" }),
    ])
    // Which child serves which turn is the fake's own ordering; both answers
    // arrive, in full, from one child each.
    expect([text(a), text(b)].sort()).toEqual(["first", "second"])
    // Two children, one session each, each with its own model.
    expect(h.entries("start")).toHaveLength(2)
    const created = h.entries("recv").filter((entry) => entry.method === "session/new")
    expect(created).toHaveLength(2)
    // Each session read the account answer for the model it actually selected.
    const checked = h
      .entries("recv")
      .filter((entry) => entry.method === "_account/read")
      .map((entry) => entry.model)
      .sort()
    expect(checked).toEqual(["one", "two"])
    await h.dispose()
  })
})
