// The persistent session: what a later turn delivers, what a restart reopens,
// what a lineage change restarts, what a crash leaves behind, and what one turn
// reports (SPEC §3.1, §3.2, §3.4, §3.6; A6, A7, A9, A12).
//
// Every case is deterministic: the fake agent answers from a script, and each
// assertion is about what actually crossed the ACP wire.

import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { STORAGE_SESSION } from "../src/config.ts"
import { NOTICE, transcript } from "../src/model/prompt.ts"
import { running } from "../src/runtime/process.ts"
import {
  MemoryStorage,
  alive,
  conversation,
  driveTurn,
  fakeJob,
  finish,
  harness,
  parts,
  settleTurn,
  systemPrompt,
  text,
  toolCalls,
  toolResults,
  userPrompt,
  waitFor,
} from "./lib/harness.ts"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"

const WINDOWS = process.platform === "win32"

/** The session id the fake hands out first. */
const FIRST = "sess-1"

/** The `seen` value the registry would store after delivering one prompt. */
function seenOf(prompt: LanguageModelV3Prompt, count: number) {
  const users = transcript(prompt).users
  return { count, hash: createHash("sha256").update(JSON.stringify(users.slice(0, count))).digest("hex") }
}

/** A fixture's written pid, or `undefined` while it has not written one yet. */
function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8").trim() || undefined
  } catch {
    return undefined
  }
}

function seeded(storage: MemoryStorage, prompt: LanguageModelV3Prompt, count = 1, id = FIRST): void {
  storage.values.set(STORAGE_SESSION + "session-1", { vibeSessionId: id, seen: seenOf(prompt, count) })
}

describe("A6 persistence", () => {
  test("a later turn delivers only the input it adds to the same Vibe session", async () => {
    const h = harness({ turns: [[{ text: "first" }], [{ text: "second" }]] })
    await driveTurn(h.sessions, { prompt: userPrompt("read the tests") })
    await driveTurn(h.sessions, { prompt: conversation("read the tests", "now run them") })

    const sent = h.prompts()
    expect(sent).toHaveLength(2)
    expect(sent[0]).toContain("read the tests")
    expect(sent[1]).toContain("now run them")
    // The first message is not re-sent: the agent keeps its own history.
    expect(sent[1]).not.toContain("read the tests")
    // One session, one child, and the mapping is stored.
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
    expect(h.entries("start")).toHaveLength(1)
    expect(h.storage.values.get(STORAGE_SESSION + "session-1")).toEqual({
      vibeSessionId: FIRST,
      seen: { count: 2, hash: expect.any(String) },
    })
    await h.dispose()
  })

  test("the first prompt carries the system instructions and every input", async () => {
    const h = harness({ turns: [[{ text: "ok" }]] })
    await driveTurn(h.sessions, { prompt: systemPrompt("You are the research subagent.", "find the spec") })
    const sent = h.prompts()[0]!
    expect(sent).toContain("<opencode-system>")
    expect(sent).toContain("You are the research subagent.")
    expect(sent).toContain("find the spec")
    await h.dispose()
  })

  test("after a plugin restart session/load resumes with no replay and correct usage", async () => {
    const storage = new MemoryStorage()
    seeded(storage, userPrompt("one"))
    const h = harness(
      {
        // The replay and the cumulative counters arrive during the load.
        load: {
          replay: [
            { text: "replayed answer" },
            { call: { id: "r1", tool: "read_file", input: { filePath: "a" } } },
          ],
        },
        usages: [{ inputTokens: 950, outputTokens: 120 }],
        turns: [[{ text: "recovered" }]],
      },
      { storage },
    )
    const result = await h.settle({ prompt: conversation("one", "two") })
    expect(result.error).toBeUndefined()
    expect(h.entries("recv").find((entry) => entry.method === "session/load")?.sessionId).toBe(FIRST)
    // No replay duplication.
    expect(text(result.parts)).toBe("recovered")
    expect(toolCalls(result.parts)).toHaveLength(0)
    expect(h.prompts()[0]).toContain("two")
    expect(h.prompts()[0]).not.toContain("replayed answer")
    // Per-turn usage is the difference from the baseline the load carried.
    expect(finish(result.parts)!.usage.inputTokens.total).toBe(50)
    expect(finish(result.parts)!.usage.outputTokens.total).toBe(20)
    await h.dispose()
  })

  test("counters that arrive after the session/load reply are still the baseline", async () => {
    const storage = new MemoryStorage()
    seeded(storage, userPrompt("one"))
    const h = harness(
      { load: { usageAfterReply: true }, usages: [{ inputTokens: 950, outputTokens: 120 }], turns: [[{ text: "ok" }]] },
      { storage },
    )
    const result = await h.settle({ prompt: conversation("one", "two") })
    expect(result.error).toBeUndefined()
    expect(finish(result.parts)!.usage.inputTokens.total).toBe(50)
    expect(finish(result.parts)!.usage.outputTokens.total).toBe(20)
    await h.dispose()
  })

  test("a busy lease is reported as a clear error", async () => {
    const storage = new MemoryStorage()
    seeded(storage, userPrompt("one"))
    const h = harness({ load: { error: "HarnessSessionBusyError: session is leased" }, turns: [] }, { storage })
    const result = await h.settle({ prompt: userPrompt("one") })
    expect(String((result.error as Error).message)).toContain("owned by another live process")
    expect(h.prompts()).toHaveLength(0)
    await h.dispose()
  })

  test("a missing saved session is reported instead of silently replaced", async () => {
    const storage = new MemoryStorage()
    seeded(storage, userPrompt("one"), 1, "gone")
    const h = harness({ load: { error: "session not found" }, turns: [] }, { storage })
    const result = await h.settle({ prompt: userPrompt("one") })
    expect(String((result.error as Error).message)).toContain("could not be reopened")
    expect(h.prompts()).toHaveLength(0)
    await h.dispose()
  })

  test("prompts of one session are serialised", async () => {
    const h = harness({ turns: [[{ text: "a", afterMs: 120 }], [{ text: "b" }]] })
    const [one, two] = await Promise.all([
      driveTurn(h.sessions, { prompt: userPrompt("one") }),
      driveTurn(h.sessions, { prompt: conversation("one", "two") }),
    ])
    expect(text(one)).toBe("a")
    expect(text(two)).toBe("b")
    // The second prompt started only after the first settled.
    const prompts = h.entries("recv").filter((entry) => entry.method === "session/prompt")
    expect(prompts).toHaveLength(2)
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
    await h.dispose()
  })

  test("a request that adds no user message is refused instead of prompting an empty turn", async () => {
    const h = harness({ turns: [[{ text: "a" }, { text: "b" }]] })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    // The same visible history again: nothing new to deliver, and an empty prompt
    // is not a retry.
    const again = await h.settle({ prompt: userPrompt("one") })
    expect(String((again.error as Error).message)).toContain("adds no user message")
    expect(h.prompts()).toHaveLength(1)
    await h.dispose()
  })

  test("a mapping that cannot be stored fails the turn and leaves nothing to resume", async () => {
    // The in-flight marker is written before the prompt; the write that records the
    // delivered count is the one that fails here.
    const storage = new MemoryStorage()
    storage.failWritesAfter = 1
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] }, { storage })
    const first = await h.settle({ prompt: userPrompt("one") })
    expect(String((first.error as Error).message)).toContain("was not stored")
    // The stored mapping was invalidated, so a restart cannot resume a session
    // whose delivery count it never learned.
    expect(storage.values.has(STORAGE_SESSION + "session-1")).toBe(false)
    // The session itself is intact: the next turn reuses it in this process.
    storage.failWritesAfter = undefined
    const second = await driveTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(text(second)).toBe("b")
    expect(h.storage.values.get(STORAGE_SESSION + "session-1")).toMatchObject({ seen: { count: 2 } })
    await h.dispose()
  })

  test("a write and its invalidation both failing refuses the session here too", async () => {
    const storage = new MemoryStorage()
    storage.failWritesAfter = 1
    storage.failRemoves = true
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] }, { storage })
    const first = await h.settle({ prompt: userPrompt("one") })
    const message = String((first.error as Error).message)
    expect(message).toContain("could not be stored")
    expect(message).toContain("automatic resume is unsafe")
    expect(message).toContain("fresh OpenCode session")
    // The row still carries the marker, so the outcome is unknown exactly as it
    // would be after a restart. With storage working again this host must reach the
    // same answer: no seeded copy, no replay of messages Vibe may already have run.
    storage.failWritesAfter = undefined
    storage.failRemoves = false
    const second = await h.settle({ prompt: conversation("one", "two") })
    expect(String((second.error as Error).message)).toContain("cannot be resumed")
    expect(text(second.parts)).toBe("")
    expect(h.prompts()).toHaveLength(1)
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
    expect(h.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(0)
    await h.dispose()
  })
})

describe("an unsafe mapping", () => {
  test("a stale saved row is never reloaded after its write and invalidation both failed", async () => {
    const storage = new MemoryStorage()
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]] }, { storage })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    expect(storage.values.get(STORAGE_SESSION + "session-1")).toMatchObject({ seen: { count: 1 } })
    // Turn two is delivered, but its count cannot be stored and the old row stays.
    // Turn one used both of its writes (the marker and the delivered count), so
    // turn two writes its marker and then fails to record the delivered count.
    storage.failWritesAfter = 3
    storage.failRemoves = true
    const second = await h.settle({ prompt: conversation("one", "two") })
    expect(String((second.error as Error).message)).toContain("automatic resume is unsafe")
    expect(storage.values.get(STORAGE_SESSION + "session-1")).toMatchObject({ seen: { count: 1 } })
    storage.failWritesAfter = undefined
    storage.failRemoves = false
    // Turn three must not load the stale row (seen 1) either — and must not open a
    // fresh session seeded with "two" instead, which would run the same messages
    // again. The session is refused until the user starts a new one.
    const third = await h.settle({ prompt: conversation("one", "two", "three") })
    expect(String((third.error as Error).message)).toContain("cannot be resumed")
    expect(text(third.parts)).toBe("")
    expect(h.prompts()).toHaveLength(2)
    expect(h.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(0)
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
    expect(storage.values.get(STORAGE_SESSION + "session-1")).toMatchObject({
      seen: { count: 1 },
      inflight: { count: 2 },
    })
    await h.dispose()
  })
})

describe("crash-safe admission", () => {
  // The persisted count advances only after the turn settles, so a host that dies
  // while a prompt is in Vibe leaves the row one message behind. What must not
  // happen next is a resend: whether Vibe ran those messages is unknown.
  test("a host that dies after Vibe accepted the request never resends it", async () => {
    const storage = new MemoryStorage()
    const h = harness(
      { turns: [[{ text: "a" }], [{ text: "b" }, { afterMs: 60_000 }]], onCancel: "hang" },
      { storage, cancelSettleMs: 100 },
    )
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    // Turn two reaches Vibe, and the host dies before its `finally` can record it.
    const second = h.settle({ prompt: conversation("one", "two") })
    await waitFor(() => (h.prompts().length === 2 ? true : undefined))
    expect(h.prompts()[1]).toContain("two")
    const row = storage.values.get(STORAGE_SESSION + "session-1") as {
      seen: { count: number }
      inflight?: { count: number }
    }
    // The persisted delivery count still describes A, and the marker names B.
    expect(row.seen.count).toBe(1)
    expect(row.inflight?.count).toBe(2)

    // A fresh host on the same storage: the marker refuses the resume instead of
    // sending C on top of a session that may already hold B.
    const revived = harness({ turns: [[{ text: "wrong" }]] }, { storage })
    const resumed = await revived.settle({ prompt: conversation("one", "two", "three") })
    expect(String((resumed.error as Error).message)).toContain("cannot be resumed")
    expect(revived.prompts()).toEqual([])
    await revived.dispose()

    await h.dispose()
    await second
  })

  // The marker is written through an await, so a cancel can land between the write
  // starting and finishing. Nothing is sent in that window, and the marker must not
  // be left claiming a request was admitted.
  test("a cancel during the in-flight marker write sends nothing", async () => {
    const storage = new MemoryStorage()
    const h = harness({ turns: [[{ text: "a" }], [{ text: "c" }]] }, { storage, cancelSettleMs: 100 })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    const row = () => storage.values.get(STORAGE_SESSION + "session-1") as Record<string, unknown>
    expect(row()).toMatchObject({ seen: { count: 1 } })

    let pending = false
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    storage.holdSet = async () => {
      pending = true
      await held
    }

    const abort = new AbortController()
    const second = h.settle({ prompt: conversation("one", "two"), signal: abort.signal })
    await waitFor(() => (pending ? true : undefined))
    abort.abort()
    await waitFor(() => (h.events.some((entry) => entry.event === "turn.fenced") ? true : undefined))
    release()

    const cancelled = await second
    // The turn ends as a clean stop, not `other`, which the host reads as a failure.
    expect(finish(cancelled.parts)?.finishReason.unified).toBe("stop")
    // Nothing was sent, and the row is back to the delivered count it had: no
    // marker, so this session is still resumable.
    expect(h.prompts()).toHaveLength(1)
    storage.holdSet = undefined
    expect(row()).toMatchObject({ seen: { count: 1 } })
    expect(row().inflight).toBeUndefined()

    // Normal recovery: "two" was never delivered, so the next turn carries it.
    const third = await driveTurn(h.sessions, { prompt: conversation("one", "two", "three") })
    expect(text(third)).toBe("c")
    expect(h.prompts()).toHaveLength(2)
    expect(h.prompts()[1]).toContain("two")
    await h.dispose()
  })

  // The marker cannot be cleared when the write that closes the turn and its
  // invalidation both fail. The row therefore still carries it, and the guarantee
  // has to hold in a *new* host: an in-memory flag would not survive the restart.
  test("a marker that could not be cleared makes the next host refuse, not replay", async () => {
    const storage = new MemoryStorage()
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] }, { storage })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    // Turn one wrote twice (marker, delivered count); turn two writes its marker
    // and then fails to record the delivery, and the removal fails too.
    storage.failWritesAfter = 3
    storage.failRemoves = true
    const second = await h.settle({ prompt: conversation("one", "two") })
    expect(String((second.error as Error).message)).toContain("automatic resume is unsafe")
    const row = storage.values.get(STORAGE_SESSION + "session-1") as {
      seen: { count: number }
      inflight?: { count: number }
    }
    expect(row.seen.count).toBe(1)
    expect(row.inflight?.count).toBe(2)
    await h.dispose()

    const revived = harness({ turns: [[{ text: "wrong" }]] }, { storage })
    const third = await revived.settle({ prompt: conversation("one", "two", "three") })
    expect(String((third.error as Error).message)).toContain("cannot be resumed")
    expect(revived.prompts()).toEqual([])
    await revived.dispose()
  })
})

describe("A10 child exit", () => {
  test("a crash mid-turn is retired with its descendants, and the next turn loads", async () => {
    // The fixture's own grandchild: a process the plugin can only reach through
    // the crashed child's containment.
    const root = mkdtempSync(join(tmpdir(), "vibe-crash-"))
    const pidFile = join(root, "descendant.pid")
    const h = harness({
      turns: [
        [{ text: "starting" }, { spawnDescendant: pidFile, afterMs: 400 }, { exit: 1 }],
        [{ text: "recovered" }],
      ],
    })
    const first = h.settle({ prompt: userPrompt("one") })
    const pid = Number(await waitFor(() => readText(pidFile)))
    // A live descendant while the turn runs: nothing but the tree kill can end it.
    expect(await waitFor(() => (alive(pid) ? true : undefined))).toBe(true)
    expect((await first).error).toBeDefined()
    expect(await waitFor(() => (!alive(pid) ? true : undefined))).toBe(true)
    // The retirement ends the tree and releases it: no owned child is left.
    expect(await waitFor(() => (running() === 0 ? true : undefined))).toBe(true)
    expect(h.events.some((entry) => entry.event === "child.exited")).toBe(true)

    // The failure is not retried; the next turn respawns and reopens the session.
    const second = await settleTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(second.error).toBeUndefined()
    expect(text(second.parts)).toBe("recovered")
    expect(h.entries("start")).toHaveLength(2)
    expect(h.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(1)
    expect(h.prompts()).toHaveLength(2)
    expect(h.prompts()[1]).toContain("two")
    await h.dispose()
  })
})

describe("A7 lineage", () => {
  test("an edited history starts a seeded session with a visible notice", async () => {
    const h = harness({ turns: [[{ text: "first" }], [{ text: "second" }]] })
    await driveTurn(h.sessions, { prompt: conversation("original") })
    // The host rewrote the history: same length, different content.
    const result = await h.settle({ prompt: conversation("edited") })

    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(2)
    // The old Vibe session's child was retired before the seeded one opened.
    expect(h.entries("start")).toHaveLength(2)
    // The stream begins with the notice, then the answer.
    expect(parts(result.parts, "text-delta")[0]!.delta).toBe(NOTICE)
    expect(text(result.parts)).toContain("second")
    // The new Vibe session is seeded with the whole visible history, once.
    const second = h.prompts()[1]!
    expect(occurrences(second, "<user>")).toBe(1)
    expect(second).toContain("edited")
    expect(second).not.toContain("original")
    expect(h.events.some((entry) => entry.event === "session.restarted")).toBe(true)
    await h.dispose()
  })

  test("a shorter history also restarts, and the stored mapping follows the new session", async () => {
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] })
    await driveTurn(h.sessions, { prompt: conversation("one", "two") })
    const before = h.storage.values.get(STORAGE_SESSION + "session-1") as { vibeSessionId: string }
    const result = await h.settle({ prompt: conversation("one") })
    expect(result.error).toBeUndefined()
    const stored = h.storage.values.get(STORAGE_SESSION + "session-1") as {
      vibeSessionId: string
      seen: { count: number }
    }
    expect(stored.vibeSessionId).not.toBe(before.vibeSessionId)
    expect(stored.seen.count).toBe(1)
    await h.dispose()
  })

  test("an appended message that reads the same is still an appended turn", async () => {
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] })
    await driveTurn(h.sessions, { prompt: conversation("same") })
    await driveTurn(h.sessions, { prompt: conversation("same", "same") })
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
    expect(h.prompts()[1]).toContain("same")
    await h.dispose()
  })
})

describe("A9 streaming and usage", () => {
  test("text, reasoning and one call are streamed once each", async () => {
    const h = harness({
      turns: [
        [
          { thought: "thinking" },
          { text: "answer" },
          { call: { id: "c1", tool: "read_file", input: { filePath: "a.txt" } } },
          { update: { id: "c1", status: "completed", text: "contents" } },
          // A duplicate terminal update must not settle the call twice.
          { update: { id: "c1", status: "completed", text: "contents" } },
        ],
      ],
    })
    const result = await driveTurn(h.sessions, { prompt: userPrompt("go") })
    expect(text(result)).toBe("answer")
    expect(toolCalls(result)).toHaveLength(1)
    expect(toolResults(result)).toHaveLength(1)
    expect(parts(result, "reasoning-delta").map((part) => part.delta).join("")).toBe("thinking")
    await h.dispose()
  })

  test("a call whose first sight is already terminal keeps its result", async () => {
    const h = harness({
      turns: [
        [
          // Vibe announces a finished call as one update: `_effect_start` carries the
          // terminal status, its display content and its raw output
          // (`vibe/acp/session_updates.py:335-347`).
          {
            call: {
              id: "c1",
              tool: "read_file",
              input: { filePath: "a.txt" },
              status: "completed",
              text: "the contents",
            },
          },
          // A shell's terminal content is empty; its transcript is only in rawOutput.
          {
            call: {
              id: "c2",
              tool: "bash",
              input: { command: "ls" },
              status: "completed",
              rawOutput: { stdout: "", stderr: "", output: "a.txt\nb.txt", truncated: false },
            },
          },
          { call: { id: "c3", tool: "bash", input: { command: "false" }, status: "failed" } },
        ],
      ],
    })
    const result = await driveTurn(h.sessions, { prompt: userPrompt("go") })
    expect(toolCalls(result).map((part) => part.toolCallId)).toEqual(["c1", "c2", "c3"])
    const results = toolResults(result)
    expect(results).toHaveLength(3)
    expect(results[0]).toMatchObject({ toolCallId: "c1", result: "the contents", isError: false })
    expect(results[1]).toMatchObject({ toolCallId: "c2", result: "a.txt\nb.txt", isError: false })
    expect(results[2]).toMatchObject({ toolCallId: "c3", isError: true })
    await h.dispose()
  })

  test("per-turn usage is the difference from the baseline", async () => {
    const h = harness({
      usages: [
        { inputTokens: 100, outputTokens: 10 },
        { inputTokens: 160, outputTokens: 40 },
      ],
      turns: [[{ text: "a" }], [{ text: "b" }]],
    })
    const first = await driveTurn(h.sessions, { prompt: userPrompt("one") })
    const second = await driveTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(finish(first)!.usage.inputTokens.total).toBe(100)
    expect(finish(second)!.usage.inputTokens.total).toBe(60)
    expect(finish(second)!.usage.outputTokens.total).toBe(30)
    expect(finish(second)!.usage.inputTokens.cacheRead).toBeUndefined()
    await h.dispose()
  })

  test("an absent usage stays absent instead of becoming zero", async () => {
    const h = harness({ usage: null, turns: [[{ text: "a" }]] })
    const result = await driveTurn(h.sessions, { prompt: userPrompt("one") })
    expect(finish(result)!.usage.inputTokens.total).toBeUndefined()
    expect(finish(result)!.usage.outputTokens.total).toBeUndefined()
    await h.dispose()
  })

  test("a failed turn's counters advance the baseline, so the next turn is not charged", async () => {
    const h = harness({
      usages: [{ inputTokens: 100, outputTokens: 10 }, null, { inputTokens: 200, outputTokens: 50 }],
      turns: [
        [{ text: "a" }],
        // The summary arrives, then the prompt fails: the turn consumed it.
        [{ usage: { promptTokens: 160, completionTokens: 40 } }, { failPrompt: "the model answered an error" }],
        [{ text: "c" }],
      ],
    })
    const first = await driveTurn(h.sessions, { prompt: userPrompt("one") })
    expect(finish(first)!.usage.inputTokens.total).toBe(100)
    const second = await h.settle({ prompt: conversation("one", "two") })
    expect(second.error).toBeDefined()
    // The counters the failed turn did report still reach the host: nothing is
    // invented, and nothing observed is dropped because the turn ended early.
    expect(finish(second.parts)!.usage.inputTokens.total).toBe(60)
    expect(finish(second.parts)!.usage.outputTokens.total).toBe(30)
    const third = await driveTurn(h.sessions, { prompt: conversation("one", "two", "three") })
    expect(finish(third)!.usage.inputTokens.total).toBe(40)
    expect(finish(third)!.usage.outputTokens.total).toBe(10)
    await h.dispose()
  })

  test.skipIf(!WINDOWS)("a cancelled turn that settled with counters advances the baseline too", async () => {
    // A job that reports exactly one member is `vibe-acp` alone, so a settled
    // cancel keeps the child and the next turn reuses the same Vibe session.
    const members = fakeJob(1)
    const h = harness(
      {
        onCancel: "answer",
        usages: [{ inputTokens: 160, outputTokens: 40 }, { inputTokens: 200, outputTokens: 50 }],
        turns: [[{ text: "starting" }, { afterMs: 5_000 }], [{ text: "b" }]],
      },
      { contain: () => members.instance, cancelSettleMs: 500 },
    )
    const abort = new AbortController()
    const first = settleTurn(h.sessions, { prompt: userPrompt("one"), signal: abort.signal })
    await waitFor(() => (h.entries("recv").some((entry) => entry.method === "session/prompt") ? true : undefined))
    abort.abort()
    const cancelled = await first
    expect(finish(cancelled.parts)?.finishReason.raw).toBe("cancelled")
    // A cancelled turn ends the way a clean stop does, not as `other`, which the
    // host reads as an unknown finish reason and reports as a provider failure.
    expect(finish(cancelled.parts)?.finishReason.unified).toBe("stop")
    // The child was kept, so this is a later turn on the same Vibe session.
    const second = await driveTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(finish(second)!.usage.inputTokens.total).toBe(40)
    expect(finish(second)!.usage.outputTokens.total).toBe(10)
    await h.dispose()
  })

  test("a counter that went backwards is a reset, not a negative delta", async () => {
    const h = harness({
      usages: [
        { inputTokens: 500, outputTokens: 10 },
        { inputTokens: 40, outputTokens: 5 },
      ],
      turns: [[{ text: "a" }], [{ text: "b" }]],
    })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    const second = await driveTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(finish(second)!.usage.inputTokens.total).toBe(40)
    await h.dispose()
  })

  test("a cached count is reported as observed", async () => {
    const h = harness({
      usages: [{ inputTokens: 100, cachedReadTokens: 60, outputTokens: 10 }],
      turns: [[{ text: "a" }]],
    })
    const result = await driveTurn(h.sessions, { prompt: userPrompt("one") })
    expect(finish(result)!.usage.inputTokens.total).toBe(100)
    expect(finish(result)!.usage.inputTokens.cacheRead).toBe(60)
    expect(finish(result)!.usage.inputTokens.noCache).toBe(40)
    await h.dispose()
  })

  // The live row that looked contradictory: `input 69519 / cache.read 499712`.
  // A cache read is part of the prompt Vibe reported, and OpenCode stores the
  // non-cached part as `tokens.input`, so the two numbers are disjoint halves of
  // one 569231-token prompt, not a counter above its own total.
  test("the observed one-turn counter shape is one prompt split in two", async () => {
    const h = harness({
      usages: [{ inputTokens: 569_231, cachedReadTokens: 499_712, outputTokens: 2_638 }],
      turns: [[{ text: "a" }]],
    })
    const result = await driveTurn(h.sessions, { prompt: userPrompt("one") })
    const usage = finish(result)!.usage.inputTokens
    expect(usage.total).toBe(569_231)
    expect(usage.cacheRead).toBe(499_712)
    expect(usage.noCache).toBe(69_519)
    expect(usage.noCache! + usage.cacheRead!).toBe(usage.total!)
    await h.dispose()
  })

  // `cachedReadTokens` is absent when it is zero (Vibe maps it with `or None`).
  // An omission must not move the baseline for that counter, or the next turn
  // would report every cache read of the session as its own.
  test("a counter a later snapshot leaves out keeps its baseline", async () => {
    const h = harness({
      usages: [
        { inputTokens: 100, cachedReadTokens: 60, outputTokens: 10 },
        { inputTokens: 200, outputTokens: 20 },
        { inputTokens: 300, cachedReadTokens: 90, outputTokens: 30 },
      ],
      turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]],
    })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    await driveTurn(h.sessions, { prompt: conversation("one", "two") })
    const third = await driveTurn(h.sessions, { prompt: conversation("one", "two", "three") })
    expect(finish(third)!.usage.inputTokens.total).toBe(100)
    expect(finish(third)!.usage.inputTokens.cacheRead).toBe(30)
    expect(finish(third)!.usage.inputTokens.noCache).toBe(70)
    await h.dispose()
  })

  test("a cached count above the input leaves the split unknown, not zero", async () => {
    const h = harness({
      usages: [{ inputTokens: 10, cachedReadTokens: 60, outputTokens: 1 }],
      turns: [[{ text: "a" }]],
    })
    const result = await driveTurn(h.sessions, { prompt: userPrompt("one") })
    expect(finish(result)!.usage.inputTokens.total).toBe(10)
    expect(finish(result)!.usage.inputTokens.cacheRead).toBe(60)
    expect(finish(result)!.usage.inputTokens.noCache).toBeUndefined()
    await h.dispose()
  })
})

describe("A12 utility routing", () => {
  const cases = [
    ["title", "agents.title.model"],
    ["compaction", "agents.compaction.model"],
    ["generate", "the model of the caller"],
  ] as const
  for (const [kind, setting] of cases) {
    test(`a ${kind} request fails with the setting to change`, async () => {
      const h = harness({ turns: [] })
      const result = await h.settle({ prompt: userPrompt("summarise this"), kind })
      const message = String((result.error as Error).message)
      expect(message).toContain(kind)
      expect(message).toContain(setting)
      // Nothing was sent to Vibe: no child was started and no prompt arrived.
      expect(h.entries("start")).toHaveLength(0)
      expect(h.prompts()).toHaveLength(0)
      await h.dispose()
    })
  }
})

describe("session control", () => {
  test("the child runs in the session directory OpenCode reports", async () => {
    const h = harness({ turns: [[{ text: "a" }]] })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    expect(h.entries("recv").find((entry) => entry.method === "session/new")?.cwd).toBe(h.cwd)
    await h.dispose()
  })

  test("the child receives the user's environment minus MISTRAL_API_KEY", async () => {
    const h = harness({ turns: [[{ text: "a" }]] })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    const env = h.childEnv()
    expect(env.MISTRAL_API_KEY).toBeNull()
    expect(env.PATH).toBe("set")
    await h.dispose()
  })

  test("a directory that is not local and existing is refused before the spawn", async () => {
    const h = harness({ turns: [] }, { directory: async () => "relative/nowhere" })
    const result = await h.settle({ prompt: userPrompt("one") })
    expect(String((result.error as Error).message)).toContain("not an existing local directory")
    expect(h.entries("start")).toHaveLength(0)
    await h.dispose()
  })

  test("model, thinking and mode are applied while idle and only when they differ", async () => {
    const h = harness({
      models: [{ id: "test-model", name: "Test", thinking: ["low", "high"] }],
      turns: [[{ text: "a" }], [{ text: "b" }]],
    })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    // Vibe's own default mode is `accept-edits`, so the first turn must set `ask`.
    expect(writes(h, "mode")).toEqual(["ask"])

    await driveTurn(h.sessions, { prompt: conversation("one", "two"), mode: "auto-approve", thinking: "high" })
    expect(writes(h, "thinking")).toEqual(["high"])
    expect(writes(h, "mode")).toEqual(["ask", "auto-approve"])
    // No model write: the effective model already matches.
    expect(writes(h, "model")).toEqual([])
    await h.dispose()
  })

  test("a mode Vibe rejects fails the request instead of being ignored", async () => {
    const h = harness({ turns: [[{ text: "a" }]], rejectMode: true })
    const result = await h.settle({ prompt: userPrompt("one") })
    expect(String((result.error as Error).message)).toContain("rejected the mode option")
    expect(h.prompts()).toHaveLength(0)
    await h.dispose()
  })

  test("an effective value that disagrees with the request is refused", async () => {
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]], stickyMode: true })
    const result = await h.settle({ prompt: userPrompt("one") })
    expect(String((result.error as Error).message)).toContain("reports the effective mode option")
    expect(h.prompts()).toHaveLength(0)
    // The session's settings are now unknown, so the child was retired: the next
    // turn cannot reuse a session whose mode nobody confirmed.
    expect(h.entries("start")).toHaveLength(1)
    await h.settle({ prompt: conversation("one", "two") })
    expect(h.entries("start")).toHaveLength(2)
    await h.dispose()
  })

  test("an answer that omits the effective value is a failure too", async () => {
    const h = harness({ turns: [[{ text: "a" }]], omitConfigOptions: true })
    const result = await h.settle({ prompt: userPrompt("one") })
    expect(String((result.error as Error).message)).toContain("reports the effective mode option as unknown")
    expect(h.prompts()).toHaveLength(0)
    await h.dispose()
  })

  test("a mode reply that reports another model refuses the request", async () => {
    // The mode write lands last, and a profile carries its own model: the reply
    // confirms the mode while the model the user chose is no longer in force.
    // `ask` differs from Vibe's own default mode, so the write does happen.
    const h = harness({
      models: [
        { id: "test-model", name: "Test", thinking: ["low"] },
        { id: "other", name: "Other", thinking: ["low"] },
      ],
      modeSelectsModel: "other",
      turns: [[{ text: "a" }]],
    })
    const result = await h.settle({ prompt: userPrompt("one"), mode: "ask" })
    expect(String((result.error as Error).message)).toContain("final settings report the effective model option")
    expect(String((result.error as Error).message)).toContain('"other"')
    // Nothing was dispatched on a setting the user did not choose.
    expect(h.prompts()).toHaveLength(0)
    // The session's settings are unknown, so the child was retired.
    expect(h.entries("start")).toHaveLength(1)
    await h.dispose()
  })

  test("an unsolicited profile switch is re-applied on the next turn, and the gate re-read", async () => {
    const h = harness({
      models: [
        { id: "test-model", name: "Test", thinking: ["low"] },
        { id: "other", name: "Other", thinking: ["low"] },
      ],
      turns: [
        // Vibe moves itself off this provider's selection while the turn runs.
        [{ text: "a" }, { profile: { model: "other", mode: "auto-approve" } }],
        [{ text: "b" }],
      ],
    })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    expect(h.entries("recv").filter((entry) => entry.method === "_account/read")).toHaveLength(1)

    await driveTurn(h.sessions, { prompt: conversation("one", "two") })
    // The snapshot, not the old cache, decided what had to be written again: the
    // first turn also wrote `ask`, so the pair is the re-application.
    expect(writes(h, "model")).toEqual(["test-model"])
    expect(writes(h, "mode")).toEqual(["ask", "ask"])
    // The effective model may have changed under the attestation, so it is re-read.
    expect(h.entries("recv").filter((entry) => entry.method === "_account/read")).toHaveLength(2)
    expect(h.entries("recv").filter((entry) => entry.method === "_identity/read")).toHaveLength(2)
    await h.dispose()
  })

  test("the credential gate uses the `_`-prefixed extension wire names", async () => {
    const h = harness({ turns: [[{ text: "a" }]] })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    const methods = h.entries("recv").map((entry) => entry.method)
    expect(methods).toContain("_identity/read")
    expect(methods).toContain("_account/read")
    // A bare name is not an extension method on the wire, and the fake logs any
    // method it does not implement: nothing was sent that way.
    expect(h.entries("unsupported")).toHaveLength(0)
    await h.dispose()
  })

  test("an effective model change re-reads the credential gate", async () => {
    const h = harness({
      models: [
        { id: "test-model", name: "Test", thinking: ["low"] },
        { id: "other", name: "Other", thinking: ["low"] },
      ],
      turns: [[{ text: "a" }], [{ text: "b" }]],
    })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    await driveTurn(h.sessions, { prompt: conversation("one", "two"), model: "other" })
    expect(h.entries("recv").filter((entry) => entry.method === "_account/read")).toHaveLength(2)
    expect(h.entries("recv").filter((entry) => entry.method === "_identity/read")).toHaveLength(2)
    await h.dispose()
  })
})

/** The values written to one config option, in order. */
function writes(h: ReturnType<typeof harness>, configId: string): unknown[] {
  return h
    .entries("config")
    .filter((entry) => entry.configId === configId)
    .map((entry) => entry.value)
}

/** Counts non-overlapping occurrences of `needle` in `haystack`. */
function occurrences(haystack: string, needle: string): number {
  let total = 0
  let index = haystack.indexOf(needle)
  while (index >= 0) {
    total += 1
    index = haystack.indexOf(needle, index + needle.length)
  }
  return total
}
