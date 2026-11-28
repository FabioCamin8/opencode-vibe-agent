// Crash-safe admission (SPEC §9.7, M4).
//
// The marker is written before the prompt bytes that can cause an effect and
// cleared only by a confirmed clean completion. It stores the number of
// structured blocks and the hash of exactly those blocks — never the user's text.
// A later request either extends the marked history with a new user turn, or is
// refused with the one instruction the user needs; the marker is never dropped on
// a refusal, because dropping it is what would let a replay run again.

import { describe, expect, test } from "bun:test"
import { STORAGE_ADMISSION } from "../src/config.ts"
import { createHash } from "node:crypto"
import { admission, TurnRefused } from "../src/acp/turn.ts"
import { transcript } from "../src/model/prompt.ts"
import { MemoryStorage, harness, systemPrompt, text, userPrompt, waitFor } from "./lib/harness.ts"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"

const KEY = STORAGE_ADMISSION + "session-1"

/** The hash a turn writes: the structured block prefix, never raw user text. */
const hashOf = (blocks: ReadonlyArray<string>) => createHash("sha256").update(JSON.stringify(blocks)).digest("hex")

/** The marker a turn would have written for this prompt. */
function marker(prompt: LanguageModelV3Prompt, turnID = "turn-1") {
  const rendered = transcript(prompt)
  return { turnID, count: rendered.blocks.length, hash: hashOf(rendered.blocks) }
}

const first: LanguageModelV3Prompt = systemPrompt("be useful", "hello")
const continued: LanguageModelV3Prompt = [
  ...first,
  { role: "assistant", content: [{ type: "text", text: "partial answer" }] },
  { role: "user", content: [{ type: "text", text: "carry on" }] },
]
/** A genuine new user turn whose text is the one already in flight. */
const sameAgain: LanguageModelV3Prompt = [
  ...first,
  { role: "assistant", content: [{ type: "text", text: "ok" }] },
  { role: "user", content: [{ type: "text", text: "hello" }] },
]

describe("the rule", () => {
  test("no marker is not an admission problem", () => {
    expect(admission(undefined, transcript(first))).toBe("refuse")
  })

  test("the same request is refused", () => {
    expect(admission(marker(first), transcript(first))).toBe("refuse")
  })

  test("a new user message after the marked history is admitted", () => {
    expect(admission(marker(first), transcript(continued))).toBe("admit")
  })

  test("a genuinely appended message with the same text is admitted", () => {
    // The last user text equals the previous one, but the transcript grew by an
    // assistant turn and a new user turn: this is a continuation, not a retry.
    expect(admission(marker(first), transcript(sameAgain))).toBe("admit")
  })

  test("a rewritten history is refused", () => {
    const rewritten = transcript(systemPrompt("different", "hello"))
    expect(admission(marker(first), rewritten)).toBe("refuse")
  })

  test("a marker with the wrong shape is refused, never an admission", () => {
    expect(admission({ turnID: "t" }, transcript(first))).toBe("refuse")
    expect(admission("turn-1", transcript(first))).toBe("refuse")
    expect(admission({ turnID: 1, count: 1, hash: "x" }, transcript(first))).toBe("refuse")
    expect(admission({ turnID: "t", count: 1.5, hash: "x" }, transcript(first))).toBe("refuse")
  })

  test("the marker carries no user text", () => {
    const stored = marker(first, "turn-2")
    expect(Object.keys(stored).sort()).toEqual(["count", "hash", "turnID"])
    expect(JSON.stringify(stored)).not.toContain("hello")
    expect(JSON.stringify(stored)).not.toContain("be useful")
  })

  test("an appended assistant message without a new user turn is refused", () => {
    const grown: LanguageModelV3Prompt = [
      ...first,
      { role: "assistant", content: [{ type: "text", text: "noise" }] },
    ]
    expect(admission(marker(first), transcript(grown))).toBe("refuse")
  })

  test("a shorter history is never an extension", () => {
    expect(admission(marker(continued), transcript(first))).toBe("refuse")
  })

  test("a different user message in a rewritten history is refused", () => {
    expect(admission(marker(first), transcript(userPrompt("a different question")))).toBe("refuse")
  })
})

describe("in a turn", () => {
  test("an identical retry after a crash is refused twice, and the marker stays", async () => {
    const storage = new MemoryStorage()
    storage.values.set(KEY, marker(first))
    const h = harness({ turns: [[{ text: "never reached" }]] }, { storage })
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(h.drive({ prompt: first })).rejects.toThrow(/the previous turn was interrupted/)
      expect(storage.values.has(KEY)).toBe(true)
    }
    // Nothing was spawned: the refusal is before the launcher.
    expect(h.log()).toEqual([])
    await h.dispose()
  })

  test("a rewritten history is refused and keeps its marker", async () => {
    const storage = new MemoryStorage()
    storage.values.set(KEY, marker(first))
    const h = harness({ turns: [[{ text: "never reached" }]] }, { storage })
    await expect(h.drive({ prompt: userPrompt("compacted away") })).rejects.toThrow(TurnRefused)
    expect(storage.values.has(KEY)).toBe(true)
    expect(h.log()).toEqual([])
    await h.dispose()
  })

  test("a continuation is admitted, runs, and clears the marker", async () => {
    const storage = new MemoryStorage()
    storage.values.set(KEY, marker(first))
    const h = harness({ turns: [[{ text: "finished" }]] }, { storage })
    const parts = await h.drive({ prompt: continued })
    expect(text(parts)).toBe("finished")
    expect(storage.values.has(KEY)).toBe(false)
    await h.dispose()
  })

  test("a same-text continuation is admitted end to end", async () => {
    const storage = new MemoryStorage()
    storage.values.set(KEY, marker(first))
    const h = harness({ turns: [[{ text: "again" }]] }, { storage })
    expect(text(await h.drive({ prompt: sameAgain }))).toBe("again")
    expect(storage.values.has(KEY)).toBe(false)
    await h.dispose()
  })

  test("an interrupted turn leaves the marker in public storage", async () => {
    const h = harness({ turns: [[{ afterMs: 60_000 }]], onCancel: "hang" })
    const abort = new AbortController()
    const running = h.drive({ prompt: first, signal: abort.signal })
    await waitFor(() => (h.storage.values.has(KEY) ? true : undefined))
    abort.abort()
    await running
    const stored = h.storage.values.get(KEY) as Record<string, unknown>
    expect(stored).toEqual(marker(first, String(stored.turnID)))
    expect(typeof stored.turnID).toBe("string")
    await h.dispose()
  })

  test("a clean turn leaves no marker", async () => {
    const h = harness({ turns: [[{ text: "done" }]] })
    await h.drive({ prompt: first })
    expect(h.storage.values.size).toBe(0)
    await h.dispose()
  })

  test("a truncated turn keeps the marker", async () => {
    // `max_tokens` is not a completion: the answer was cut off mid-work.
    const h = harness({ turns: [[{ text: "partial" }, { stop: "max_tokens" }]] })
    const parts = await h.drive({ prompt: first })
    expect(parts.filter((part) => part.type === "finish")[0]?.finishReason).toEqual({
      unified: "length",
      raw: "max_tokens",
    })
    expect(h.storage.values.has(KEY)).toBe(true)
    await h.dispose()
  })

  test("a refused turn keeps the marker", async () => {
    const h = harness({ turns: [[{ text: "no" }, { stop: "refusal" }]] })
    const parts = await h.drive({ prompt: first })
    expect(parts.filter((part) => part.type === "finish")[0]?.finishReason).toEqual({
      unified: "other",
      raw: "refusal",
    })
    expect(h.storage.values.has(KEY)).toBe(true)
    await h.dispose()
  })

  test("an unfinished call keeps the marker even on end_turn", async () => {
    // Vibe says end_turn, but a call it announced never reached a terminal state,
    // so its effect is unaccounted for.
    const h = harness({
      turns: [
        [
          { call: { id: "c2", tool: "write_file", input: { filePath: "c.txt", content: "c\n" } } },
          { text: "no result" },
        ],
      ],
    })
    const parts = await h.drive({ prompt: first })
    expect(parts.filter((part) => part.type === "finish")[0]?.finishReason.unified).toBe("stop")
    expect(h.storage.values.has(KEY)).toBe(true)
    await h.dispose()
  })

  test("a refusal names the one action that continues the session", async () => {
    const storage = new MemoryStorage()
    storage.values.set(KEY, marker(first))
    const h = harness({}, { storage })
    const error = await h
      .drive({ prompt: first })
      .then(() => undefined)
      .catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(TurnRefused)
    expect(String((error as Error).message)).toContain("Send a new message to continue")
    await h.dispose()
  })
})
