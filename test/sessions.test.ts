// The persistent session: what a later turn delivers, what a restart reopens,
// what a lineage change restarts, and what one turn reports (SPEC §3.1, §3.2,
// §3.4, §3.6; A6, A7, A9, A12).
//
// Every case is deterministic: the fake agent answers from a script, and each
// assertion is about what actually crossed the ACP wire.

import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { STORAGE_SESSION } from "../src/config.ts"
import { NOTICE, transcript } from "../src/model/prompt.ts"
import {
  MemoryStorage,
  conversation,
  driveTurn,
  finish,
  harness,
  parts,
  settleTurn,
  systemPrompt,
  text,
  toolCalls,
  toolResults,
  userPrompt,
} from "./lib/harness.ts"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"

/** The session id the fake hands out first. */
const FIRST = "sess-1"

/** The `seen` value the registry would store after delivering one prompt. */
function seenOf(prompt: LanguageModelV3Prompt, count: number) {
  const users = transcript(prompt).users
  return { count, hash: createHash("sha256").update(JSON.stringify(users.slice(0, count))).digest("hex") }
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
      driveTurn(h.sessions, { prompt: userPrompt("one") }),
    ])
    expect(text(one)).toBe("a")
    expect(text(two)).toBe("b")
    // The second prompt started only after the first settled.
    const prompts = h.entries("recv").filter((entry) => entry.method === "session/prompt")
    expect(prompts).toHaveLength(2)
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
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
})

describe("A12 utility routing", () => {
  const cases = [
    ["title", "small_model"],
    ["compaction", "compaction.model"],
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
    const h = harness({ turns: [[{ text: "a" }]], stickyMode: true })
    const result = await h.settle({ prompt: userPrompt("one") })
    expect(String((result.error as Error).message)).toContain("reports the effective mode option")
    expect(h.prompts()).toHaveLength(0)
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
    expect(h.entries("recv").filter((entry) => entry.method === "account/read")).toHaveLength(2)
    expect(h.entries("recv").filter((entry) => entry.method === "identity/read")).toHaveLength(2)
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
