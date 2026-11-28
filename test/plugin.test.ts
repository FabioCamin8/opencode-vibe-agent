// The plugin entry (SPEC §3): provider registration, the language-model hook,
// the kind header, the error flag, retries off, and cleanup on dispose.
//
// The catalog cache is seeded so no discovery (and therefore no Vibe process)
// runs: this suite is pure hook wiring.

import { describe, expect, test } from "bun:test"
import plugin from "../src/plugin.ts"
import { KIND_HEADER, PACKAGE_NAME, PROVIDER_ID, PROVIDER_PACKAGE, STORAGE_CATALOG } from "../src/config.ts"
import { MemoryStorage } from "./lib/harness.ts"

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
}

function stub(): Stub {
  const storage = new MemoryStorage()
  storage.values.set(STORAGE_CATALOG, {
    models: [
      { id: "devstral-small", name: "Devstral Small", thinking: ["low", "high"] },
      { id: "mistral-large", name: "Mistral Large", thinking: [] },
    ],
    fetched: Date.now(),
  })
  const hooks: Hook[] = []
  const added: Stub["added"] = []
  const state = { reloads: 0 }
  const context: Record<string, unknown> = {
    options: {},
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
      subscribe: async function* (options: { signal: AbortSignal }) {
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
    // Nothing was spawned, so cleanup must simply resolve.
    await cleanup?.()
    await cleanup?.()
  })
})
