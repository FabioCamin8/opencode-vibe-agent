// Lifecycle: aborts, stops, the permission callback, the clean-boundary rule and
// process ownership (SPEC §5, §7.7, §7.8, §7.9, §11).

import { describe, expect, test } from "bun:test"
import { drive, finish, harness, MemoryStorage, parts, text, tool, toolCalls, userPrompt, withToolResult } from "./lib/harness.ts"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import type { Entry } from "../src/sync/record.ts"

/** Storage that can hold one write open, to expose a startup or intent window. */
class Gated extends MemoryStorage {
  private gate?: Promise<void>
  private release?: () => void
  private enteredResolve?: () => void
  private waiting = false
  private any = false
  entered?: Promise<void>

  armAny() {
    this.any = true
    this.arm()
  }

  arm() {
    this.waiting = true
    this.entered = new Promise<void>((resolve) => {
      this.enteredResolve = resolve
    })
    this.gate = new Promise<void>((resolve) => {
      this.release = () => {
        this.waiting = false
        resolve()
      }
    })
  }

  open() {
    this.release?.()
  }

  override async set(name: string, value: unknown) {
    const journal = (value as Entry | undefined)?.invocations
    const armed = this.any || (journal !== undefined && Object.keys(journal).length > 0)
    this.any = false
    if (this.waiting && armed) {
      this.enteredResolve?.()
      await this.gate
    }
    await super.set(name, value)
  }
}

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
    "every permission request is rejected by kind, and cancelled without a unique reject_once",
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
            {
              // An option whose *id* mentions reject is not a rejection option.
              permission: {
                id: "p5",
                tool: "mcp_opencode.read",
                options: [
                  { optionId: "reject_once", name: "Deny", kind: "allow_once" },
                  { optionId: "allow_once", name: "Allow", kind: "allow_once" },
                ],
              },
            },
            {
              // Two reject-once options are ambiguous, so nothing is selected.
              permission: {
                id: "p6",
                tool: "mcp_opencode.read",
                options: [
                  { optionId: "deny-now", name: "Deny", kind: "reject_once" },
                  { optionId: "deny-session", name: "Deny for session", kind: "reject_once" },
                ],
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
        // Selection is by semantic kind only: an id that merely names a reject
        // is not one, and an ambiguous pair selects nothing.
        expect(answers).toEqual([
          { tool: "mcp_opencode.read", option: "reject_once", outcome: "selected" },
          { tool: "mcp_filesystem.write_file", option: "reject_once", outcome: "selected" },
          { tool: "bash", option: "reject_once", outcome: "selected" },
          { tool: "mcp_opencode.read", option: undefined, outcome: "cancelled" },
          { tool: "mcp_opencode.read", option: undefined, outcome: "cancelled" },
          { tool: "mcp_opencode.read", option: undefined, outcome: "cancelled" },
        ])
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "a retired generation's bearer is no longer registered for redaction",
    async () => {
      const h = harness({
        processes: [{ turns: [[{ text: "first" }]] }, { turns: [[{ text: "second" }]] }],
      })
      try {
        const tools = [tool("read")]
        await drive(h, { sessionID: "s1", prompt: userPrompt("one"), tools })
        const retired = h.bridge()!.token
        expect(h.bearers()).toEqual([retired])

        await h.sessions.stop("s1", "user stop")
        // The route and its credential are gone; only live generations are
        // registered (Oracle re-check 1 #10).
        expect(h.bearers()).toEqual([])

        await drive(h, { sessionID: "s1", prompt: userPrompt("two"), tools })
        expect(h.bearers()).toHaveLength(1)
        expect(h.bearers()).not.toContain(retired)

        await h.dispose()
        expect(h.bearers()).toEqual([])
      } finally {
        await h.dispose()
      }
    },
    45_000,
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
      // The stall is far longer than the bound, so only "waited for the stalled prompt" can fail this on a
      // loaded machine, where the Windows process-table teardown alone can take seconds.
      const h = harness({ turns: [[{ text: "begin" }, { afterMs: 60_000 }, { text: "never" }]] }, { drainTimeoutMs: 150 })
      const running = drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools: [tool("read")] })
      try {
        await h.waitFor(() => (h.entries("recv").some((entry) => entry.method === "session/prompt") ? true : undefined))
        const started = Date.now()
        await h.dispose()
        // The drain budget is a teardown bound, not a lock wait.
        expect(Date.now() - started).toBeLessThan(20_000)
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

describe("stop windows", () => {
  test(
    "a stop during the handshake closes the starting child and builds no generation",
    async () => {
      const h = harness({ stallInitializeMs: 5_000, turns: [[{ text: "never" }]] })
      try {
        const controller = new AbortController()
        const running = drive(h, {
          sessionID: "s1",
          prompt: userPrompt("go"),
          tools: [tool("read")],
          signal: controller.signal,
        })
        await h.waitFor(() =>
          h.entries("recv").some((entry) => entry.method === "initialize") ? true : undefined,
        )
        controller.abort()
        const list = await running
        expect(finish(list)!.finishReason.raw).toBe("cancelled")
        // No session was ever created: the fenced generation is unusable.
        expect(h.entries("session-new")).toHaveLength(0)
        // The starting client was stopped, not awaited.
        expect(h.entries("stdin-eof").length).toBeGreaterThan(0)
      } finally {
        await h.dispose()
      }
    },
    45_000,
  )

  test(
    "a stop during a failed load never builds a replacement generation",
    async () => {
      const script = {
        processes: [
          { turns: [[{ text: "first" }]] },
          { failLoad: true, stallLoadMs: 5_000, turns: [[{ text: "never" }]] },
        ],
      }
      const storage = new MemoryStorage()
      const first = harness(script, { storage })
      const tools = [tool("read")]
      try {
        await drive(first, { sessionID: "s1", prompt: userPrompt("one"), tools })
      } finally {
        await first.dispose()
      }

      const second = harness(script, { storage, dir: first.dir })
      try {
        const sessionsBefore = second.entries("session-new").length
        const controller = new AbortController()
        const running = drive(second, {
          sessionID: "s1",
          prompt: userPrompt("one"),
          tools,
          signal: controller.signal,
        })
        await second.waitFor(() => (second.entries("session-load").length > 0 ? true : undefined), 10_000)
        controller.abort()
        const list = await running
        expect(finish(list)!.finishReason.raw).toBe("cancelled")
        // The fallback path would have opened a fresh session; the stop wins.
        expect(second.entries("session-new").length).toBe(sessionsBefore)
      } finally {
        await second.dispose()
      }
    },
    90_000,
  )

  test(
    "a stop during a utility handshake closes the starting child and spawns a new one later",
    async () => {
      const h = harness({
        processes: [
          { stallInitializeMs: 8_000, turns: [[{ text: "never" }]] },
          { turns: [[{ text: "a title" }]] },
        ],
      })
      try {
        const controller = new AbortController()
        const running = drive(h, {
          sessionID: "s1",
          prompt: userPrompt("name this session"),
          kind: "title",
          signal: controller.signal,
        })
        await h.waitFor(
          () => (h.entries("recv").some((entry) => entry.method === "initialize") ? true : undefined),
          30_000,
        )
        controller.abort()
        const first = await running
        expect(finish(first)!.finishReason.raw).toBe("cancelled")
        // The starting child is stopped rather than awaited: it never reached a
        // session, and its stdin closed while it was still handshaking.
        await h.waitFor(() => (h.entries("stdin-eof").length > 0 ? true : undefined))
        expect(h.entries("session-new")).toHaveLength(0)

        // A stopped startup is not a poisoned one: the next utility request is
        // a fresh process.
        const second = await drive(h, {
          sessionID: "s1",
          prompt: userPrompt("name this session"),
          kind: "title",
        })
        expect(text(second)).toBe("a title")
        expect(finish(second)!.finishReason.unified).toBe("stop")
        expect(h.entries("session-new")).toHaveLength(1)
      } finally {
        await h.dispose()
      }
    },
    45_000,
  )

  test(
    "a stop during the dirty write prompts nothing",
    async () => {
      const storage = new Gated()
      const h = harness(
        {
          processes: [
            { turns: [[{ text: "first" }]] },
            { turns: [[{ text: "never" }]] },
          ],
        },
        { storage },
      )
      try {
        const tools = [tool("read")]
        await drive(h, { sessionID: "s1", prompt: userPrompt("one"), tools })
        expect(h.prompts()).toHaveLength(1)

        storage.armAny()
        const controller = new AbortController()
        const running = drive(h, {
          sessionID: "s1",
          prompt: userPrompt("two"),
          tools,
          signal: controller.signal,
        })
        // The clean record is being dirtied; the prompt has not left yet.
        await storage.entered
        controller.abort()
        storage.open()
        const list = await running
        expect(finish(list)!.finishReason.raw).toBe("cancelled")
        expect(h.prompts()).toHaveLength(1)
      } finally {
        storage.open()
        await h.dispose()
      }
    },
    90_000,
  )
})
