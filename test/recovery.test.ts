// Durable dispatch intent, restart hydration and reconciliation (SPEC §7.3,
// §7.6, §8; Oracle review 4 Blockers 2 and 3, Paladin M4).
//
// Everything here is mocked: a real bridge, a scripted ACP agent, and the plugin
// storage behind a gate the test can hold open.

import { describe, expect, test } from "bun:test"
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import {
  drive,
  finish,
  harness,
  MemoryStorage,
  parts,
  text,
  tool,
  toolCalls,
  userPrompt,
  withToolResult,
} from "./lib/harness.ts"
import { make } from "../src/bridge/invocations.ts"
import { key } from "../src/sync/record.ts"
import type { Entry } from "../src/sync/record.ts"

/** Storage that can hold one write open, to expose an ordering window. */
class GatedStorage extends MemoryStorage {
  private gate?: Promise<void>
  private release?: () => void
  private enteredResolve?: () => void
  private waiting = false
  entered?: Promise<void>
  /** The value the stalled write is holding. */
  held?: unknown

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

  override async set(key: string, value: unknown) {
    const journal = (value as Entry | undefined)?.invocations
    // Only the write that carries dispatch intent is held.
    if (this.waiting && journal && Object.keys(journal).length > 0) {
      this.held = value
      this.enteredResolve?.()
      await this.gate
    }
    await super.set(key, value)
  }
}

/** Reads a stream incrementally so a test can look inside an in-flight step. */
async function read(model: ReturnType<ReturnType<typeof harness>["model"]>, request: unknown) {
  const result = await model.doStream(request as Parameters<typeof model.doStream>[0])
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
  return {
    seen,
    settled: () => done,
    done: drained,
  }
}

function streamRequest(options: {
  sessionID: string
  prompt: LanguageModelV3Prompt
  tools: ReturnType<typeof tool>[]
}) {
  return {
    prompt: options.prompt,
    tools: options.tools,
    headers: { "x-opencode-vibe-agent-kind": "primary", "x-opencode-session-id": options.sessionID },
  }
}

describe("durable dispatch intent", () => {
  test(
    "a stalled storage write holds the tool call back until the intent is durable",
    async () => {
      const storage = new GatedStorage()
      const h = harness({ turns: [[{ call: { remote: "read", args: { value: "1" }, as: "a" } }]] }, { storage })
      try {
        storage.arm()
        const parts = await read(h.model(), streamRequest({ sessionID: "s1", prompt: userPrompt("go"), tools: [tool("read")] }))
        await storage.entered
        // The intent is on disk, but the tool-call part has not left yet.
        const held = storage.held as Entry
        const recorded = Object.values(held.invocations)
        expect(recorded).toHaveLength(1)
        expect(recorded[0]!.state).toBe("frozen")
        expect(parts.seen.filter((part) => part.type === "tool-call")).toHaveLength(0)
        expect(finish(parts.seen)).toBeUndefined()

        storage.open()
        await parts.done
        expect(parts.seen.filter((part) => part.type === "tool-call")).toHaveLength(1)
        expect(finish(parts.seen)!.finishReason.unified).toBe("tool-calls")
      } finally {
        storage.open()
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "a new instance over the same storage reconciles an outstanding intent",
    async () => {
      const storage = new MemoryStorage()
      const script = {
        processes: [
          { turns: [[{ call: { remote: "read", args: { value: "1" }, as: "a" } }]] },
          { turns: [[{ text: "rebuilt" }]] },
        ],
      }
      const first = harness(script, { storage })
      const tools = [tool("read")]
      try {
        const parked = await drive(first, { sessionID: "s1", prompt: userPrompt("go"), tools })
        expect(toolCalls(parked)).toHaveLength(1)
        // The process ends with the intent on disk and no result.
        await first.dispose()
        const record = (await storage.get(key("s1"))) as Entry
        // The parked request is released when the process ends, so the record
        // is `emitted` or `abandoned`; either restores as `unknown`.
        const states = Object.values(record.invocations).map((invocation) => invocation.state)
        expect(states).toHaveLength(1)
        expect(["emitted", "abandoned"]).toContain(states[0] as string)
        expect(record.clean).toBe(false)
      } finally {
        await first.dispose()
      }

      const second = harness(script, { storage, dir: first.dir })
      try {
        const before = {
          loads: second.entries("session-load").length,
          news: second.entries("session-new").length,
          calls: second.entries("call").length,
        }
        const rebuilt = await drive(second, { sessionID: "s1", prompt: userPrompt("go"), tools })
        expect(text(rebuilt)).toBe("rebuilt")
        // A fresh Vibe session, never a load of the interrupted transcript.
        expect(second.entries("session-load").length - before.loads).toBe(0)
        expect(second.entries("session-new").length - before.news).toBe(1)
        const sent = second.prompts().at(-1) ?? ""
        expect(sent).toContain("<vibe-reconciliation>")
        expect(sent).toContain("the host has no recorded outcome")
        // Nothing was executed a second time.
        expect(second.entries("call").length - before.calls).toBe(0)
      } finally {
        await second.dispose()
      }
    },
    45_000,
  )

  test(
    "a crash before the next prompt's first tool call leaves the boundary dirty",
    async () => {
      const storage = new MemoryStorage()
      const script = {
        processes: [
          { turns: [[{ text: "first" }]] },
          { turns: [[{ afterMs: 100, exit: 0 }]] },
          { turns: [[{ text: "third" }]] },
        ],
      }
      const tools = [tool("read")]
      const first = harness(script, { storage })
      try {
        await drive(first, { sessionID: "s1", prompt: userPrompt("one"), tools })
        const record = (await storage.get(key("s1"))) as Entry
        expect(record.clean).toBe(true)
      } finally {
        await first.dispose()
      }

      const second = harness(script, { storage, dir: first.dir })
      try {
        const crashes = second.entries("exit").length
        const crashed = await drive(second, { sessionID: "s1", prompt: userPrompt("two"), tools })
        expect(second.entries("exit").length).toBeGreaterThan(crashes)
        // The child died: the step fails instead of looking like a clean stop.
        expect(parts(crashed, "error")).toHaveLength(1)
        expect(finish(crashed)).toBeUndefined()
        // The dirty transition was persisted before the prompt, so a hard exit
        // here can never leave a clean record pointing at a broken transcript.
        const record = (await storage.get(key("s1"))) as Entry
        expect(record.clean).toBe(false)
      } finally {
        await second.dispose()
      }

      const third = harness(script, { storage, dir: second.dir })
      try {
        const before = {
          loads: third.entries("session-load").length,
          news: third.entries("session-new").length,
        }
        const resumed = await drive(third, { sessionID: "s1", prompt: userPrompt("three"), tools })
        expect(text(resumed)).toBe("third")
        // No clean boundary: a fresh session, not `session/load`.
        expect(third.entries("session-load").length - before.loads).toBe(0)
        expect(third.entries("session-new").length - before.news).toBe(1)
      } finally {
        await third.dispose()
      }
    },
    45_000,
  )
})

describe("reconciliation classification", () => {
  test("delivered, committed and pending siblings are classified separately", () => {
    const lost: string[] = []
    const table = make({ notify: { lost: (invocation) => lost.push(invocation.id) } })
    table.addGeneration("gen", "token")
    const delivered = table.receive({ generation: "gen", tool: "a", input: {} })
    const committed = table.receive({ generation: "gen", tool: "b", input: {} })
    const pending = table.receive({ generation: "gen", tool: "c", input: {} })
    const [one, two, three] = table.freeze("gen")
    table.dispatch([one!.id, two!.id, three!.id])

    // A: the response was written, so Vibe has it.
    expect(table.settle(delivered.id, { text: "A done", isError: false })).toBe("responded")
    delivered.answered()
    // B: the host finished it, but the transport died before the write.
    expect(table.settle(committed.id, { text: "B done", isError: false })).toBe("responded")
    committed.lost()
    // C: the request was abandoned with no host outcome at all.
    pending.lost()

    expect(lost).toEqual([committed.id, pending.id])
    table.releaseGeneration("gen", "the generation ended")
    table.setStatus("gen", "retired")

    const pendingSet = table.pendingReconciliation()
    // Delivered work is canonical OpenCode history, already in the rebuilt
    // checkpoint; only the unresolved outcomes are named again.
    expect(pendingSet.map((invocation) => invocation.tool).sort()).toEqual(["b", "c"])
    expect(pendingSet.find((invocation) => invocation.tool === "b")?.outcome?.text).toBe("B done")
    expect(pendingSet.find((invocation) => invocation.tool === "c")?.outcome).toBeUndefined()

    // Persisted state keeps identity and state only (Paladin M4).
    const journal = table.snapshot()
    for (const invocation of Object.values(journal)) {
      expect(Object.keys(invocation).sort()).toEqual(["generation", "id", "intentAt", "state", "toolName"])
    }
    expect(Object.keys(journal)).toHaveLength(2)
  })

  test("pruning drops accounted records and keeps unresolved ones", () => {
    const table = make()
    table.addGeneration("gen", "token")
    const first = table.receive({ generation: "gen", tool: "a", input: {} })
    const [frozen] = table.freeze("gen")
    table.dispatch([frozen!.id])
    table.settle(first.id, { text: "ok", isError: false })
    first.answered()
    expect(table.get(first.id)?.state).toBe("delivered")
    expect(table.snapshot()).toEqual({})
    table.prune()
    expect([...table.all()]).toHaveLength(0)

    const second = table.receive({ generation: "gen", tool: "b", input: {} })
    table.freeze("gen")
    table.dispatch([second.id])
    expect(table.unsettled()).toBe(true)
    table.prune()
    // Unresolved work survives a prune; only a clean boundary drops it.
    expect(table.get(second.id)?.state).toBe("emitted")
    expect(table.snapshot()[second.id]?.state).toBe("emitted")

    // Retired generation bookkeeping is dropped once nothing refers to it, and
    // a generation with unresolved work keeps its record.
    table.setStatus("gen", "retired")
    table.prune()
    expect(table.snapshot()[second.id]?.state).toBe("emitted")
  })

  test("a quarantined generation keeps every emitted sibling eligible", () => {
    const table = make()
    table.addGeneration("gen", "token")
    const sibling = table.receive({ generation: "gen", tool: "read", input: {} })
    table.freeze("gen")
    table.dispatch([sibling.id])
    table.setStatus("gen", "quarantined")
    // Quarantine release answers the parked transport, but the host may still be
    // running the call, so the id stays unresolved.
    table.releaseGeneration("gen", "the generation ended")
    expect(table.get(sibling.id)?.state).toBe("emitted")
    expect(table.pendingReconciliation().map((invocation) => invocation.id)).toEqual([sibling.id])
    // The committed result is then recorded, and reconciliation sees it.
    expect(table.settle(sibling.id, { text: "late", isError: false })).toBe("recorded")
    expect(table.pendingReconciliation()[0]?.outcome?.text).toBe("late")
    expect(table.settle(sibling.id, { text: "again", isError: false })).toBe("ignored")
  })
})

describe("mixed loss", () => {
  test(
    "delivered siblings stay canonical history and the lost one is named once",
    async () => {
      const h = harness({
        processes: [
          {
            turns: [
              [
                { call: { remote: "a", args: { value: "1" }, as: "a" } },
                { call: { remote: "b", args: { value: "2" }, as: "b" } },
                { call: { remote: "c", args: { value: "3" }, as: "c", loseAfterMs: 400 } },
              ],
            ],
          },
          { turns: [[{ text: "reconciled" }]] },
        ],
      })
      try {
        const tools = [tool("a"), tool("b"), tool("c")]
        let prompt: LanguageModelV3Prompt = userPrompt("go")
        const emitted: Array<{ toolCallId: string; toolName: string }> = []
        const answer = async (value: string) => {
          for (const call of toolCalls(await drive(h, { sessionID: "s1", prompt, tools }))) {
            emitted.push({ toolCallId: call.toolCallId, toolName: call.toolName })
            prompt = withToolResult(prompt, { toolCallId: call.toolCallId, toolName: call.toolName, text: value })
          }
        }
        await answer("A done")
        expect(emitted.map((call) => call.toolName)).toEqual(["a"])
        await answer("B done")
        expect(emitted.map((call) => call.toolName)).toEqual(["a", "b"])
        // C is emitted and then abandoned by Vibe; no result for it exists.
        const third = await drive(h, { sessionID: "s1", prompt, tools })
        expect(toolCalls(third).map((call) => call.toolName)).toEqual(["c"])
        await h.waitFor(() => (h.entries("cancel").length > 0 ? true : undefined), 10_000)

        const fourth = await drive(h, { sessionID: "s1", prompt, tools })
        expect(text(fourth)).toBe("reconciled")
        const sent = h.prompts().at(-1) ?? ""
        expect(sent).toContain("<vibe-reconciliation>")
        // A and B are canonical history inside the checkpoint, once each, and
        // are not repeated in the reconciliation block.
        expect(sent.split("A done")).toHaveLength(2)
        expect(sent.split("B done")).toHaveLength(2)
        // C is named exactly once, with its outcome unknown.
        const named = sent.split(/\r?\n/).filter((line) => line.startsWith("- c ("))
        expect(named).toHaveLength(1)
        expect(sent).toContain("no recorded outcome")
        // Nothing was executed twice.
        expect(h.entries("call")).toHaveLength(3)
      } finally {
        await h.dispose()
      }
    },
    45_000,
  )
})
