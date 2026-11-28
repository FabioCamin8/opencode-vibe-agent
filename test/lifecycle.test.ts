// Lifecycle: aborts, stops, the permission callback, the clean-boundary rule and
// process ownership (SPEC §5, §7.7, §7.8, §7.9, §11).

import { describe, expect, test } from "bun:test"
import { drive, finish, harness, parts, text, tool, toolCalls, userPrompt, withToolResult } from "./lib/harness.ts"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"

/** Answers every emitted tool call with the same text, as OpenCode would. */
function answer(
  calls: ReadonlyArray<{ toolCallId: string; toolName: string }>,
  prompt: LanguageModelV3Prompt,
  value: string,
) {
  let next = prompt
  for (const call of calls) {
    next = withToolResult(next, { toolCallId: call.toolCallId, toolName: call.toolName, text: value })
  }
  return next
}

describe("lifecycle", () => {
  test(
    "an abort during a live step cancels and finishes as a cancelled stop",
    async () => {
      const h = harness({
        turns: [[{ text: "begin" }, { afterMs: 400 }, { text: "never" }]],
      })
      try {
        const controller = new AbortController()
        const running = drive(h, {
          sessionID: "s1",
          prompt: userPrompt("go"),
          tools: [tool("read")],
          signal: controller.signal,
        })
        await h.waitFor(() => (h.entries("recv").some((entry) => entry.method === "session/prompt") ? true : undefined))
        controller.abort()
        const list = await running

        expect(finish(list)!.finishReason.unified).toBe("stop")
        expect(finish(list)!.finishReason.raw).toBe("cancelled")
        expect(h.entries("cancel")).toHaveLength(1)
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "a signal already aborted before the stream starts still ends with a terminal part",
    async () => {
      const h = harness({ turns: [[{ text: "never" }]] })
      try {
        const controller = new AbortController()
        controller.abort()
        const list = await drive(h, {
          sessionID: "s1",
          prompt: userPrompt("go"),
          tools: [tool("read")],
          signal: controller.signal,
        })
        // The stream closes with a finish, never with only `stream-start`.
        expect(finish(list)!.finishReason.raw).toBe("cancelled")
        expect(text(list)).toBe("")
        // Nothing reached Vibe at all.
        expect(h.entries("recv")).toHaveLength(0)
        expect(h.entries("session-new")).toHaveLength(0)
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "a stop while the program is parked cancels and retires the generation",
    async () => {
      const h = harness({
        turns: [[{ call: { remote: "read", args: { value: "1" }, as: "a" } }]],
      })
      try {
        const first = await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools: [tool("read")] })
        expect(toolCalls(first)).toHaveLength(1)

        await h.sessions.stop("s1", "user stop")

        expect(h.entries("cancel")).toHaveLength(1)
        expect(h.sessions.inspect("s1")?.status).not.toBe("live")
        expect(h.entries("stdin-eof")).toHaveLength(1)
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "a stop ordered before the next request rebuilds it instead of cancelling it",
    async () => {
      const h = harness({
        processes: [
          { turns: [[{ call: { remote: "read", args: { value: "1" }, as: "a" } }]] },
          { turns: [[{ text: "rebuilt after stop" }]] },
        ],
      })
      try {
        const tools = [tool("read")]
        const first = await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools })
        const calls = toolCalls(first)
        expect(calls).toHaveLength(1)

        // The stop fences the parked generation now and cleans up under the
        // lock; the next request is ordered behind it and must survive.
        const stopping = h.sessions.stop("s1", "user stop")
        const next = await drive(h, {
          sessionID: "s1",
          prompt: withToolResult(userPrompt("go"), {
            toolCallId: calls[0]!.toolCallId,
            toolName: "read",
            text: "A done",
          }),
          tools,
        })
        await stopping

        expect(text(next)).toBe("rebuilt after stop")
        expect(finish(next)!.finishReason.unified).toBe("stop")
        // A user stop suppresses reconciliation; the history still travels.
        const sent = h.prompts().at(-1) ?? ""
        expect(sent).not.toContain("<vibe-reconciliation>")
        expect(sent).toContain("A done")
        // A second, late event for the closed generation cannot resume the old
        // program: the next request is rebuilt from history again.
        await h.sessions.stop("s1", "late duplicate")
        expect(h.sessions.inspect("s1")?.status).not.toBe("live")
      } finally {
        await h.dispose()
      }
    },
    45_000,
  )

  test(
    "stop after an observed quarantine suppresses recovery and nothing is re-executed",
    async () => {
      const h = harness({
        processes: [
          {
            turns: [
              [
                { call: { remote: "read", args: { value: "1" }, as: "a" } },
                { call: { remote: "read", args: { value: "2" }, as: "b", loseAfterMs: 300 } },
              ],
            ],
          },
          { turns: [[{ text: "fresh after quarantine stop" }]] },
        ],
      })
      try {
        const tools = [tool("read")]
        const first = await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools })
        const calls = toolCalls(first)
        expect(calls).toHaveLength(1)

        // Delivering A lets the program reach B, which the fake abandons the way
        // Vibe does after its budget: a loss with no active doStream.
        const second = await drive(h, {
          sessionID: "s1",
          prompt: answer(calls, userPrompt("go"), "A done"),
          tools,
        })
        await h.waitFor(() => (h.entries("cancel").length > 0 ? true : undefined), 10_000)
        await h.waitFor(() => (h.sessions.inspect("s1")?.status === undefined ? true : undefined), 10_000)

        await h.sessions.stop("s1", "user stop after quarantine")

        const third = await drive(h, {
          sessionID: "s1",
          prompt: answer(toolCalls(second), answer(calls, userPrompt("go"), "A done"), "B done"),
          tools,
        })
        // The user stop governs: a fresh turn, never a reconciliation block.
        expect(text(third)).toBe("fresh after quarantine stop")
        expect(h.prompts().at(-1) ?? "").not.toContain("<vibe-reconciliation>")
        // A's own result was the normal delivery; the abandoned sibling never
        // received anything but an error.
        const b = h.entries("result").filter((entry) => entry.as === "b")
        for (const entry of b) expect(entry.isError).toBe(true)
      } finally {
        await h.dispose()
      }
    },
    45_000,
  )

  test(
    "a result racing a stop is never released into the stopped program",
    async () => {
      const h = harness({
        processes: [
          { turns: [[{ call: { remote: "read", args: { value: "1" }, as: "a" } }]] },
          { turns: [[{ text: "after the stop" }]] },
        ],
      })
      try {
        const tools = [tool("read")]
        const first = await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools })
        const calls = toolCalls(first)
        expect(calls).toHaveLength(1)

        const [result] = await Promise.all([
          drive(h, {
            sessionID: "s1",
            prompt: answer(calls, userPrompt("go"), "A done"),
            tools,
          }),
          h.sessions.stop("s1", "race"),
        ])

        // Whatever order the two acquire the lock in, the stopped program is
        // never resumed: a fresh generation answers the request.
        expect(text(result)).toBe("after the stop")
        expect(finish(result)!.finishReason.unified).toBe("stop")
        expect(h.entries("session-new")).toHaveLength(2)
        for (const entry of h.entries("result")) expect(entry.isError).toBe(true)
        expect(h.entries("call")).toHaveLength(1)
      } finally {
        await h.dispose()
      }
    },
    45_000,
  )

  test(
    "every permission request is rejected, and cancelled when no reject option exists",
    async () => {
      const h = harness({
        turns: [
          [
            { permission: { id: "p1", tool: "mcp_opencode.read", title: "read" } },
            { permission: { id: "p2", tool: "mcp_filesystem.write_file", title: "write" } },
            { permission: { id: "p3", tool: "bash", title: "shell" } },
            {
              permission: {
                id: "p4",
                tool: "mcp_opencode.read",
                options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
              },
            },
          ],
          [{ text: "after permissions" }],
        ],
      })
      try {
        await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools: [tool("read")] })
        const answers = h.entries("permission-answer").map((entry) => ({
          tool: entry.tool,
          option: (entry.answer as { outcome: { optionId?: string; outcome?: string } }).outcome.optionId,
          outcome: (entry.answer as { outcome: { outcome?: string } }).outcome.outcome,
        }))
        // Bridged tools are pre-approved by the generated config, so *any*
        // request means the effective policy differs and nothing is authorized.
        expect(answers).toEqual([
          { tool: "mcp_opencode.read", option: "reject_once", outcome: "selected" },
          { tool: "mcp_filesystem.write_file", option: "reject_once", outcome: "selected" },
          { tool: "bash", option: "reject_once", outcome: "selected" },
          { tool: "mcp_opencode.read", option: undefined, outcome: "cancelled" },
        ])
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "a restart at a clean boundary resumes with session/load",
    async () => {
      const h = harness({
        processes: [
          { turns: [[{ text: "first" }]] },
          { turns: [[{ text: "second" }]], onLoad: [] },
        ],
      })
      try {
        const tools = [tool("read")]
        const first = await drive(h, { sessionID: "s1", prompt: userPrompt("one"), tools })
        expect(text(first)).toBe("first")
        expect(finish(first)!.finishReason.unified).toBe("stop")

        // The plugin restarts; the record is clean, so Vibe can be resumed.
        await h.restart()

        const second = await drive(h, {
          sessionID: "s1",
          prompt: [
            { role: "user", content: [{ type: "text", text: "one" }] },
            { role: "assistant", content: [{ type: "text", text: "first" }] },
            { role: "user", content: [{ type: "text", text: "two" }] },
          ],
          tools,
        })
        expect(text(second)).toBe("second")
        expect(h.entries("session-load")).toHaveLength(1)
        expect(h.entries("session-new")).toHaveLength(1)
        // Only the new user input travels over ACP: Vibe already has the rest,
        // including the assistant turn it produced itself.
        expect(h.prompts().at(-1)).toContain("two")
        expect(h.prompts().at(-1)).not.toContain("one")
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "dispose stops every Vibe process",
    async () => {
      const h = harness({ turns: [[{ text: "hello" }]] })
      await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools: [tool("read")] })
      expect(h.entries("stdin-eof")).toHaveLength(0)
      await h.dispose()
      await h.waitFor(() => (h.entries("stdin-eof").length > 0 ? true : undefined))
      expect(parts([], "finish")).toHaveLength(0)
    },
    30_000,
  )

  test(
    "dispose while a prompt is stalled fences first instead of waiting for the lock",
    async () => {
      const h = harness({ turns: [[{ text: "begin" }, { afterMs: 3_000 }, { text: "never" }]] }, { drainTimeoutMs: 150 })
      const running = drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools: [tool("read")] })
      try {
        await h.waitFor(() => (h.entries("recv").some((entry) => entry.method === "session/prompt") ? true : undefined))
        const started = Date.now()
        await h.dispose()
        // The drain budget is a teardown bound, not a lock wait.
        expect(Date.now() - started).toBeLessThan(2_500)
        const list = await running
        // A deliberate teardown is a cancelled stop, never a successful one.
        expect(["cancelled", "generation_closed"]).toContain(String(finish(list)!.finishReason.raw))
        expect(h.entries("stdin-eof").length).toBeGreaterThan(0)
        expect(h.events.some((event) => event.event === "vibe.drain.timeout")).toBe(true)
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )
})
