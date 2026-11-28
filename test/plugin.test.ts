// The plugin entry (SPEC §3): provider registration, the language-model hook,
// the kind header, the error flag, retries off, and cleanup on dispose.
//
// The catalog cache is seeded so no discovery (and therefore no Vibe process)
// runs: those suites are pure hook wiring. The one discovery test seeds nothing
// and drives a real scripted fake instead.

import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../src/plugin.ts"
import { KIND_HEADER, PACKAGE_NAME, PROVIDER_ID, PROVIDER_PACKAGE, STORAGE_CATALOG } from "../src/config.ts"
import { AGENT, MemoryStorage } from "./lib/harness.ts"

interface Hook {
  readonly name: string
  readonly handler: (event: Record<string, unknown>) => void
  readonly filter?: Record<string, unknown>
}

interface Stub {
  readonly context: Record<string, unknown>
  readonly hooks: Hook[]
  readonly added: Array<{ info: Record<string, unknown>; models: Array<Record<string, unknown>> }>
  readonly reloads: number
  readonly storage: MemoryStorage
  /** The event types setup subscribed to, if it subscribed at all. */
  readonly subscribed: string[] | undefined
}

interface StubInput {
  /** Seed a fresh catalog cache, so setup starts no discovery. Default true. */
  readonly cached?: boolean
  readonly options?: Record<string, unknown>
}

function stub(input: StubInput = {}): Stub {
  const storage = new MemoryStorage()
  if (input.cached !== false) {
    storage.values.set(STORAGE_CATALOG, {
      models: [
        { id: "devstral-small", name: "Devstral Small", thinking: ["low", "high"] },
        { id: "mistral-large", name: "Mistral Large", thinking: [] },
      ],
      fetched: Date.now(),
    })
  }
  const hooks: Hook[] = []
  const added: Stub["added"] = []
  const state = { reloads: 0, subscribed: undefined as string[] | undefined }
  const context: Record<string, unknown> = {
    options: { ...(input.options ?? {}) },
    location: { directory: process.cwd() },
    storage,
    provider: {
      transform: async (fn: (editor: unknown) => void) => {
        fn({ add: (entry: (typeof added)[number]) => added.push(entry) })
      },
      reload: async () => {
        state.reloads++
      },
    },
    aisdk: {
      hook: async (name: string, handler: Hook["handler"], filter?: Record<string, unknown>) => {
        hooks.push({ name: `aisdk:${name}`, handler, ...(filter ? { filter } : {}) })
      },
    },
    session: {
      hook: async (name: string, handler: Hook["handler"], filter?: Record<string, unknown>) => {
        hooks.push({ name: `session:${name}`, handler, ...(filter ? { filter } : {}) })
      },
    },
    event: {
      subscribe: async function* (options: { signal: AbortSignal; types?: string[] }) {
        state.subscribed = options.types
        await new Promise<void>((resolve) => options.signal.addEventListener("abort", () => resolve()))
      },
    },
  }
  return {
    context,
    hooks,
    added,
    storage,
    get reloads() {
      return state.reloads
    },
    get subscribed() {
      return state.subscribed
    },
  }
}

describe("plugin", () => {
  test("registers the provider with cached, dynamically discovered models", async () => {
    const s = stub()
    const cleanup = await plugin.setup(s.context as never)
    try {
      expect(plugin.id).toBe("opencode.vibe-agent")
      expect(s.added).toHaveLength(1)
      const provider = s.added[0]!
      expect(provider.info.package).toBe(PROVIDER_PACKAGE)
      expect(provider.info.name).toBe("Vibe Agent")
      expect(provider.models.map((model) => model.id)).toEqual(["devstral-small", "mistral-large"])
      // Variants are the advertised thinking levels, in Vibe's order.
      expect((provider.models[0]!.variants as Array<{ id: string; settings: { thinking: string } }>).map((variant) => variant.id)).toEqual([
        "low",
        "high",
      ])
      // Text only: attachments are not forwarded and their content never
      // reaches the model (SPEC §5, §8; Major 12).
      const capabilities = provider.models[0]!.capabilities as { input: string[]; output: string[]; tools: boolean }
      expect(capabilities.input).toEqual(["text"])
      expect(capabilities.output).toEqual(["text"])
      expect(capabilities.tools).toBe(true)
      expect(s.reloads).toBe(0)
    } finally {
      await cleanup?.()
    }
  })

  test("hooks: language model, kind header, error flag, retries off", async () => {
    const s = stub()
    const cleanup = await plugin.setup(s.context as never)
    try {
      const byName = (name: string) => s.hooks.find((hook) => hook.name === name)!
      for (const hook of s.hooks) {
        if (hook.name.startsWith("session:") || hook.name.startsWith("aisdk:")) {
          expect(hook.filter).toEqual({ providerID: PROVIDER_ID })
        }
      }

      const sdkEvent: Record<string, unknown> = { package: PACKAGE_NAME }
      byName("aisdk:sdk").handler(sdkEvent)
      const sdk = sdkEvent.sdk as { languageModel: (id: string) => unknown }
      expect(typeof sdk.languageModel).toBe("function")
      expect(sdk.languageModel("devstral-small")).toBeDefined()

      const headers: Record<string, string> = {}
      byName("session:model.request").handler({ headers, kind: "primary" })
      expect(headers[KIND_HEADER]).toBe("primary")
      const utility: Record<string, string> = {}
      byName("session:model.request").handler({ headers: utility, kind: "title" })
      expect(utility[KIND_HEADER]).toBe("title")

      const retry: Record<string, unknown> = {}
      byName("session:retry").handler(retry)
      expect(retry.decision).toEqual({ retry: false })

      const messages = [
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              result: { type: "error", value: { error: { type: "aborted" } } },
            },
            { type: "tool-result", result: { type: "text", value: "fine" } },
          ],
        },
      ]
      byName("session:context").handler({ messages })
      const [errored, ok] = messages[0]!.content as Array<{ providerMetadata?: Record<string, Record<string, unknown>> }>
      expect(errored!.providerMetadata).toEqual({ [PROVIDER_ID]: { toolError: true, toolAborted: true } })
      expect(ok!.providerMetadata).toBeUndefined()
    } finally {
      await cleanup?.()
    }
  })

  test("cleanup stops the event subscription", async () => {
    const s = stub()
    const cleanup = await plugin.setup(s.context as never)
    expect(typeof cleanup).toBe("function")
    // Deletion is the only lifecycle event this adapter owns: the execution
    // stop signals carry no execution id, so they never fence (SPEC �7.8,
    // Oracle re-check 1 #3).
    expect(s.subscribed).toEqual(["session.deleted"])
    // Nothing was spawned, so cleanup must simply resolve.
    await cleanup?.()
    await cleanup?.()
  })

  test(
    "dispose joins a discovery child that is still starting",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "vibe-plugin-discovery-"))
      const scriptPath = join(dir, "script.json")
      const logPath = join(dir, "fake.jsonl")
      writeFileSync(scriptPath, JSON.stringify({ stallInitializeMs: 60_000, turns: [[{ text: "never" }]] }), "utf8")
      writeFileSync(logPath, "", "utf8")
      const restore = isolateDataRoot(dir)
      try {
        const s = stub({
          cached: false,
          options: { binary: process.execPath, args: [AGENT, scriptPath, logPath, dir] },
        })
        const cleanup = await plugin.setup(s.context as never)
        // Setup returns while discovery is still handshaking.
        await waitFor(
          () => (entries(logPath, "recv").some((entry) => entry.method === "initialize") ? true : undefined),
          30_000,
        )

        const started = Date.now()
        await cleanup?.()
        // Teardown closes the starting child and joins the work; it never waits
        // for the stalled handshake (Oracle re-check 1 #6).
        expect(Date.now() - started).toBeLessThan(20_000)
        await waitFor(() => (entries(logPath, "stdin-eof").length > 0 ? true : undefined), 30_000)
        // Nothing was learned, so the cache was never written.
        expect(s.storage.values.get(STORAGE_CATALOG)).toBeUndefined()
        expect(entries(logPath, "session-new")).toHaveLength(0)
      } finally {
        restore()
      }
    },
    90_000,
  )
})

/**
 * Points the plugin's data root at `dir` for the duration of a test; the plugin
 * derives it from the environment on every call.
 */
function isolateDataRoot(dir: string): () => void {
  const names = ["LOCALAPPDATA", "XDG_DATA_HOME", "HOME", "USERPROFILE"] as const
  const saved = new Map(names.map((name) => [name, process.env[name]]))
  for (const name of names) process.env[name] = dir
  return () => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

function entries(path: string, event: string): Array<Record<string, unknown>> {
  let text = ""
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return []
  }
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.ev === event)
}

async function waitFor<T>(probe: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const value = probe()
    if (value !== undefined) return value
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
