// The plugin surface (SPEC §3, §9.6): the header handoff, the ingress binding,
// the retry veto and the model's own refusal of an unbound request.
//
// The host is faked at the narrowest point: the `model.request` hook reads the
// session, its location and the agent, so that is all the context exposes.

import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { AGENT_HEADER, KIND_HEADER, SESSION_HEADER } from "../src/config.ts"
import { modelRequest, vetRetry, type ModelRequestEvent } from "../src/plugin.ts"
import { VibeLanguageModel, readThinking, type Binding } from "../src/model/language-model.ts"
import { harness, parts, text, userPrompt, waitFor } from "./lib/harness.ts"

interface HostOptions {
  readonly location?: string
  readonly workspaceID?: string
  readonly sessionWorkspaceID?: string
  readonly sessionFails?: boolean
  readonly agentFails?: boolean
}

/** The parts of `Plugin.Context` the handoff reads. */
interface Host {
  readonly ctx: Plugin.Context
  readonly turns: { bind: (sessionID: string, binding: { location: string; agent: string }) => void; unbind: (sessionID: string) => void }
  readonly bound: Array<{ sessionID: string; location: string }>
  readonly unbound: string[]
}

function host(options: HostOptions = {}): Host {
  const bound: Array<{ sessionID: string; location: string }> = []
  const unbound: string[] = []
  const ctx = {
    location: { workspaceID: options.workspaceID ?? "ws-1" },
    session: {
      get: () =>
        Effect.sync(() => {
          if (options.sessionFails) throw new Error("no such session")
          return {
            location: {
              directory: options.location ?? process.cwd(),
              ...(options.sessionWorkspaceID === undefined
                ? {}
                : { workspaceID: options.sessionWorkspaceID }),
            },
          }
        }),
    },
    agent: {
      get: () =>
        Effect.sync(() => {
          if (options.agentFails) throw new Error("no such agent")
          return { id: "build" }
        }),
    },
  } as unknown as Plugin.Context
  const turns = {
    bind: (sessionID: string, binding: { location: string }) => bound.push({ sessionID, location: binding.location }),
    unbind: (sessionID: string) => unbound.push(sessionID),
  }
  return { ctx, turns, bound, unbound }
}

function event(overrides: Partial<ModelRequestEvent> = {}): ModelRequestEvent {
  return {
    sessionID: "session-1",
    agent: "build",
    kind: "primary",
    headers: {},
    ...overrides,
  }
}

describe("the model.request handoff", () => {
  test("kind and agent travel as provider-scoped headers", async () => {
    const h = host()
    const request = event({ kind: "title", agent: "plan" })
    await Effect.runPromise(modelRequest(h.ctx, new Map<string, Binding>(), h.turns)(request))
    expect(request.headers).toEqual({ [KIND_HEADER]: "title", [AGENT_HEADER]: "plan" })
  })

  test("a bound session records its canonical location", async () => {
    const h = host({ location: process.cwd() })
    const bindings = new Map<string, Binding>()
    const request = event()
    await Effect.runPromise(modelRequest(h.ctx, bindings, h.turns)(request))
    expect(request.headers[KIND_HEADER]).toBe("primary")
    expect(request.headers[AGENT_HEADER]).toBe("build")
    expect(bindings.get("session-1")).toEqual({ kind: "bound", location: process.cwd(), agent: "build" })
    expect(h.bound).toEqual([{ sessionID: "session-1", location: process.cwd() }])
  })

  test("a missing location is a recorded refusal, and the session is unbound", async () => {
    const h = host({ location: "" })
    const bindings = new Map<string, Binding>()
    await Effect.runPromise(modelRequest(h.ctx, bindings, h.turns)(event()))
    const binding = bindings.get("session-1")!
    expect(binding.kind).toBe("refused")
    if (binding.kind === "refused") expect(binding.reason).toContain("not an existing local directory")
    expect(h.bound).toEqual([])
    expect(h.unbound).toEqual(["session-1"])
  })

  test("a relative or non-existent location is refused", async () => {
    for (const location of ["relative/dir", "C:/no/such/directory/at/all"]) {
      const h = host({ location })
      const bindings = new Map<string, Binding>()
      await Effect.runPromise(modelRequest(h.ctx, bindings, h.turns)(event()))
      expect(bindings.get("session-1")!.kind).toBe("refused")
    }
  })

  test("another workspace is refused as ambiguous", async () => {
    const h = host({ workspaceID: "ws-1", sessionWorkspaceID: "ws-2" })
    const bindings = new Map<string, Binding>()
    await Effect.runPromise(modelRequest(h.ctx, bindings, h.turns)(event()))
    const binding = bindings.get("session-1")!
    expect(binding.kind).toBe("refused")
    if (binding.kind === "refused") expect(binding.reason).toContain("another workspace")
  })

  test("a session read that fails is a refusal, not a crash", async () => {
    const h = host({ sessionFails: true })
    const bindings = new Map<string, Binding>()
    await Effect.runPromise(modelRequest(h.ctx, bindings, h.turns)(event()))
    const binding = bindings.get("session-1")!
    expect(binding.kind).toBe("refused")
    if (binding.kind === "refused") expect(binding.reason).toContain("binding failed")
    expect(h.unbound).toEqual(["session-1"])
  })

  test("an unknown agent is a refusal", async () => {
    const h = host({ agentFails: true })
    const bindings = new Map<string, Binding>()
    await Effect.runPromise(modelRequest(h.ctx, bindings, h.turns)(event()))
    const binding = bindings.get("session-1")!
    expect(binding.kind).toBe("refused")
    if (binding.kind === "refused") expect(binding.reason).toContain("binding failed")
    expect(h.unbound).toEqual(["session-1"])
  })
})

describe("the retry veto", () => {
  test("a Vibe turn is never replayed", async () => {
    const event: { decision: { retry: boolean; delay?: number } } = { decision: { retry: true, delay: 250 } }
    await Effect.runPromise(vetRetry()(event))
    expect(event.decision).toEqual({ retry: false })
  })
})

describe("the model's ingress", () => {
  const allowed = (
    binding: (sessionID: string) => Binding | undefined,
    h: ReturnType<typeof harness>,
    modelID = "test-model",
  ) => new VibeLanguageModel(modelID, { turns: h.turns, binding })

  async function collect(stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> {
    const list: LanguageModelV3StreamPart[] = []
    const reader = stream.getReader()
    for (;;) {
      const next = await reader.read()
      if (next.done) return list
      list.push(next.value)
    }
  }

  const prompt: LanguageModelV3Prompt = userPrompt("hello")

  function headers(overrides: Record<string, string> = {}): Record<string, string> {
    return {
      [SESSION_HEADER]: "session-1",
      [KIND_HEADER]: "primary",
      [AGENT_HEADER]: "build",
      ...overrides,
    }
  }

  test("an unbound request fails closed without a child", async () => {
    const h = harness({ turns: [[{ text: "never" }]] })
    const model = allowed(() => undefined, h)
    const list = await collect((await model.doStream({ prompt, headers: headers() })).stream)
    expect(parts(list, "error")[0]?.error).toBeInstanceOf(Error)
    expect(String(parts(list, "error")[0]?.error)).toContain("no bound session location")
    expect(h.log()).toEqual([])
    await h.dispose()
  })

  test("every missing header is refused", async () => {
    const h = harness({ turns: [[{ text: "never" }]] })
    const model = allowed(() => ({ kind: "bound", location: h.cwd, agent: "build" }), h)
    const cases: Array<Record<string, string>> = [
      { [KIND_HEADER]: "primary", [AGENT_HEADER]: "build" },
      { [SESSION_HEADER]: "session-1", [AGENT_HEADER]: "build" },
      { [SESSION_HEADER]: "session-1", [KIND_HEADER]: "primary" },
      { [SESSION_HEADER]: "session-1", [KIND_HEADER]: "nonsense", [AGENT_HEADER]: "build" },
    ]
    for (const header of cases) {
      const list = await collect((await model.doStream({ prompt, headers: header })).stream)
      expect(parts(list, "error").length).toBe(1)
      expect(parts(list, "finish").length).toBe(1)
    }
    expect(h.log()).toEqual([])
    await h.dispose()
  })

  test("an agent that disagrees with the binding is refused", async () => {
    const h = harness({ turns: [[{ text: "never" }]] })
    const model = allowed(() => ({ kind: "bound", location: h.cwd, agent: "plan" }), h)
    const list = await collect((await model.doStream({ prompt, headers: headers() })).stream)
    expect(String(parts(list, "error")[0]?.error)).toContain("bound to plan")
    expect(h.log()).toEqual([])
    await h.dispose()
  })

  test("a recorded refusal is reported verbatim", async () => {
    const h = harness({ turns: [[{ text: "never" }]] })
    const model = allowed(() => ({ kind: "refused", reason: "vibe-agent: refused for a test" }), h)
    const list = await collect((await model.doStream({ prompt, headers: headers() })).stream)
    expect(String(parts(list, "error")[0]?.error)).toContain("refused for a test")
    await h.dispose()
  })

  test("a bound request streams the turn, with the model and mode selected", async () => {
    const h = harness({
      turns: [[{ text: "hi there" }]],
      models: [{ id: "test-model", name: "Test", thinking: ["low", "high"] }],
    })
    const model = allowed(() => ({ kind: "bound", location: h.cwd, agent: "build" }), h)
    const list = await collect(
      (
        await model.doStream({
          prompt,
          headers: headers(),
          providerOptions: { "vibe-agent": { thinking: "high" } },
        })
      ).stream,
    )
    expect(text(list)).toBe("hi there")
    expect(parts(list, "stream-start").length).toBe(1)
    const config = h.entries("config").map((entry) => [String(entry.configId), String(entry.value)])
    expect(config).toContainEqual(["thinking", "high"])
    // Always explicit, whatever the profile defaulted to.
    expect(config).toContainEqual(["mode", "ask"])
    await h.dispose()
  })

  test("cancelling the stream kills the child", async () => {
    const h = harness({ turns: [[{ afterMs: 60_000 }]], onCancel: "hang" })
    const model = allowed(() => ({ kind: "bound", location: h.cwd, agent: "build" }), h)
    const result = await model.doStream({ prompt, headers: headers() })
    const reader = result.stream.getReader()
    void reader.read()
    // Wait until the child is actually mid-prompt: the kill below is what ends it.
    await waitFor(() => (h.entries("recv").some((entry) => entry.method === "session/prompt") ? true : undefined))
    const { running } = await import("../src/runtime/process.ts")
    expect(running()).toBeGreaterThan(0)
    await reader.cancel()
    await waitFor(() => (running() === 0 ? true : undefined))
    await h.dispose()
  })
})

describe("the thinking option", () => {
  test("only a non-empty string is a level", () => {
    expect(readThinking({ thinking: "high" })).toBe("high")
    expect(readThinking({ thinking: "" })).toBeUndefined()
    expect(readThinking({ thinking: 3 })).toBeUndefined()
    expect(readThinking(undefined)).toBeUndefined()
  })
})
