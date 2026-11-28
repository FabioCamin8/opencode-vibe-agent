// What the bridge emits and what the old Vibe program is allowed to receive
// (SPEC §7.2–§7.7; Oracle re-check 1 #1, #2, #7, #8 and the owner caveat on
// delivered siblings).
//
// The fake Vibe logs every MCP answer it reads, so a test can prove that the
// generation which is about to be replaced never received a success response.

import { describe, expect, test } from "bun:test"
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import {
  drive,
  finish,
  harness,
  MemoryStorage,
  tool,
  toolCalls,
  userPrompt,
  withToolResult,
  type Harness,
} from "./lib/harness.ts"
import { make } from "../src/bridge/invocations.ts"
import { key } from "../src/sync/record.ts"
import type { Entry } from "../src/sync/record.ts"

/** Storage that can hold one write open, to expose the intent window. */
class GatedStorage extends MemoryStorage {
  private gate?: Promise<void>
  private release?: () => void
  private enteredResolve?: () => void
  private waiting = false
  private any = false
  entered?: Promise<void>
  held?: unknown

  /** Holds the next journal write, whatever it carries. */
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
      this.held = value
      this.enteredResolve?.()
      await this.gate
    }
    await super.set(name, value)
  }
}

/** Reads a stream incrementally so a test can look inside an in-flight step. */
async function read(h: Harness, prompt: LanguageModelV3Prompt, tools: ReturnType<typeof tool>[]) {
  const model = h.model()
  const result = await model.doStream({
    prompt,
    tools,
    headers: { "x-opencode-vibe-agent-kind": "primary", "x-opencode-session-id": "s1" },
  } as Parameters<typeof model.doStream>[0])
  const reader = result.stream.getReader()
  const seen: LanguageModelV3StreamPart[] = []
  let done = false
  const drained = (async () => {
    for (;;) {
      const next = await reader.read()
      if (next.done) {
        done = true
        return
      }
      if (next.value) seen.push(next.value)
    }
  })()
  return { seen, done: () => done, settled: drained }
}

/** Success answers (not synthetic errors) the fake peer read for one alias. */
function successes(h: Harness, as: string): Array<Record<string, unknown>> {
  return h.entries("result").filter((entry) => entry.as === as && entry.isError === false)
}

describe("emitted cohort", () => {
  test(
    "a disconnect during the intent write emits no tool call and rejects the record",
    async () => {
      const storage = new GatedStorage()
      const h = harness(
        {
          turns: [
            [
              { call: { remote: "read", args: { value: "1" }, as: "a", loseAfterMs: 300 } },
              { text: "nothing ran" },
            ],
          ],
        },
        { storage },
      )
      try {
        storage.arm()
        const step = await read(h, userPrompt("go"), [tool("read")])
        // The durable intent is being written; the request is already frozen.
        await storage.entered
        // Vibe gives up while the write is stalled: the bridge records the
        // rejection before the intent write is released.
        await h.waitFor(
          () =>
            h.sessions
              .inspect("s1")!
              .invocations.some((invocation) => invocation.state === "rejected")
              ? true
              : undefined,
          10_000,
        )

        storage.open()
        await step.settled
        expect(toolCalls(step.seen)).toHaveLength(0)
        expect(finish(step.seen)!.finishReason.unified).toBe("stop")
        expect(finish(step.seen)!.finishReason.raw).toBe("end_turn")
        // The ledger says the call never left the plugin: the cohort was
        // rejected as rejected, and the journal keeps no dispatched record.
        const rejected = h.events.filter((event) => event.event === "cohort.rejected")
        expect(rejected).toHaveLength(1)
        expect((rejected[0]!.data as { ids: string[] }).ids).toHaveLength(1)
        // Nothing was asked of the host and nothing was re-executed.
        expect(h.entries("call")).toHaveLength(1)
        expect(h.entries("result")).toHaveLength(0)
      } finally {
        storage.open()
        await h.dispose()
      }
    },
    45_000,
  )

  test(
    "an empty cohort after the intent never claims a tool step",
    () => {
      const table = make()
      table.addGeneration("gen")
      const call = table.receive({ generation: "gen", tool: "read", input: {} })
      const cohort = table.freeze("gen")
      expect(cohort.map((invocation) => invocation.id)).toEqual([call.id])
      // The peer abandons the request before the host is told to run it.
      call.lost()
      const emitted = table.dispatch([call.id])
      expect(emitted).toHaveLength(0)
      expect(table.get(call.id)?.state).toBe("rejected")
      expect(table.pendingReconciliation()).toHaveLength(0)
    },
  )
})

describe("host outcomes", () => {
  test(
    "a changed history prefix never releases the result into the old program",
    async () => {
      const h = harness({
        processes: [
          { turns: [[{ call: { remote: "read", args: { value: "1" }, as: "a" } }]] },
          { turns: [[{ text: "rebuilt" }]] },
        ],
      })
      try {
        const tools = [tool("read")]
        const first = await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools })
        const calls = toolCalls(first)
        expect(calls).toHaveLength(1)

        const second = await drive(h, {
          sessionID: "s1",
          prompt: withToolResult(userPrompt("go, but edited"), {
            toolCallId: calls[0]!.toolCallId,
            toolName: "read",
            text: "A done",
          }),
          tools,
        })
        expect(finish(second)!.finishReason.unified).toBe("stop")
        // The replaced generation received no success answer at all.
        expect(successes(h, "a")).toHaveLength(0)
        expect(h.entries("session-new")).toHaveLength(2)
        const sent = h.prompts().at(-1) ?? ""
        expect(sent).toContain("<vibe-reconciliation>")
        expect(sent).toContain("the host reports completion: A done")
      } finally {
        await h.dispose()
      }
    },
    45_000,
  )

  test(
    "a changed tool set never releases the result into the old program",
    async () => {
      const h = harness({
        processes: [
          { turns: [[{ call: { remote: "read", args: { value: "1" }, as: "a" } }]] },
          { turns: [[{ text: "rebuilt" }]] },
        ],
      })
      try {
        const first = await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools: [tool("read")] })
        const calls = toolCalls(first)
        expect(calls).toHaveLength(1)

        const second = await drive(h, {
          sessionID: "s1",
          prompt: withToolResult(userPrompt("go"), {
            toolCallId: calls[0]!.toolCallId,
            toolName: "read",
            text: "A done",
          }),
          tools: [tool("read"), tool("write")],
        })
        expect(finish(second)!.finishReason.unified).toBe("stop")
        expect(successes(h, "a")).toHaveLength(0)
        expect(h.entries("session-new")).toHaveLength(2)
      } finally {
        await h.dispose()
      }
    },
    45_000,
  )

  test(
    "a partial cohort is fenced instead of answered",
    async () => {
      // A parallel round may put two calls in one frozen cohort; the next
      // request must answer all of them before anything is released.
      // Both requests are held back until they have arrived, so that one frozen
      // cohort really carries two invocations (§7.5).
      const storage = new GatedStorage()
      const h = harness(
        {
          processes: [
            {
              turns: [
                [
                  {
                    parallel: [
                      { call: { remote: "a", args: { value: "1" }, as: "a" } },
                      { call: { remote: "b", args: { value: "2" }, as: "b" } },
                    ],
                  },
                ],
              ],
            },
            { turns: [[{ text: "rebuilt" }]] },
          ],
        },
        { storage },
      )
      try {
        storage.armAny()
        const first = drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools: [tool("a"), tool("b")] })
        await storage.entered
        // Both requests reached the bridge (it logs at receipt), so one freeze
        // sees two `received` invocations.
        await h.waitFor(
          () => (h.events.filter((event) => event.event === "bridge.call").length >= 2 ? true : undefined),
          10_000,
        )
        storage.open()
        const calls = toolCalls(await first)
        expect(calls).toHaveLength(2)
        const only = withToolResult(userPrompt("go"), {
          toolCallId: calls[0]!.toolCallId,
          toolName: calls[0]!.toolName,
          text: "first done",
        })
        const second = await drive(h, { sessionID: "s1", prompt: only, tools: [tool("a"), tool("b")] })
        expect(finish(second)!.finishReason.unified).toBe("stop")
        // Neither sibling was answered into the old program before the fence.
        expect(successes(h, "a")).toHaveLength(0)
        expect(successes(h, "b")).toHaveLength(0)
        expect(h.entries("session-new")).toHaveLength(2)
        const sent = h.prompts().at(-1) ?? ""
        expect(sent).toContain("<vibe-reconciliation>")
        expect(sent).toContain("the host reports completion: first done")
        expect(sent).toContain("no recorded outcome")
      } finally {
        await h.dispose()
      }
    },
    90_000,
  )
})

describe("incorporation and pruning", () => {
  test(
    "a reconciled outcome is durable, pruned in production and never named twice",
    async () => {
      const storage = new MemoryStorage()
      const script = {
        processes: [
          {
            turns: [
              [
                { call: { remote: "read", args: { value: "1" }, as: "a" } },
                { call: { remote: "read", args: { value: "2" }, as: "b", loseAfterMs: 300 } },
              ],
            ],
          },
          { turns: [[{ text: "after reconcile" }]] },
          { turns: [[{ text: "second run" }]] },
        ],
      }
      const tools = [tool("read")]
      const h = harness(script, { storage })
      try {
        const first = await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools })
        expect(toolCalls(first)).toHaveLength(1)
        const second = await drive(h, {
          sessionID: "s1",
          prompt: withToolResult(userPrompt("go"), {
            toolCallId: toolCalls(first)[0]!.toolCallId,
            toolName: "read",
            text: "A done",
          }),
          tools,
        })
        await h.waitFor(() => (h.entries("cancel").length > 0 ? true : undefined), 10_000)

        const third = await drive(h, {
          sessionID: "s1",
          prompt: toolCalls(second).reduce(
            (prompt, call) => withToolResult(prompt, { toolCallId: call.toolCallId, toolName: call.toolName, text: "B done" }),
            withToolResult(userPrompt("go"), {
              toolCallId: toolCalls(first)[0]!.toolCallId,
              toolName: "read",
              text: "A done",
            }),
          ),
          tools,
        })
        expect(finish(third)!.finishReason.unified).toBe("stop")
        expect(h.prompts().at(-1) ?? "").toContain("<vibe-reconciliation>")

        // The disposition is durable and the record is gone from the journal:
        // production pruning, not a direct `prune()` call.
        const record = (await storage.get(key("s1"))) as Entry
        expect(Object.keys(record.invocations)).toHaveLength(0)
        await h.dispose()
      } finally {
        await h.dispose()
      }

      const restarted = harness(script, { storage, dir: h.dir })
      try {
        const again = await drive(restarted, {
          sessionID: "s1",
          prompt: withToolResult(userPrompt("go"), { toolCallId: "unrelated", toolName: "read", text: "x" }),
          tools,
        })
        expect(finish(again)!.finishReason.unified).toBe("stop")
        // The same known outcome is never reported a second time.
        const sent = restarted.prompts().at(-1) ?? ""
        expect(sent).not.toContain("<vibe-reconciliation>")
        expect(sent).not.toContain("A done")
      } finally {
        await restarted.dispose()
      }
    },
    90_000,
  )
})

describe("transport state", () => {
  test("a synthetic teardown answer is never delivery", async () => {
    const table = make()
    table.addGeneration("gen")
    const call = table.receive({ generation: "gen", tool: "read", input: {} })
    table.freeze("gen")
    table.dispatch([call.id])
    // The host ran it; the outcome is recorded but not released.
    expect(table.record(call.id, { text: "ran", isError: false })).toBe("recorded")
    expect(table.get(call.id)?.state).toBe("committed")
    // The generation ends before anything is written: the parked request is
    // answered synthetically, which proves nothing about Vibe seeing a result.
    table.releaseGeneration("gen", "the generation ended")
    table.setStatus("gen", "retired")
    call.prepared()
    call.handed()
    expect(table.get(call.id)?.state).toBe("committed")
    expect(table.get(call.id)?.response).toBe("synthetic")
    // Still the host's outcome to reconcile.
    expect(table.pendingReconciliation().map((invocation) => invocation.id)).toEqual([call.id])
    expect(table.pendingReconciliation()[0]?.outcome?.text).toBe("ran")
  })

  test("a prepared response is not a handoff", async () => {
    const table = make()
    table.addGeneration("gen")
    const call = table.receive({ generation: "gen", tool: "read", input: {} })
    table.freeze("gen")
    table.dispatch([call.id])
    table.record(call.id, { text: "ran", isError: false })
    table.release([call.id])
    call.prepared()
    // Returned to the runtime, but its body never left: not delivered.
    expect(table.get(call.id)?.state).toBe("committed")
    call.handed()
    expect(table.get(call.id)?.state).toBe("delivered")
    table.setStatus("gen", "retired")
    expect(table.pendingReconciliation()).toHaveLength(0)
    expect(table.delivered().map((invocation) => invocation.id)).toEqual([call.id])
  })
})
