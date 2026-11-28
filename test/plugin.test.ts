// The plugin surface (SPEC §3, §9.6): the header handoff, the per-request
// correlation id and its pinned value, the retry veto and the model's own refusal
// of an unbound request.
//
// The host is faked at the narrowest point: the `model.request` hook reads the
// session, its location and the agent at that location, so that is all the context
// exposes. The agent's rule list is present in the fake answer and gone from the
// code path: OpenCode's own assertion decides every effect (SPEC §9.5). The host's
// own location and project root are present too, because the binding requires the
// two locations to be the same canonical directory and carries the root.

import { describe, expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { AGENT_HEADER, KIND_HEADER, PROVIDER_ID, REQUEST_HEADER, SESSION_HEADER } from "../src/config.ts"
import { bindSession, modelRequest, vetRetry, type ModelRequestEvent } from "../src/plugin.ts"
import { VibeLanguageModel, readThinking, type Binding, type Pending } from "../src/model/language-model.ts"
import type { TurnBinding } from "../src/acp/turn.ts"
import { harness, parts, text, userPrompt, waitFor } from "./lib/harness.ts"

/** A rule list as the host publishes it; the plugin must not read it. */
const RULES = [
  { action: "read", resource: "**", effect: "ask" },
  { action: "edit", resource: "**", effect: "allow" },
]

interface HostOptions {
  /** The host's own location directory; defaults to `process.cwd()`. */
  readonly location?: string
  /** The session's location directory; defaults to the host's. */
  readonly sessionLocation?: string
  /** The project root the host reports; defaults to the location. */
  readonly projectRoot?: string
  /** `null` omits the id entirely, which is what "unknown" looks like. */
  readonly workspaceID?: string | null
  readonly sessionWorkspaceID?: string | null
  readonly sessionFails?: boolean
  readonly agentFails?: boolean
}

interface Host {
  readonly ctx: Plugin.Context
}

function host(options: HostOptions = {}): Host {
  const location = options.location ?? process.cwd()
  const workspace = (value: string | null | undefined) =>
    value === null ? {} : { workspaceID: value ?? "ws-1" }
  const ctx = {
    location: {
      directory: location,
      project: {
        id: "prj-1",
        directory: options.projectRoot ?? location,
        canonical: options.projectRoot ?? location,
      },
      ...workspace(options.workspaceID),
    },
    session: {
      get: () =>
        Effect.sync(() => {
          if (options.sessionFails) throw new Error("no such session")
          return {
            location: {
              directory: options.sessionLocation ?? location,
              ...workspace(options.sessionWorkspaceID),
            },
          }
        }),
    },
    agent: {
      get: () =>
        Effect.sync(() => {
          if (options.agentFails) throw new Error("no such agent")
          return {
            location: { directory: location },
            data: { id: "build", permissions: RULES },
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

/** The canonical form of a path, as the plugin computes it. */
function canonical(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    return realpathSync(path)
  }
}

const canonicalCwd = (): string => canonical(process.cwd())

/** The one handoff a single-request test recorded. */
function only(pending: Map<string, Pending>): Pending {
  expect(pending.size).toBe(1)
  return [...pending.values()][0]!
}

describe("the model.request handoff", () => {
  test("kind, agent and a per-request id travel as provider-scoped headers", async () => {
    const pending = new Map<string, Pending>()
    const request = event({ kind: "title", agent: "plan" })
    await Effect.runPromise(modelRequest(host().ctx, pending)(request))
    expect(request.headers[KIND_HEADER]).toBe("title")
    expect(request.headers[AGENT_HEADER]).toBe("plan")
    const id = request.headers[REQUEST_HEADER]
    expect(typeof id).toBe("string")
    expect(id!.length).toBeGreaterThan(0)
    expect(only(pending)).toEqual({
      sessionID: "session-1",
      binding: {
        kind: "bound",
        binding: {
          sessionID: "session-1",
          provider: PROVIDER_ID,
          kind: "title",
          agent: "plan",
          location: canonicalCwd(),
          root: canonicalCwd(),
        },
      },
    })
  })

  test("a bound session pins session, provider, kind, agent and canonical location", async () => {
    const pending = new Map<string, Pending>()
    const request = event()
    await Effect.runPromise(modelRequest(host().ctx, pending)(request))
    expect(pending.get(request.headers[REQUEST_HEADER]!)).toEqual({
      sessionID: "session-1",
      binding: {
        kind: "bound",
        binding: {
          sessionID: "session-1",
          provider: PROVIDER_ID,
          kind: "primary",
          agent: "build",
          location: canonicalCwd(),
          root: canonicalCwd(),
        },
      },
    })
  })

  test("each request gets its own id, so one session's requests never share a binding", async () => {
    const pending = new Map<string, Pending>()
    const first = event({ kind: "primary" })
    const second = event({ kind: "title", agent: "plan" })
    await Effect.runPromise(modelRequest(host().ctx, pending)(first))
    await Effect.runPromise(modelRequest(host().ctx, pending)(second))
    expect(first.headers[REQUEST_HEADER]).not.toBe(second.headers[REQUEST_HEADER])
    expect(pending.size).toBe(2)
    // Both carry their own kind, and the first is untouched by the second.
    expect(pending.get(first.headers[REQUEST_HEADER]!)!.binding).toMatchObject({
      kind: "bound",
      binding: { kind: "primary", agent: "build" },
    })
    expect(pending.get(second.headers[REQUEST_HEADER]!)!.binding).toMatchObject({
      kind: "bound",
      binding: { kind: "title", agent: "plan" },
    })
  })

  test("a missing location is a recorded refusal", async () => {
    const pending = new Map<string, Pending>()
    await Effect.runPromise(modelRequest(host({ location: "" }).ctx, pending)(event()))
    const binding = only(pending).binding
    expect(binding.kind).toBe("refused")
    if (binding.kind === "refused") expect(binding.reason).toContain("not an existing local directory")
  })

  test("a relative or non-existent location is refused", async () => {
    for (const location of ["relative/dir", "C:/no/such/directory/at/all"]) {
      const pending = new Map<string, Pending>()
      await Effect.runPromise(modelRequest(host({ location }).ctx, pending)(event()))
      expect(only(pending).binding.kind).toBe("refused")
    }
  })

  test("another workspace is refused", async () => {
    const pending = new Map<string, Pending>()
    await Effect.runPromise(
      modelRequest(host({ workspaceID: "ws-1", sessionWorkspaceID: "ws-2" }).ctx, pending)(event()),
    )
    const binding = only(pending).binding
    expect(binding.kind).toBe("refused")
    if (binding.kind === "refused") expect(binding.reason).toContain("another workspace")
  })

  test("a half-known workspace identity is ambiguous, and refused on either side", async () => {
    for (const options of [{ workspaceID: null }, { sessionWorkspaceID: null }] as HostOptions[]) {
      const pending = new Map<string, Pending>()
      await Effect.runPromise(modelRequest(host(options).ctx, pending)(event()))
      const binding = only(pending).binding
      expect(binding.kind).toBe("refused")
      if (binding.kind === "refused") expect(binding.reason).toContain("ambiguous")
    }
  })

  test("a session in another directory is refused, whatever the workspace says", async () => {
    const pending = new Map<string, Pending>()
    await Effect.runPromise(modelRequest(host({ sessionLocation: tmpdir() }).ctx, pending)(event()))
    const binding = only(pending).binding
    expect(binding.kind).toBe("refused")
    if (binding.kind === "refused") expect(binding.reason).toContain("is not the location this plugin runs in")
  })

  test("the same directory reached by another spelling is admitted", async () => {
    // Canonical equality, not string equality: the host may spell a path with a
    // trailing separator or a `.` segment.
    const pending = new Map<string, Pending>()
    await Effect.runPromise(modelRequest(host({ sessionLocation: join(process.cwd(), ".") }).ctx, pending)(event()))
    expect(only(pending).binding.kind).toBe("bound")
  })

  test("the host's project root travels with the binding", async () => {
    const pending = new Map<string, Pending>()
    const root = dirname(process.cwd())
    await Effect.runPromise(modelRequest(host({ projectRoot: root }).ctx, pending)(event()))
    const binding = only(pending).binding
    expect(binding.kind).toBe("bound")
    if (binding.kind === "bound") {
      expect(binding.binding.root).toBe(canonical(root))
      // The location stays the session's own directory: the root only widens the
      // internal/external boundary (permission.ts).
      expect(binding.binding.location).toBe(canonicalCwd())
    }
  })

  test("a session read that fails is a refusal, not a crash", async () => {
    const pending = new Map<string, Pending>()
    await Effect.runPromise(modelRequest(host({ sessionFails: true }).ctx, pending)(event()))
    const binding = only(pending).binding
    expect(binding.kind).toBe("refused")
    if (binding.kind === "refused") expect(binding.reason).toContain("binding failed")
  })

  test("an unknown agent is a refusal", async () => {
    const pending = new Map<string, Pending>()
    await Effect.runPromise(modelRequest(host({ agentFails: true }).ctx, pending)(event()))
    const binding = only(pending).binding
    expect(binding.kind).toBe("refused")
    if (binding.kind === "refused") expect(binding.reason).toContain("binding failed")
  })

  test("an unknown request kind is refused before anything else", async () => {
    const pending = new Map<string, Pending>()
    const request = event({ kind: "nonsense" })
    await Effect.runPromise(modelRequest(host().ctx, pending)(request))
    const binding = pending.get(request.headers[REQUEST_HEADER]!)!.binding
    expect(binding.kind).toBe("refused")
    if (binding.kind === "refused") expect(binding.reason).toContain("not one this plugin serves")
  })

  test("the agent's rule list is not read, so an ask rule binds like an allow rule", async () => {
    // RULES asks for `read`; a rule scan would refuse this binding. OpenCode's own
    // assertion decides the effect at request time instead (SPEC §9.5).
    const binding = await Effect.runPromise(
      bindSession(host().ctx, "session-1", "build", "primary"),
    )
    expect(binding.kind).toBe("bound")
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

  /**
   * The handoffs a test records, keyed by correlation id and consumed exactly
   * once, exactly as the plugin wires them.
   */
  class Handoffs {
    private readonly pending = new Map<string, Pending>()
    private counter = 0
    add(binding: Binding, sessionID = "session-1"): string {
      const id = `request-${++this.counter}`
      this.pending.set(id, { sessionID, binding })
      return id
    }
    readonly consume = (id: string): Pending | undefined => {
      const found = this.pending.get(id)
      this.pending.delete(id)
      return found
    }
    get left(): number {
      return this.pending.size
    }
  }

  function model(handoffs: Handoffs, h: ReturnType<typeof harness>) {
    return new VibeLanguageModel("test-model", { turns: h.turns, consume: handoffs.consume })
  }

  function boundTo(sessionID = "session-1", overrides: Partial<TurnBinding> = {}): Binding {
    return {
      kind: "bound",
      binding: {
        sessionID,
        provider: PROVIDER_ID,
        kind: "primary",
        agent: "build",
        location: process.cwd(),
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
    const handoffs = new Handoffs()
    handoffs.add(boundTo())
    const instance = model(handoffs, h)
    const list = await collect(
      (await instance.doStream({ prompt, headers: headers({ [REQUEST_HEADER]: "never-issued" }) })).stream,
    )
    expect(parts(list, "error")[0]?.error).toBeInstanceOf(Error)
    expect(String(parts(list, "error")[0]?.error)).toContain("no binding")
    expect(h.log()).toEqual([])
    await h.dispose()
  })

  test("every missing header is refused", async () => {
    const h = harness({ turns: [[{ text: "never" }]] })
    const handoffs = new Handoffs()
    const id = handoffs.add(boundTo())
    const instance = model(handoffs, h)
    const cases: Array<Record<string, string>> = [
      { [KIND_HEADER]: "primary", [AGENT_HEADER]: "build", [REQUEST_HEADER]: id },
      { [SESSION_HEADER]: "session-1", [AGENT_HEADER]: "build", [REQUEST_HEADER]: id },
      { [SESSION_HEADER]: "session-1", [KIND_HEADER]: "primary", [REQUEST_HEADER]: id },
      { [SESSION_HEADER]: "session-1", [KIND_HEADER]: "primary", [AGENT_HEADER]: "build" },
      { [SESSION_HEADER]: "session-1", [KIND_HEADER]: "nonsense", [AGENT_HEADER]: "build", [REQUEST_HEADER]: id },
    ]
    for (const header of cases) {
      const list = await collect((await instance.doStream({ prompt, headers: header })).stream)
      expect(parts(list, "error").length).toBe(1)
      expect(parts(list, "finish").length).toBe(1)
    }
    expect(h.log()).toEqual([])
    // Nothing was consumed by a refused request.
    expect(handoffs.left).toBe(1)
    await h.dispose()
  })

  test("a correlation id is consumed once, and a second request with it is refused", async () => {
    const h = harness({ turns: [[{ text: "first" }]] })
    const handoffs = new Handoffs()
    const id = handoffs.add(boundTo())
    const instance = model(handoffs, h)
    const first = await collect((await instance.doStream({ prompt, headers: headers({ [REQUEST_HEADER]: id }) })).stream)
    expect(text(first)).toBe("first")
    expect(handoffs.left).toBe(0)
    const second = await collect((await instance.doStream({ prompt, headers: headers({ [REQUEST_HEADER]: id }) })).stream)
    expect(String(parts(second, "error")[0]?.error)).toContain("already consumed")
    expect(h.prompts().length).toBe(1)
    await h.dispose()
  })

  test("a binding that disagrees with the request is refused", async () => {
    const h = harness({ turns: [[{ text: "never" }]] })
    const cases: Array<[Partial<TurnBinding> | undefined, string, string]> = [
      [{ agent: "plan" }, "session-1", "bound to plan"],
      [{ kind: "title" }, "session-1", "bound as title"],
      [{ sessionID: "session-2" }, "session-1", "this session and provider"],
      [{ provider: "someone-else" }, "session-1", "this session and provider"],
      // The handoff was recorded for another session than the one asking.
      [undefined, "session-2", "another OpenCode session"],
    ]
    for (const [overrides, recorded, expected] of cases) {
      const handoffs = new Handoffs()
      const id = handoffs.add(overrides === undefined ? boundTo() : boundTo("session-1", overrides), recorded)
      const instance = model(handoffs, h)
      const list = await collect((await instance.doStream({ prompt, headers: headers({ [REQUEST_HEADER]: id }) })).stream)
      expect(String(parts(list, "error")[0]?.error)).toContain(expected)
    }
    expect(h.log()).toEqual([])
    await h.dispose()
  })

  test("a recorded refusal is reported verbatim", async () => {
    const h = harness({ turns: [[{ text: "never" }]] })
    const handoffs = new Handoffs()
    const id = handoffs.add({ kind: "refused", reason: "vibe-agent: refused for a test" })
    const instance = model(handoffs, h)
    const list = await collect((await instance.doStream({ prompt, headers: headers({ [REQUEST_HEADER]: id }) })).stream)
    expect(String(parts(list, "error")[0]?.error)).toContain("refused for a test")
    await h.dispose()
  })

  test("a bound request streams the turn, with the model and mode selected", async () => {
    const h = harness({
      turns: [[{ text: "hi there" }]],
      models: [{ id: "test-model", name: "Test", thinking: ["low", "high"] }],
    })
    const handoffs = new Handoffs()
    const id = handoffs.add(boundTo())
    const instance = model(handoffs, h)
    const list = await collect(
      (
        await instance.doStream({
          prompt,
          headers: headers({ [REQUEST_HEADER]: id }),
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

  test("overlapping primary and utility requests on one session keep their own kind", async () => {
    const h = harness({
      turns: [[{ text: "answer" }]],
      models: [{ id: "test-model", name: "Test", thinking: ["low", "high"] }],
    })
    const handoffs = new Handoffs()
    const primary = handoffs.add(boundTo())
    const title = handoffs.add(boundTo("session-1", { kind: "title" }))
    const instance = model(handoffs, h)
    // Both requests are issued before either stream is read.
    const primaryStream = await instance.doStream({ prompt, headers: headers({ [REQUEST_HEADER]: primary }) })
    const titleStream = await instance.doStream({
      prompt,
      headers: headers({ [KIND_HEADER]: "title", [REQUEST_HEADER]: title }),
    })
    const [first, second] = await Promise.all([collect(primaryStream.stream), collect(titleStream.stream)])
    // Neither was refused, so neither read the other's binding.
    expect(parts(first, "error").length).toBe(0)
    expect(parts(second, "error").length).toBe(0)
    expect(text(first)).toBe("answer")
    expect(text(second)).toBe("answer")
    // The primary turn got the transcript; the utility turn got the request only.
    const prompts = h.prompts()
    expect(prompts.length).toBe(2)
    expect(prompts.some((value) => value.includes("<opencode-transcript>"))).toBe(true)
    expect(prompts.some((value) => value === "hello")).toBe(true)
    expect(handoffs.left).toBe(0)
    await h.dispose()
  })

  test("cancelling the stream kills the child", async () => {
    const h = harness({ turns: [[{ afterMs: 60_000 }]], onCancel: "hang" })
    const handoffs = new Handoffs()
    const id = handoffs.add(boundTo())
    const instance = model(handoffs, h)
    const result = await instance.doStream({ prompt, headers: headers({ [REQUEST_HEADER]: id }) })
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
