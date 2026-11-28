// doStream behaviour against the scripted fake Vibe (SPEC §7.5, §9).
import { describe, expect, test } from "bun:test"
import {
  drive,
  driveLoop,
  finish,
  harness,
  parts,
  text,
  tool,
  toolCalls,
  userPrompt,
  withToolResult,
} from "./lib/harness.ts"

describe("turns", () => {
  test(
    "one bridge call parks the step and resumes with its result",
    async () => {
      const h = harness({
        turns: [
          // One Vibe prompt: it parks at the bridge call and keeps streaming
          // once the host delivers the result through the bridge.
          [{ text: "before" }, { call: { remote: "read", args: { value: "a" }, as: "first" } }, { text: "after" }],
        ],
      })
      try {
        const first = await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools: [tool("read")] })
        expect(text(first)).toBe("before")
        const calls = toolCalls(first)
        expect(calls).toHaveLength(1)
        expect(calls[0]!.toolName).toBe("read")
        // The delivery id is namespaced by generation and is the OpenCode id.
        expect(calls[0]!.toolCallId).toMatch(/^vibe:[0-9a-f-]{36}:[0-9a-f-]{36}$/)
        expect(calls[0]!.input).toBe(JSON.stringify({ value: "a" }))
        expect(finish(first)!.finishReason).toEqual({ unified: "tool-calls", raw: "tool_calls" })

        const second = await drive(h, {
          sessionID: "s1",
          prompt: withToolResult(userPrompt("go"), {
            toolCallId: calls[0]!.toolCallId,
            toolName: "read",
            text: "the result",
          }),
          tools: [tool("read")],
        })
        expect(text(second)).toBe("after")
        expect(finish(second)!.finishReason.unified).toBe("stop")

        const results = h.entries("result")
        expect(results).toHaveLength(1)
        expect(results[0]!.isError).toBe(false)
        expect(JSON.stringify(results[0]!.result)).toContain("the result")
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "identical concurrent calls get distinct ids and run twice",
    async () => {
      const h = harness({
        turns: [
          [
            {
              parallel: [
                { call: { remote: "read", args: { value: "same" }, as: "a" } },
                { call: { remote: "read", args: { value: "same" }, as: "b" } },
              ],
            },
          ],
          [{}],
        ],
      })
      try {
        const run = await driveLoop(h, { sessionID: "s2", prompt: userPrompt("go"), tools: [tool("read")] })
        const calls = run.steps.flatMap((step) => toolCalls(step))
        expect(calls).toHaveLength(2)
        expect(new Set(calls.map((call) => call.toolCallId)).size).toBe(2)
        // The bridge executed both requests; nothing was deduped by name+args.
        expect(h.entries("call")).toHaveLength(2)
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "a parallel round of three executes every call exactly once",
    async () => {
      const h = harness({
        turns: [
          [
            {
              parallel: [
                { call: { remote: "a", args: { value: "1" }, as: "a" } },
                { call: { remote: "b", args: { value: "2" }, as: "b" } },
                { call: { remote: "c", args: { value: "3" }, as: "c" } },
              ],
            },
          ],
          [{}],
        ],
      })
      try {
        const run = await driveLoop(h, {
          sessionID: "s3",
          prompt: userPrompt("go"),
          tools: [tool("a"), tool("b"), tool("c")],
        })
        const calls = run.steps.flatMap((step) => toolCalls(step))
        // Every request is executed exactly once and carries its own id; the
        // cohort is what was received at the instant the step woke (SPEC §7.4),
        // so a round can legitimately span steps.
        expect(calls.map((call) => call.toolName).sort()).toEqual(["a", "b", "c"])
        expect(new Set(calls.map((call) => call.toolCallId)).size).toBe(3)
        expect(h.entries("call")).toHaveLength(3)
        for (const step of run.steps) expect(parts(step, "finish")).toHaveLength(1)
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "a call that arrives after the cohort waits for the next step",
    async () => {
      // The first call parks the step; the second arrives 150 ms later, while no
      // doStream is active, so it queues for the next one (SPEC §7.5).
      const h = harness({
        turns: [
          [
            {
              parallel: [
                { call: { remote: "a", args: { value: "1" }, as: "a" } },
                { afterMs: 150, call: { remote: "b", args: { value: "2" }, as: "b" } },
              ],
            },
          ],
          [{ text: "done" }],
        ],
      })
      try {
        const first = await drive(h, {
          sessionID: "s4",
          prompt: userPrompt("go"),
          tools: [tool("a"), tool("b")],
        })
        const calls = toolCalls(first)
        expect(calls).toHaveLength(1)
        expect(calls[0]!.toolName).toBe("a")

        await h.waitFor(() => (h.entries("call").length >= 2 ? true : undefined))

        const prompt = withToolResult(userPrompt("go"), {
          toolCallId: calls[0]!.toolCallId,
          toolName: "a",
          text: "first done",
        })
        const second = await drive(h, { sessionID: "s4", prompt, tools: [tool("a"), tool("b")] })
        // The queued call is emitted before the next result arrives.
        const queued = toolCalls(second)
        expect(queued).toHaveLength(1)
        expect(queued[0]!.toolName).toBe("b")
        expect(finish(second)!.finishReason.unified).toBe("tool-calls")
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "text, reasoning, usage and an unknown tool name map to stream parts",
    async () => {
      const h = harness({
        turns: [[{ thought: "hmm" }, { text: "hello" }, { usage: { used: 40, _meta: { promptTokens: 30, completionTokens: 5, totalTokens: 35 } } }]],
      })
      try {
        const partsList = await drive(h, { sessionID: "s5", prompt: userPrompt("hi") })
        expect(parts(partsList, "reasoning-delta").map((part) => part.delta).join("")).toBe("hmm")
        expect(text(partsList)).toBe("hello")
        const done = finish(partsList)!
        expect(done.finishReason).toEqual({ unified: "stop", raw: "end_turn" })
        // Usage is a per-step delta against the step's start snapshot.
        expect(done.usage.inputTokens.total).toBe(30)
        expect(done.usage.outputTokens.total).toBe(5)
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "a call to an unpublished remote name is refused and never executed",
    async () => {
      const h = harness({ turns: [[{ call: { remote: "nope", args: {}, as: "x" } }]] })
      try {
        await drive(h, { sessionID: "s6", prompt: userPrompt("go"), tools: [tool("read")] })
        await h.waitFor(() => (h.entries("result").length > 0 ? true : undefined))
        const result = h.entries("result")[0]!
        expect(result.isError).toBe(true)
        expect(JSON.stringify(result.result)).toContain("This tool is no longer available.")
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )
})
