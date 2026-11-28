// A lost host request, a user stop and a durable intent (SPEC §7.6–§7.8).
//
// The fake Vibe abandons an in-flight MCP request the way a real one does after
// its 60 s timeout: it closes the HTTP request without reading a result.

import { describe, expect, test } from "bun:test"
import { drive, finish, harness, text, tool, toolCalls, userPrompt, withToolResult } from "./lib/harness.ts"
import { key } from "../src/sync/record.ts"
import type { Entry } from "../src/sync/record.ts"

function answer(parts: readonly import("@ai-sdk/provider").LanguageModelV3StreamPart[], prompt: ReturnType<typeof userPrompt>, value: string) {
  let next = prompt
  for (const call of toolCalls(parts)) {
    next = withToolResult(next, { toolCallId: call.toolCallId, toolName: call.toolName, text: value })
  }
  return next
}

describe("loss and recovery", () => {
  test(
    "a lost emitted request quarantines the generation and reconciles everything in a fresh session",
    async () => {
      const h = harness({
        processes: [
          {
            turns: [
              [
                { call: { remote: "a", args: { value: "1" }, as: "a" } },
                { call: { remote: "b", args: { value: "2" }, as: "b", loseAfterMs: 400 } },
              ],
            ],
          },
          { turns: [[{ text: "reconciled" }]] },
        ],
      })
      try {
        const tools = [tool("a"), tool("b")]
        const first = await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools })
        expect(toolCalls(first)).toHaveLength(1)
        const prompt1 = answer(first, userPrompt("go"), "A done")

        const second = await drive(h, { sessionID: "s1", prompt: prompt1, tools })
        const emitted = toolCalls(second)
        expect(emitted.length).toBeGreaterThanOrEqual(1)

        // Vibe abandons the request while no doStream is active.
        await h.waitFor(() => (h.entries("cancel").length > 0 ? true : undefined), 10_000)
        expect(h.sessions.inspect("s1")?.status).not.toBe("live")

        const third = await drive(h, {
          sessionID: "s1",
          prompt: answer(second, prompt1, "B done"),
          tools,
        })
        expect(text(third)).toBe("reconciled")
        // A fresh Vibe session, built from OpenCode history plus the outcomes.
        expect(h.entries("session-new")).toHaveLength(2)
        const fresh = h.prompts().at(-1) ?? ""
        expect(fresh).toContain("<vibe-reconciliation>")
        // The abandoned call is named with the outcome OpenCode committed.
        expect(fresh).toContain("the host reports completion: B done")
        // The sibling that already reached the old program is history, not a
        // second reconciliation entry, and its outcome is still visible.
        expect(fresh).toContain('"value":"A done"')
        const lost = h.entries("lost")
        expect(lost.length).toBeGreaterThanOrEqual(1)
        // Nothing was executed a second time.
        expect(h.entries("call")).toHaveLength(2)
        expect(fresh).not.toContain("outcome unknown")
      } finally {
        await h.dispose()
      }
    },
    45_000,
  )

  test(
    "a user stop beats a Vibe loss: no reconciliation, nothing re-executed",
    async () => {
      const h = harness({
        processes: [
          { turns: [[{ call: { remote: "read", args: { value: "1" }, as: "a", loseAfterMs: 5_000 } }]] },
          { turns: [[{ text: "fresh turn" }]] },
        ],
      })
      try {
        const tools = [tool("read")]
        const first = await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools })
        expect(toolCalls(first)).toHaveLength(1)

        await h.sessions.stop("s1", "user stop")

        const next = await drive(h, { sessionID: "s1", prompt: userPrompt("second"), tools })
        expect(text(next)).toBe("fresh turn")
        expect(finish(next)!.finishReason.unified).toBe("stop")
        const prompt = h.prompts().at(-1) ?? ""
        expect(prompt).not.toContain("<vibe-reconciliation>")
        expect(prompt).toContain("second")
        // The stopped call was never reissued.
        expect(h.entries("call")).toHaveLength(1)
      } finally {
        await h.dispose()
      }
    },
    45_000,
  )

  test(
    "a crash after intent leaves the outcome unknown and is never reissued",
    async () => {
      const h = harness({
        processes: [
          {
            turns: [
              [
                {
                  parallel: [
                    { call: { remote: "read", args: { value: "1" }, as: "a" } },
                    { afterMs: 300, exit: 0 },
                  ],
                },
              ],
            ],
          },
          { turns: [[{ text: "after crash" }]] },
        ],
      })
      try {
        const tools = [tool("read")]
        const first = await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools })
        expect(toolCalls(first)).toHaveLength(1)
        await h.waitFor(() => (h.events.some((event) => event.event === "bridge.request.lost") ? true : undefined), 10_000)

        const second = await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools })
        expect(text(second)).toBe("after crash")
        const prompt = h.prompts().at(-1) ?? ""
        // No committed result existed, so the outcome is unknown, not a retry.
        expect(prompt).toContain("the host has no recorded outcome")
        expect(prompt).toContain("not repeated automatically")
        expect(h.entries("call")).toHaveLength(1)
      } finally {
        await h.dispose()
      }
    },
    45_000,
  )

  test(
    "the dispatch intent is durable before the tool call leaves for OpenCode",
    async () => {
      const h = harness({
        turns: [[{ call: { remote: "read", args: { value: "1" }, as: "a" } }]],
      })
      try {
        await drive(h, {
          sessionID: "s1",
          prompt: userPrompt("go"),
          tools: [tool("read")],
        })
        const record = (await h.storage.get(key("s1"))) as Entry
        const invocations = Object.values(record.invocations)
        expect(invocations).toHaveLength(1)
        // `frozen` is the crash-after-intent state and `emitted` is the same
        // record after the tool-call part left for OpenCode: a restarted plugin
        // reads either back as `unknown`, never as work to reissue (SPEC §7.2).
        // The journal keeps no arguments or outputs (Paladin M4).
        expect(invocations[0]!.state).toBe("emitted")
        expect(Object.keys(invocations[0]!).sort()).toEqual(["generation", "id", "intentAt", "state", "toolName"])
        expect(invocations[0]!.toolName).toBe("read")
        expect(record.clean).toBe(false)
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )
})
