// Crash-safe admission (SPEC §9.7).
//
// The marker is written before the prompt bytes that can cause an effect, and
// cleared only by a clean finish. A later request either extends the marked
// transcript with a new user message, or is refused with the one instruction the
// user needs. A rewritten history drops the marker after a single refusal, so a
// compaction the worker cannot see never locks a session out.

import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { STORAGE_ADMISSION } from "../src/config.ts"
import { admission, TurnRefused } from "../src/acp/turn.ts"
import { transcript } from "../src/model/prompt.ts"
import { MemoryStorage, harness, systemPrompt, text, userPrompt, waitFor } from "./lib/harness.ts"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"

const KEY = STORAGE_ADMISSION + "session-1"
const sha = (value: string) => createHash("sha256").update(value).digest("hex")

/** The marker a turn would have written for this prompt. */
function marker(prompt: LanguageModelV3Prompt, turnID = "turn-1") {
  const rendered = transcript(prompt)
  return { turnID, length: rendered.base.length, hash: sha(rendered.base), request: rendered.request }
}

const first: LanguageModelV3Prompt = systemPrompt("be useful", "hello")
const continued: LanguageModelV3Prompt = [
  ...first,
  { role: "assistant", content: [{ type: "text", text: "partial answer" }] },
  { role: "user", content: [{ type: "text", text: "carry on" }] },
]

describe("the rule", () => {
  test("no marker is not an admission problem", () => {
    expect(admission(undefined, transcript(first))).toBe("stale")
  })

  test("the same request is refused and keeps the marker", () => {
    expect(admission(marker(first), transcript(first))).toBe("refuse")
  })

  test("a new user message after the marked history is admitted", () => {
    expect(admission(marker(first), transcript(continued))).toBe("admit")
  })

  test("a rewritten history with the same request is refused", () => {
    // The marker's history is not a prefix, but the request is the one already in
    // flight, so this is a retry of a request that may have acted: refused, and
    // the marker stays.
    const rewritten = transcript([...systemPrompt("different", "hello")])
    expect(admission(marker(first), rewritten)).toBe("refuse")
  })

  test("a marker with the wrong shape is stale, never an admission", () => {
    expect(admission({ turnID: "t" }, transcript(first))).toBe("stale")
    expect(admission("turn-1", transcript(first))).toBe("stale")
    expect(admission({ turnID: 1, length: 1, hash: "x", request: "y" }, transcript(first))).toBe("stale")
  })

  test("an appended assistant message without a new request is refused", () => {
    const grown: LanguageModelV3Prompt = [
      ...first,
      { role: "assistant", content: [{ type: "text", text: "noise" }] },
    ]
    // The history extends, but the last user message is the one already in
    // flight: this is a retry of the same request, not a continuation.
    expect(admission(marker(first), transcript(grown))).toBe("refuse")
  })

  test("a shorter history is never an extension", () => {
    expect(admission(marker(continued), transcript(first))).toBe("stale")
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

  test("a continuation is admitted, runs, and clears the marker", async () => {
    const storage = new MemoryStorage()
    storage.values.set(KEY, marker(first))
    const h = harness({ turns: [[{ text: "finished" }]] }, { storage })
    const parts = await h.drive({ prompt: continued })
    expect(text(parts)).toBe("finished")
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
    const expected = marker(first)
    expect(stored?.length).toBe(expected.length)
    expect(stored?.hash).toBe(expected.hash)
    expect(stored?.request).toBe(expected.request)
    expect(typeof stored?.turnID).toBe("string")
    await h.dispose()
  })

  test("a clean turn leaves no marker", async () => {
    const h = harness({ turns: [[{ text: "done" }]] })
    await h.drive({ prompt: first })
    expect(h.storage.values.size).toBe(0)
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

  test("a user message alone is not a continuation of another message", () => {
    // Same transcript length, different last request: the history was rewritten,
    // so the marker cannot admit it.
    expect(admission(marker(first), transcript(userPrompt("a different question")))).toBe("stale")
  })
})
