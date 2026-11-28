// The bridge HTTP surface and the invocation table (SPEC §7.2–§7.5): a wrong
// token or route never executes, every live request runs exactly once, results
// are matched by id only, and ACP announcements are bookkeeping.

import { describe, expect, test } from "bun:test"
import { make } from "../src/bridge/invocations.ts"
import { callTool, raw, status } from "./lib/bridge.ts"
import { drive, finish, harness, text, tool, toolCalls, userPrompt, withToolResult } from "./lib/harness.ts"

describe("invocation table", () => {
  const outcome = { text: "ok", isError: false }

  test("every live request is a new invocation with its own id", () => {
    const table = make()
    const generation = "gen-1"
    table.addGeneration(generation)

    const first = table.receive({ generation, tool: "read", input: { value: "same" } })
    const second = table.receive({ generation, tool: "read", input: { value: "same" } })

    expect(first.id).not.toBe(second.id)
    expect(first.id).toBe(`vibe:${generation}:${first.id.split(":")[2]!}`)
    expect([...table.all()].map((invocation) => invocation.state)).toEqual(["received", "received"])
  })

  test("a retired or quarantined generation is refused and records nothing", () => {
    const table = make()
    table.addGeneration("gen")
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
    table.addGeneration("gen")
    const first = table.receive({ generation: "gen", tool: "read", input: {} })
    const second = table.receive({ generation: "gen", tool: "read", input: {} })
    const [one, two] = table.freeze("gen")
    expect([one!.id, two!.id]).toEqual([first.id, second.id])
    // The cohort reaches the host only after its durable intent was written.
    expect([one!.state, two!.state]).toEqual(["frozen", "frozen"])
    table.dispatch([one!.id, two!.id])
    expect([one!.state, two!.state]).toEqual(["emitted", "emitted"])

    expect(table.settle("unknown-id", outcome)).toBe("ignored")
    expect(table.settle(first.id, { text: "first", isError: false })).toBe("responded")
    expect(table.settle(first.id, { text: "again", isError: false })).toBe("ignored")
    expect((await first.result).content[0]?.text).toBe("first")

    // The second invocation is independent work, never deduped by name+args.
    expect(table.settle(second.id, { text: "second", isError: false })).toBe("responded")
    expect((await second.result).content[0]?.text).toBe("second")
  })

  test("a closed request before emission is rejected, after emission it is abandoned", () => {
    const lost: string[] = []
    const table = make({ notify: { lost: (invocation) => lost.push(invocation.id) } })
    table.addGeneration("gen")
    const early = table.receive({ generation: "gen", tool: "read", input: {} })
    early.lost()
    expect([...table.all()][0]?.state).toBe("rejected")

    const emitted = table.receive({ generation: "gen", tool: "read", input: {} })
    const [cohort] = table.freeze("gen")
    expect(cohort!.id).toBe(emitted.id)
    // Frozen but never handed to the host still means "never ran".
    emitted.lost()
    expect([...table.all()].find((invocation) => invocation.id === emitted.id)?.state).toBe("rejected")
    expect(lost).toEqual([])

    const second = table.receive({ generation: "gen", tool: "read", input: {} })
    const [next] = table.freeze("gen")
    expect(next!.id).toBe(second.id)
    table.dispatch([next!.id])
    second.lost()
    expect(lost).toEqual([next!.id])
    expect([...table.all()].find((invocation) => invocation.id === next!.id)?.state).toBe("abandoned")
  })

  test("a disconnect before the response is written keeps the result claimable", async () => {
    const lost: string[] = []
    const table = make({ notify: { lost: (invocation) => lost.push(invocation.id) } })
    table.addGeneration("gen")
    const call = table.receive({ generation: "gen", tool: "read", input: {} })
    const [cohort] = table.freeze("gen")
    table.dispatch([cohort!.id])

    // OpenCode committed a result; the response was never written to Vibe.
    expect(table.settle(call.id, { text: "ran", isError: false })).toBe("responded")
    expect([...table.all()][0]?.state).toBe("committed")
    call.lost()
    // A committed-but-unanswered call is still the host's result to reconcile.
    expect(lost).toEqual([call.id])
    expect([...table.all()][0]?.state).toBe("committed")
    expect(table.snapshot()[call.id]?.state).toBe("committed")
    table.setStatus("gen", "quarantined")
    expect(table.pendingReconciliation().map((invocation) => invocation.id)).toEqual([call.id])

    // Once the transport wrote the response, a later loss proves nothing.
    const other = table.receive({ generation: "gen", tool: "read", input: {} })
    expect(table.settle(other.id, { text: "ran", isError: false })).toBe("ignored")
    expect((await call.result).content[0]?.text).toBe("ran")
  })

  test("a response written before a loss is delivered and needs no reconciliation", async () => {
    const lost: string[] = []
    const table = make({ notify: { lost: (invocation) => lost.push(invocation.id) } })
    table.addGeneration("gen")
    const call = table.receive({ generation: "gen", tool: "read", input: {} })
    table.freeze("gen")
    table.dispatch([call.id])
    expect(table.settle(call.id, { text: "ran", isError: false })).toBe("responded")
    call.handed()
    expect([...table.all()][0]?.state).toBe("delivered")
    call.lost()
    // The answer reached Vibe: a lost request changes nothing.
    expect(lost).toEqual([])
    expect([...table.all()][0]?.state).toBe("delivered")
  })

  test("cancelling a generation settles every parked request", async () => {
    const table = make()
    table.addGeneration("gen")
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
          state: "emitted",
          intentAt: 0,
        },
      ],
    })
    const [seeded] = [...table.all()]
    expect(seeded?.state).toBe("unknown")
    expect(table.pendingReconciliation().map((invocation) => invocation.id)).toEqual(["vibe:old:1"])
    expect(table.get("vibe:old:1")?.state).toBe("unknown")
    expect(table.snapshot()["vibe:old:1"]?.state).toBe("unknown")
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
  test(
    "a request from a foreign Host or a browser Origin is refused",
    async () => {
      const h = harness({ turns: [[{ call: { remote: "read", args: { value: "a" }, as: "first" } }], [{ text: "after" }]] })
      try {
        await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools: [tool("read")] })
        const bridge = h.bridge()!
        const url = new URL(bridge.url)
        const body = JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: 1,
            clientCapabilities: {},
            clientInfo: { name: "test-host", version: "0.0.0" },
          },
        })
        const headers = (extra: Record<string, string>) => ({
          host: url.host,
          authorization: `Bearer ${bridge.token}`,
          ...extra,
        })

        // The authority this listener was started for is the only one accepted.
        const rebound = await raw({ url: bridge.url, headers: headers({ host: "evil.example" }), body })
        expect(rebound.status).toBe(421)
        // A browser origin is never a Vibe client, and CORS is not auth.
        const browser = await raw({
          url: bridge.url,
          headers: headers({ origin: "http://evil.example" }),
          body,
        })
        expect(browser.status).toBe(403)
        // Exactly one bearer credential: a second one is not parsed as a token.
        const doubled = await raw({
          url: bridge.url,
          headers: headers({ authorization: `Bearer ${bridge.token} Bearer ${bridge.token}` }),
          body,
        })
        expect(doubled.status).toBe(401)
        const wrong = await raw({ url: bridge.url, headers: headers({ authorization: "Bearer nope" }), body })
        expect(wrong.status).toBe(401)
        expect(h.entries("call")).toHaveLength(1)
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "a JSON-RPC batch is refused instead of half-accounted for",
    async () => {
      const h = harness({ turns: [[{ call: { remote: "read", args: { value: "a" }, as: "first" } }], [{ text: "after" }]] })
      try {
        await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools: [tool("read")] })
        const bridge = h.bridge()!
        const batch = JSON.stringify([
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "read", arguments: { value: "a" } },
          },
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "read", arguments: { value: "b" } },
          },
        ])
        const refused = await raw({
          url: bridge.url,
          headers: { host: new URL(bridge.url).host, authorization: `Bearer ${bridge.token}` },
          body: batch,
        })
        expect(refused.status).toBe(400)
        expect(refused.text).toContain("batches")
        // Neither call was executed.
        expect(h.entries("call")).toHaveLength(1)
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "an oversized body is refused before it is read",
    async () => {
      const h = harness({ turns: [[{ call: { remote: "read", args: { value: "a" }, as: "first" } }]] })
      try {
        await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools: [tool("read")] })
        const bridge = h.bridge()!
        // The declared length alone is already over the ceiling.
        const refused = await raw({
          url: bridge.url,
          headers: { host: new URL(bridge.url).host, authorization: `Bearer ${bridge.token}` },
          body: `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read","arguments":{"value":"${"a".repeat(16 * 1024 * 1024)}"}}}`,
        })
        // Refused before parsing: either the documented 413, or a reset while
        // the oversized body was still streaming. Both are a refusal, and no
        // call may be recorded for it.
        expect([413, 0]).toContain(refused.status)
        // Only the cohort call from the prompt ran.
        expect(h.entries("call")).toHaveLength(1)
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "a chunked upload past the streamed ceiling is refused by the count, not a header",
    async () => {
      const h = harness({ turns: [[{ call: { remote: "read", args: { value: "a" }, as: "first" } }]] })
      try {
        await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools: [tool("read")] })
        const bridge = h.bridge()!
        // No `content-length` at all: only the bytes that actually arrive can
        // stop this body (Oracle re-check 1 #10).
        const padding = "a".repeat(16 * 1024 * 1024 + 64 * 1024)
        const refused = await raw({
          url: bridge.url,
          headers: { host: new URL(bridge.url).host, authorization: `Bearer ${bridge.token}` },
          body: `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read","arguments":{"value":"${padding}"}}}`,
          chunked: true,
          chunkSize: 256 * 1024,
        })
        expect(refused.status).toBe(413)
        expect(refused.text).toContain("too large")
        // Only the cohort call from the prompt ran.
        expect(h.entries("call")).toHaveLength(1)
      } finally {
        await h.dispose()
      }
    },
    60_000,
  )

  test(
    "a parked request survives past Bun's ten-second idle deadline",
    async () => {
      const h = harness({
        turns: [[{ call: { remote: "read", args: { value: "a" }, as: "first" } }, { text: "after" }]],
      })
      try {
        const tools = [tool("read")]
        const first = await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools })
        const calls = toolCalls(first)
        expect(calls).toHaveLength(1)

        // No bytes are written while OpenCode is still deciding. A default Bun
        // idle deadline would cut the request here (Oracle review 4, Blocker 1).
        await new Promise((resolve) => setTimeout(resolve, 11_000))
        expect(h.events.filter((event) => event.event === "bridge.request.lost")).toHaveLength(0)
        expect(h.entries("lost")).toHaveLength(0)

        const second = await drive(h, {
          sessionID: "s1",
          prompt: withToolResult(userPrompt("go"), {
            toolCallId: calls[0]!.toolCallId,
            toolName: "read",
            text: "the result",
          }),
          tools,
        })
        expect(text(second)).toBe("after")
        const result = h.entries("result")[0]!
        expect(result.isError).toBe(false)
        expect(JSON.stringify(result.result)).toContain("the result")
      } finally {
        await h.dispose()
      }
    },
    45_000,
  )
})
