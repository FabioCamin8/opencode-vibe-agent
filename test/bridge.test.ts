// The bridge HTTP surface and the invocation table (SPEC §7.2–§7.5): a wrong
// token or route never executes, every live request runs exactly once, results
// are matched by id only, and ACP announcements are bookkeeping.

import { describe, expect, test } from "bun:test"
import { make } from "../src/bridge/invocations.ts"
import { callTool, status } from "./lib/bridge.ts"
import { drive, finish, harness, text, tool, toolCalls, userPrompt } from "./lib/harness.ts"

describe("invocation table", () => {
  const outcome = { text: "ok", isError: false }

  test("every live request is a new invocation with its own id", () => {
    const table = make()
    const generation = "gen-1"
    table.addGeneration(generation, "token-1")

    const first = table.receive({ generation, tool: "read", input: { value: "same" } })
    const second = table.receive({ generation, tool: "read", input: { value: "same" } })

    expect(first.id).not.toBe(second.id)
    expect(first.id).toBe(`vibe:${generation}:${first.id.split(":")[2]!}`)
    expect([...table.all()].map((invocation) => invocation.state)).toEqual(["received", "received"])
  })

  test("a retired or quarantined generation is refused and records nothing", () => {
    const table = make()
    table.addGeneration("gen", "token")
    table.setStatus("gen", "retired")

    const call = table.receive({ generation: "gen", tool: "read", input: {} })
    expect([...table.all()]).toHaveLength(0)

    return call.result.then((result) => {
      expect(result.isError).toBe(true)
      expect(result.content[0]?.text).toContain("no longer accepting")
    })
  })

  test("results are matched by id only; duplicates and unknown ids are ignored", async () => {
    const table = make()
    table.addGeneration("gen", "token")
    const first = table.receive({ generation: "gen", tool: "read", input: {} })
    const second = table.receive({ generation: "gen", tool: "read", input: {} })
    const [one, two] = table.freeze("gen")
    expect([one!.id, two!.id]).toEqual([first.id, second.id])

    expect(table.settle("unknown-id", outcome)).toBe("ignored")
    expect(table.settle(first.id, { text: "first", isError: false })).toBe("delivered")
    expect(table.settle(first.id, { text: "again", isError: false })).toBe("ignored")
    expect((await first.result).content[0]?.text).toBe("first")

    // The second invocation is independent work, never deduped by name+args.
    expect(table.settle(second.id, { text: "second", isError: false })).toBe("delivered")
    expect((await second.result).content[0]?.text).toBe("second")
  })

  test("a closed request before emission is rejected, after emission it is abandoned", () => {
    const lost: string[] = []
    const table = make({ notify: { lost: (invocation) => lost.push(invocation.id) } })
    table.addGeneration("gen", "token")
    const early = table.receive({ generation: "gen", tool: "read", input: {} })
    early.lost()
    expect([...table.all()][0]?.state).toBe("rejected")

    const emitted = table.receive({ generation: "gen", tool: "read", input: {} })
    const [cohort] = table.freeze("gen")
    expect(cohort!.id).toBe(emitted.id)
    emitted.lost()
    expect(lost).toEqual([emitted.id])
    expect([...table.all()].find((invocation) => invocation.id === emitted.id)?.state).toBe("abandoned")
  })

  test("cancelling a generation settles every parked request", async () => {
    const table = make()
    table.addGeneration("gen", "token")
    const first = table.receive({ generation: "gen", tool: "read", input: {} })
    const second = table.receive({ generation: "gen", tool: "read", input: {} })
    table.freeze("gen")

    table.cancelGeneration("gen", "Cancelled by user.")

    for (const call of [first, second]) {
      const result = await call.result
      expect(result.isError).toBe(true)
      expect(result.content[0]?.text).toBe("Cancelled by user.")
    }
    expect([...table.all()].map((invocation) => invocation.state)).toEqual(["cancelled", "cancelled"])
  })

  test("a seeded emitted invocation is unknown, never reissued", () => {
    const table = make({
      seed: [
        {
          id: "vibe:old:1",
          generation: "old",
          toolName: "read",
          input: {},
          state: "emitted",
          intentAt: 0,
        },
      ],
    })
    const [seeded] = [...table.all()]
    expect(seeded?.state).toBe("unknown")
    expect(table.pendingReconciliation().map((invocation) => invocation.id)).toEqual(["vibe:old:1"])
    expect(table.reconcileSet("old").map((invocation) => invocation.state)).toEqual(["unknown"])
  })
})

describe("bridge endpoint", () => {
  test(
    "a wrong token or route never executes and never answers 200",
    async () => {
      const h = harness({
        turns: [[{ call: { remote: "read", args: { value: "a" }, as: "first" } }], [{ text: "after" }]],
      })
      try {
        const first = await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools: [tool("read")] })
        expect(toolCalls(first)).toHaveLength(1)
        const bridge = h.bridge()!
        expect(bridge.token.length).toBeGreaterThan(0)

        expect(await status({ url: bridge.url, token: "not-the-token" })).toBe(401)
        expect(await status({ url: bridge.url })).toBe(401)
        const wrongRoute = bridge.url.replace(bridge.generation, "00000000-0000-0000-0000-000000000000")
        expect(await status({ url: wrongRoute, token: bridge.token })).toBe(404)
        // Nothing was executed by the refused requests.
        expect(h.entries("call")).toHaveLength(1)
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "an unknown remote name is refused with the documented message",
    async () => {
      const h = harness({
        turns: [[{ call: { remote: "read", args: { value: "a" }, as: "first" } }], [{ text: "after" }]],
      })
      try {
        await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools: [tool("read")] })
        const bridge = h.bridge()!
        const refused = await callTool({ url: bridge.url, token: bridge.token, name: "nope", args: {} })
        expect(refused.isError).toBe(true)
        expect(refused.text).toBe("This tool is no longer available.")
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "a request that arrives before its announcement still executes",
    async () => {
      const h = harness({
        turns: [
          [
            { call: { remote: "read", args: { value: "a" }, as: "first" } },
            { announce: { id: "effect-1", tool: "mcp_opencode.read", input: { value: "a" } } },
            { settle: { id: "effect-1", status: "completed", text: "done" } },
          ],
          [{ text: "after" }],
        ],
      })
      try {
        const first = await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools: [tool("read")] })
        const calls = toolCalls(first)
        expect(calls).toHaveLength(1)
        // The id is the bridge's, not the announcement's.
        expect(calls[0]!.toolCallId).not.toBe("effect-1")
        expect(h.entries("call")).toHaveLength(1)
        expect(finish(first)!.finishReason.unified).toBe("tool-calls")
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "an announcement with no request has no effect on execution",
    async () => {
      const h = harness({
        turns: [
          [
            { announce: { id: "effect-2", tool: "mcp_opencode.read", input: { value: "a" } } },
            { settle: { id: "effect-2", status: "completed", text: "phantom" } },
            { text: "nothing happened" },
          ],
        ],
      })
      try {
        const parts = await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools: [tool("read")] })
        expect(toolCalls(parts)).toHaveLength(0)
        expect(text(parts)).toBe("nothing happened")
        expect(h.entries("call")).toHaveLength(0)
        expect(finish(parts)!.finishReason.unified).toBe("stop")
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )
})
