// The plugin surface (SPEC §3, §9.6, §9.5): the header handoff, the ingress
// binding and its pinned value, the interactive-approval refusal, the retry veto
// and the model's own refusal of an unbound request.
//
// The host is faked at the narrowest point: the `model.request` hook reads the
// session, its location, the agent at that location and the agent's rule effects,
// so that is all the context exposes.

import { describe, expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { AGENT_HEADER, KIND_HEADER, PROVIDER_ID, SESSION_HEADER } from "../src/config.ts"
import { NO_INTERACTIVE_APPROVAL, bindSession, modelRequest, vetRetry, type ModelRequestEvent } from "../src/plugin.ts"
import { VibeLanguageModel, readThinking, type Binding } from "../src/model/language-model.ts"
import type { TurnBinding } from "../src/acp/turn.ts"
import { harness, parts, text, userPrompt, waitFor } from "./lib/harness.ts"

/** A rule list as the host publishes it: action, resource and effect. */
const ALLOWING = [
  { action: "read", resource: "**", effect: "allow" },
  { action: "edit", resource: "**", effect: "allow" },
  { action: "bash", resource: "**", effect: "deny" },
]

interface HostOptions {
  readonly location?: string
  /** `null` omits the id entirely, which is what "unknown" looks like. */
  readonly workspaceID?: string | null
  readonly sessionWorkspaceID?: string | null
  readonly sessionFails?: boolean
  readonly agentFails?: boolean
  readonly permissions?: unknown
}

interface Host {
  readonly ctx: Plugin.Context
}

function host(options: HostOptions = {}): Host {
  const location = options.location ?? process.cwd()
  const workspace = (value: string | null | undefined) =>
    value === null ? {} : { workspaceID: value ?? "ws-1" }
  const ctx = {
    location: workspace(options.workspaceID),
    session: {
      get: () =>
        Effect.sync(() => {
          if (options.sessionFails) throw new Error("no such session")
          return { location: { directory: location, ...workspace(options.sessionWorkspaceID) } }
        }),
    },
    agent: {
      get: () =>
        Effect.sync(() => {
          if (options.agentFails) throw new Error("no such agent")
          return {
            location: { directory: location },
            data: {
              id: "build",
              permissions: options.permissions === undefined ? ALLOWING : options.permissions,
            },
          }
        }),
    },
  } as unknown as Plugin.Context
  return { ctx }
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

const canonicalCwd = (): string => {
  const cwd = process.cwd()
  try {
    return realpathSync.native(cwd)
  } catch {
    return cwd
  }
}

describe("the model.request handoff", () => {
  test("kind and agent travel as provider-scoped headers", async () => {
    const bindings = new Map<string, Binding>()
    const request = event({ kind: "title", agent: "plan" })
    await Effect.runPromise(modelRequest(host().ctx, bindings)(request))
    expect(request.headers).toEqual({ [KIND_HEADER]: "title", [AGENT_HEADER]: "plan" })
  })

  test("a bound session pins session, provider, kind, agent and canonical location", async () => {
    const bindings = new Map<string, Binding>()
    const request = event()
    await Effect.runPromise(modelRequest(host().ctx, bindings)(request))
    expect(request.headers[KIND_HEADER]).toBe("primary")
    expect(request.headers[AGENT_HEADER]).toBe("build")
    expect(bindings.get("session-1")).toEqual({
      kind: "bound",
      binding: {
        sessionID: "session-1",
        provider: PROVIDER_ID,
        kind: "primary",
        agent: "build",
        location: canonicalCwd(),
      },
    })
  })

  test("a later request replaces the map entry, never an earlier binding object", async () => {
    const bindings = new Map<string, Binding>()
    const first = event()
    await Effect.runPromise(modelRequest(host().ctx, bindings)(first))
    const pinned = bindings.get("session-1")!
    const second = event({ agent: "plan" })
    await Effect.runPromise(modelRequest(host().ctx, bindings)(second))
    expect(bindings.get("session-1")).not.toEqual(pinned)
    // The object a running turn holds is unchanged.
    expect(pinned).toEqual({
      kind: "bound",
      binding: {
        sessionID: "session-1",
        provider: PROVIDER_ID,
        kind: "primary",
        agent: "build",
        location: canonicalCwd(),
      },
    })
  })

  test("a missing location is a recorded refusal", async () => {
    const bindings = new Map<string, Binding>()
    await Effect.runPromise(modelRequest(host({ location: "" }).ctx, bindings)(event()))
    const binding = bindings.get("session-1")!
    expect(binding.kind).toBe("refused")
    if (binding.kind === "refused") expect(binding.reason).toContain("not an existing local directory")
  })

  test("a relative or non-existent location is refused", async () => {
    for (const location of ["relative/dir", "C:/no/such/directory/at/all"]) {
      const bindings = new Map<string, Binding>()
      await Effect.runPromise(modelRequest(host({ location }).ctx, bindings)(event()))
      expect(bindings.get("session-1")!.kind).toBe("refused")
    }
  })

  test("another workspace is refused", async () => {
    const bindings = new Map<string, Binding>()
    await Effect.runPromise(
      modelRequest(host({ workspaceID: "ws-1", sessionWorkspaceID: "ws-2" }).ctx, bindings)(event()),
    )
    const binding = bindings.get("session-1")!
    expect(binding.kind).toBe("refused")
    if (binding.kind === "refused") expect(binding.reason).toContain("another workspace")
  })

  test("a half-known workspace identity is ambiguous, and refused on either side", async () => {
    for (const options of [{ workspaceID: null }, { sessionWorkspaceID: null }] as HostOptions[]) {
      const bindings = new Map<string, Binding>()
      await Effect.runPromise(modelRequest(host(options).ctx, bindings)(event()))
      const binding = bindings.get("session-1")!
      expect(binding.kind).toBe("refused")
      if (binding.kind === "refused") expect(binding.reason).toContain("ambiguous")
    }
  })

  test("a session read that fails is a refusal, not a crash", async () => {
    const bindings = new Map<string, Binding>()
    await Effect.runPromise(modelRequest(host({ sessionFails: true }).ctx, bindings)(event()))
    const binding = bindings.get("session-1")!
    expect(binding.kind).toBe("refused")
    if (binding.kind === "refused") expect(binding.reason).toContain("binding failed")
  })

  test("an unknown agent is a refusal", async () => {
    const bindings = new Map<string, Binding>()
    await Effect.runPromise(modelRequest(host({ agentFails: true }).ctx, bindings)(event()))
    const binding = bindings.get("session-1")!
    expect(binding.kind).toBe("refused")
    if (binding.kind === "refused") expect(binding.reason).toContain("binding failed")
  })

  test("an unknown request kind is refused before anything else", async () => {
    const bindings = new Map<string, Binding>()
    await Effect.runPromise(modelRequest(host().ctx, bindings)(event({ kind: "nonsense" })))
    const binding = bindings.get("session-1")!
    expect(binding.kind).toBe("refused")
    if (binding.kind === "refused") expect(binding.reason).toContain("not one this plugin serves")
  })
})

describe("the interactive-approval refusal (B2)", () => {
  test("a rule that asks for an asserted action refuses the binding", async () => {
    for (const action of ["read", "edit", "external_directory"]) {
      const permissions = [
        { action: "edit", resource: "**", effect: "allow" },
        { action, resource: "src/**", effect: "ask" },
      ]
      const bindings = new Map<string, Binding>()
      await Effect.runPromise(modelRequest(host({ permissions }).ctx, bindings)(event()))
      const binding = bindings.get("session-1")!
      expect(binding.kind).toBe("refused")
      if (binding.kind === "refused") {
        expect(binding.reason).toContain("ask")
        expect(binding.reason).toContain(NO_INTERACTIVE_APPROVAL)
      }
    }
  })

  test("an ask rule for a route this catalogue never asserts does not block the turn", async () => {
    const permissions = [
      ...ALLOWING,
      { action: "bash", resource: "**", effect: "ask" },
    ]
    const bindings = new Map<string, Binding>()
    await Effect.runPromise(modelRequest(host({ permissions }).ctx, bindings)(event()))
    expect(bindings.get("session-1")!.kind).toBe("bound")
  })

  test("a rule list that cannot be read is a refusal, never an assumption", async () => {
    for (const permissions of [null, "allow", [null], [{ action: 3, effect: "ask" }], [{ action: "read", effect: "sometimes" }]]) {
      const binding = await Effect.runPromise(
        bindSession(host({ permissions }).ctx, "session-1", "build", "primary"),
      )
      expect(binding.kind).toBe("refused")
      if (binding.kind === "refused") expect(binding.reason).toContain(NO_INTERACTIVE_APPROVAL)
    }
  })

  test("an allow or a deny outcome is admitted", async () => {
    const cases = [
      ALLOWING,
      [{ action: "read", resource: "**", effect: "deny" }],
      [],
    ]
    for (const permissions of cases) {
      const binding = await Effect.runPromise(
        bindSession(host({ permissions }).ctx, "session-1", "build", "primary"),
      )
      expect(binding.kind).toBe("bound")
    }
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
  const prompt: LanguageModelV3Prompt = userPrompt("hello")

  function model(binding: (sessionID: string) => Binding | undefined, h: ReturnType<typeof harness>) {
    return new VibeLanguageModel("test-model", { turns: h.turns, binding })
  }

  function boundTo(h: ReturnType<typeof harness>, overrides: Partial<TurnBinding> = {}): Binding {
    return {
      kind: "bound",
      binding: {
        sessionID: "session-1",
        provider: PROVIDER_ID,
        kind: "primary",
        agent: "build",
        location: h.cwd,
        ...overrides,
      },
    }
  }

  async function collect(stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> {
    const list: LanguageModelV3StreamPart[] = []
    const reader = stream.getReader()
    for (;;) {
      const next = await reader.read()
      if (next.done) return list
      list.push(next.value)
    }
  }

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
    const instance = model(() => undefined, h)
    const list = await collect((await instance.doStream({ prompt, headers: headers() })).stream)
    expect(parts(list, "error")[0]?.error).toBeInstanceOf(Error)
    expect(String(parts(list, "error")[0]?.error)).toContain("no bound session location")
    expect(h.log()).toEqual([])
    await h.dispose()
  })

  test("every missing header is refused", async () => {
    const h = harness({ turns: [[{ text: "never" }]] })
    const instance = model(() => boundTo(h), h)
    const cases: Array<Record<string, string>> = [
      { [KIND_HEADER]: "primary", [AGENT_HEADER]: "build" },
      { [SESSION_HEADER]: "session-1", [AGENT_HEADER]: "build" },
      { [SESSION_HEADER]: "session-1", [KIND_HEADER]: "primary" },
      { [SESSION_HEADER]: "session-1", [KIND_HEADER]: "nonsense", [AGENT_HEADER]: "build" },
    ]
    for (const header of cases) {
      const list = await collect((await instance.doStream({ prompt, headers: header })).stream)
      expect(parts(list, "error").length).toBe(1)
      expect(parts(list, "finish").length).toBe(1)
    }
    expect(h.log()).toEqual([])
    await h.dispose()
  })

  test("a binding that disagrees with the request is refused", async () => {
    const h = harness({ turns: [[{ text: "never" }]] })
    const cases: Array<[Partial<TurnBinding>, string]> = [
      [{ agent: "plan" }, "bound to plan"],
      [{ kind: "title" }, "bound as title"],
      [{ sessionID: "session-2" }, "this session and provider"],
      [{ provider: "someone-else" }, "this session and provider"],
    ]
    for (const [overrides, expected] of cases) {
      const instance = model(() => boundTo(h, overrides), h)
      const list = await collect((await instance.doStream({ prompt, headers: headers() })).stream)
      expect(String(parts(list, "error")[0]?.error)).toContain(expected)
    }
    expect(h.log()).toEqual([])
    await h.dispose()
  })

  test("a recorded refusal is reported verbatim", async () => {
    const h = harness({ turns: [[{ text: "never" }]] })
    const instance = model(() => ({ kind: "refused", reason: "vibe-agent: refused for a test" }), h)
    const list = await collect((await instance.doStream({ prompt, headers: headers() })).stream)
    expect(String(parts(list, "error")[0]?.error)).toContain("refused for a test")
    await h.dispose()
  })

  test("a refused interactive approval never reaches a child or a prompt", async () => {
    const h = harness({ turns: [[{ text: "never" }]] })
    const instance = model(() => ({ kind: "refused", reason: `vibe-agent: ${NO_INTERACTIVE_APPROVAL}` }), h)
    const list = await collect((await instance.doStream({ prompt, headers: headers() })).stream)
    expect(String(parts(list, "error")[0]?.error)).toContain("interactive approval is not supported in v0.1.0")
    expect(h.log()).toEqual([])
    await h.dispose()
  })

  test("a bound request streams the turn, with the model and mode selected", async () => {
    const h = harness({
      turns: [[{ text: "hi there" }]],
      models: [{ id: "test-model", name: "Test", thinking: ["low", "high"] }],
    })
    const instance = model(() => boundTo(h), h)
    const list = await collect(
      (
        await instance.doStream({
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
    const instance = model(() => boundTo(h), h)
    const result = await instance.doStream({ prompt, headers: headers() })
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
