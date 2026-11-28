// doStream behaviour against the scripted fake Vibe (SPEC §7.5, §9).
import { describe, expect, test } from "bun:test"
import {
  drive,
  driveLoop,
  finish,
  harness,
  parts,
  systemPrompt,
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
        // The reported output is not split into text and reasoning by us.
        expect(done.usage.outputTokens.text).toBeUndefined()
        expect(done.usage.outputTokens.reasoning).toBeUndefined()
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

  test(
    "the first primary request runs with the selected model and variant",
    async () => {
      const h = harness({
        models: [
          { id: "m1", name: "M1", thinking: ["low", "high"] },
          { id: "m2", name: "M2", thinking: ["low", "high"] },
        ],
        defaultModel: "m1",
        turns: [[{ text: "answered" }]],
      })
      try {
        const list = await drive(h, {
          sessionID: "s7",
          prompt: userPrompt("go"),
          tools: [tool("read")],
          modelID: "m2",
          thinking: "high",
        })
        expect(text(list)).toBe("answered")
        const written = h.entries("config").map((entry) => [entry.configId, entry.value])
        // Both controls are written before the prompt, from ACP's own options.
        expect(written).toEqual([
          ["model", "m2"],
          ["thinking", "high"],
        ])
        const order = h.log().map((entry) => `${entry.ev}:${String(entry.method ?? entry.configId ?? "")}`)
        const prompt = order.indexOf("recv:session/prompt")
        expect(prompt).toBeGreaterThan(order.indexOf("config:model"))
        expect(prompt).toBeGreaterThan(order.indexOf("config:thinking"))
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "removing the reasoning variant restores the level the runtime reported",
    async () => {
      const h = harness({
        models: [{ id: "m1", name: "M1", thinking: ["low", "high"] }],
        defaultModel: "m1",
        turns: [[{ text: "one" }], [{ text: "two" }]],
      })
      try {
        await drive(h, { sessionID: "s8", prompt: userPrompt("go"), modelID: "m1", thinking: "high" })
        // The same session, now with the variant removed by the host.
        const second = await drive(h, {
          sessionID: "s8",
          prompt: [
            { role: "user", content: [{ type: "text", text: "go" }] },
            { role: "assistant", content: [{ type: "text", text: "one" }] },
            { role: "user", content: [{ type: "text", text: "again" }] },
          ],
          modelID: "m1",
        })
        expect(text(second)).toBe("two")
        const written = h.entries("config").map((entry) => [entry.configId, entry.value])
        // `low` is the level ACP reported before the override; removing the
        // variant writes it back instead of leaving `high` in effect.
        expect(written).toEqual([
          ["thinking", "high"],
          ["thinking", "low"],
        ])
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "overlapping utility requests keep their own output and one process",
    async () => {
      const h = harness({ turns: [[{ text: "title text" }], [{ text: "summary text" }]] })
      try {
        const [title, summary] = await Promise.all([
          drive(h, { sessionID: "u1", kind: "title", prompt: userPrompt("name this") }),
          drive(h, { sessionID: "u2", kind: "generate", prompt: userPrompt("summarise this") }),
        ])
        // Per-request routing: no output is shared or lost.
        expect(new Set([text(title), text(summary)])).toEqual(new Set(["title text", "summary text"]))
        expect(finish(title)!.finishReason.unified).toBe("stop")
        expect(finish(summary)!.finishReason.unified).toBe("stop")
        // One shared utility process, one throwaway session per request.
        const servers = h.entries("session-new")
        expect(servers).toHaveLength(2)
        expect(new Set(servers.map((entry) => entry.process)).size).toBe(1)
        expect(h.entries("session-close")).toHaveLength(2)
        // A utility request never publishes tools.
        expect(h.entries("call")).toHaveLength(0)
      } finally {
        await h.dispose()
      }
    },
    45_000,
  )

  test(
    "each parked step reports only its own usage",
    async () => {
      const h = harness({
        turns: [
          [
            { usage: { used: 110, _meta: { promptTokens: 100, completionTokens: 10, totalTokens: 110 } } },
            { call: { remote: "read", args: { value: "a" }, as: "first" } },
            { usage: { used: 160, _meta: { promptTokens: 140, completionTokens: 20, totalTokens: 160 } } },
            { text: "done" },
          ],
        ],
      })
      try {
        const tools = [tool("read")]
        const first = await drive(h, { sessionID: "s8", prompt: userPrompt("go"), tools })
        const firstCalls = toolCalls(first)
        expect(firstCalls).toHaveLength(1)
        expect(finish(first)!.usage.inputTokens.total).toBe(100)
        expect(finish(first)!.usage.outputTokens.total).toBe(10)

        const second = await drive(h, {
          sessionID: "s8",
          prompt: withToolResult(userPrompt("go"), {
            toolCallId: firstCalls[0]!.toolCallId,
            toolName: "read",
            text: "ok",
          }),
          tools,
        })
        expect(text(second)).toBe("done")
        // The second step reports the difference, not the lifetime total.
        expect(finish(second)!.usage.inputTokens.total).toBe(40)
        expect(finish(second)!.usage.outputTokens.total).toBe(10)
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "a resident session continues with only the new user input",
    async () => {
      const h = harness({ turns: [[{ text: "first" }], [{ text: "second" }]] })
      try {
        const tools = [tool("read")]
        await drive(h, { sessionID: "s9", prompt: userPrompt("one"), tools })
        const second = await drive(h, {
          sessionID: "s9",
          prompt: [
            { role: "user", content: [{ type: "text", text: "one" }] },
            { role: "assistant", content: [{ type: "text", text: "first" }] },
            { role: "user", content: [{ type: "text", text: "two" }] },
          ],
          tools,
        })
        expect(text(second)).toBe("second")
        // The same generation is reused: no second session was created.
        expect(h.entries("session-new")).toHaveLength(1)
        expect(h.prompts().at(-1)).toContain("two")
        expect(h.prompts().at(-1)).not.toContain("one")
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "changed history while parked replaces the generation instead of feeding the old one",
    async () => {
      const h = harness({
        processes: [
          { turns: [[{ call: { remote: "read", args: { value: "a" }, as: "first" } }]] },
          { turns: [[{ text: "rebuilt" }]] },
        ],
      })
      try {
        const tools = [tool("read")]
        const first = await drive(h, { sessionID: "s10", prompt: userPrompt("go"), tools })
        const calls = toolCalls(first)
        expect(calls).toHaveLength(1)

        const second = await drive(h, {
          sessionID: "s10",
          prompt: withToolResult(userPrompt("a different question"), {
            toolCallId: calls[0]!.toolCallId,
            toolName: "read",
            text: "A done",
          }),
          tools,
        })
        expect(text(second)).toBe("rebuilt")
        expect(h.entries("session-new")).toHaveLength(2)
        expect(h.entries("session-load")).toHaveLength(0)
        const sent = h.prompts().at(-1) ?? ""
        expect(sent).toContain("a different question")
        expect(sent).toContain("A done")
        // The parked program was closed, never fed the new history.
        expect(toolCalls(second)).toHaveLength(0)
      } finally {
        await h.dispose()
      }
    },
    45_000,
  )

  test(
    "a changed system prompt rebuilds the transcript",
    async () => {
      const h = harness({
        processes: [
          { turns: [[{ call: { remote: "read", args: { value: "a" }, as: "first" } }]] },
          { turns: [[{ text: "after system change" }]] },
        ],
      })
      try {
        const tools = [tool("read")]
        const first = await drive(h, {
          sessionID: "s11",
          prompt: systemPrompt("You are terse.", "go"),
          tools,
        })
        const calls = toolCalls(first)
        expect(calls).toHaveLength(1)

        const second = await drive(h, {
          sessionID: "s11",
          prompt: withToolResult(systemPrompt("You are verbose.", "go"), {
            toolCallId: calls[0]!.toolCallId,
            toolName: "read",
            text: "A done",
          }),
          tools,
        })
        expect(text(second)).toBe("after system change")
        expect(h.entries("session-new")).toHaveLength(2)
        expect(h.entries("session-load")).toHaveLength(0)
        const sent = h.prompts().at(-1) ?? ""
        expect(sent).toContain("You are verbose.")
        expect(sent).not.toContain("You are terse.")
      } finally {
        await h.dispose()
      }
    },
    45_000,
  )

  test(
    "changed tools while parked close the old generation and reconcile it",
    async () => {
      const h = harness({
        processes: [
          { turns: [[{ call: { remote: "read", args: { value: "a" }, as: "first" } }]] },
          { turns: [[{ text: "with new tools" }]] },
        ],
      })
      try {
        const first = await drive(h, { sessionID: "s12", prompt: userPrompt("go"), tools: [tool("read")] })
        const calls = toolCalls(first)
        expect(calls).toHaveLength(1)

        const second = await drive(h, {
          sessionID: "s12",
          prompt: withToolResult(userPrompt("go"), {
            toolCallId: calls[0]!.toolCallId,
            toolName: "read",
            text: "A done",
          }),
          tools: [tool("read"), tool("write")],
        })
        expect(text(second)).toBe("with new tools")
        expect(h.entries("session-new")).toHaveLength(2)
        const sent = h.prompts().at(-1) ?? ""
        // The call was already answered into the old program, so its result is
        // canonical history in the rebuilt checkpoint and is never reissued. If
        // the response had not been written, it would be named in a
        // reconciliation block instead — either way it appears once.
        expect(sent.split("A done")).toHaveLength(2)
        if (sent.includes("<vibe-reconciliation>")) {
          expect(sent).toContain("the host reports completion: A done")
        }
        expect(h.entries("call")).toHaveLength(1)
      } finally {
        await h.dispose()
      }
    },
    45_000,
  )
})
