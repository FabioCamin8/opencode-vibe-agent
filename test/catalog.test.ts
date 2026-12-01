// Discovery (ARCHITECTURE §3.7; A2).
//
// One throwaway session in an empty directory, with the same launcher every other
// child uses and a contained child. Nothing here infers: the ids, names and
// thinking levels are what Vibe advertises, and no prompt is ever sent.

import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DiscoveryRefused, discover, type CatalogModel } from "../src/catalog.ts"
import { ContainmentError, stopAll } from "../src/runtime/process.ts"
import { AGENT } from "./lib/harness.ts"

const MODELS = [
  { id: "deepseek-v4-1-flash-1017", name: "DeepSeek V4.1 Flash", thinking: ["off", "low", "high", "max"] },
  { id: "zai-glm-5-3-flash", name: "GLM 5.3 Flash", thinking: ["low", "high", "max"] },
]

function fixture(script: unknown): { stateDir: string; args: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "vibe-catalog-"))
  const scriptPath = join(dir, "script.json")
  const logPath = join(dir, "fake.jsonl")
  writeFileSync(scriptPath, JSON.stringify(script), "utf8")
  writeFileSync(logPath, "", "utf8")
  return { stateDir: dir, args: [AGENT, scriptPath, logPath, dir] }
}

function log(stateDir: string): Array<Record<string, unknown>> {
  return readFileSync(join(stateDir, "fake.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

describe("A2 discovery", () => {
  test("it reports the ids, names and thinking levels Vibe advertises", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    const { models: catalog } = await discover({
      binary: process.execPath,
      args: f.args,
      env: process.env,
    })
    expect(catalog.map((model) => model.id)).toEqual(MODELS.map((model) => model.id))
    expect(catalog[0]!.thinking).toEqual(["off", "low", "high", "max"])
    expect(catalog[1]!.name).toBe("GLM 5.3 Flash")
    // The ids are never hardcoded: they came from the fake's advertisement.
    expect(catalog.map((model) => model.id)).not.toContain("test-model")
  })

  test("the levels are discovered through the selector's thought_level category", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id], levelId: "reasoning_effort" })
    const { models: catalog } = await discover({ binary: process.execPath, args: f.args, env: process.env })
    expect(catalog[0]!.thinking).toEqual(["off", "low", "high", "max"])
  })

  test("a model's window comes from the catalogue passed in, and nothing is invented", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    const { models: catalog } = await discover({
      binary: process.execPath,
      args: f.args,
      env: process.env,
      limits: {
        context: (id) => (id === "zai-glm-5-3-flash" ? 1_048_576 : undefined),
        vision: () => undefined,
      },
    })
    expect(catalog.find((model) => model.id === "zai-glm-5-3-flash")?.context).toBe(1_048_576)
    // ACP publishes no window, so a model the catalogue does not establish carries
    // no `context` at all — the provider default is OpenCode's decision, not this one.
    expect(catalog.find((model) => model.id === "deepseek-v4-1-flash-1017")).not.toHaveProperty("context")
  })

  test("it reports what the runtime accepts in a prompt", async () => {
    const plain = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    expect((await discover({ binary: process.execPath, args: plain.args, env: process.env })).image).toBe(false)

    const vision = fixture({ models: MODELS, initialModels: [MODELS[0]!.id], imageCapability: true })
    expect((await discover({ binary: process.execPath, args: vision.args, env: process.env })).image).toBe(true)
  })

  test("no prompt is ever sent", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    await discover({ binary: process.execPath, args: f.args, env: process.env })
    expect(log(f.stateDir).filter((entry) => entry.method === "session/prompt")).toHaveLength(0)
  })

  test("the child is the user's own environment minus MISTRAL_API_KEY", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    await discover({
      binary: process.execPath,
      args: f.args,
      env: { ...process.env, MISTRAL_API_KEY: "synthetic-not-a-real-key", VIBE_HOME: "C:\\users\\home\\.vibe" },
    })
    const raw = readFileSync(join(f.stateDir, "child-env.json"), "utf8")
    const env = JSON.parse(raw) as Record<string, string | null>
    expect(env.MISTRAL_API_KEY).toBeNull()
    // The user's own home is kept: this provider writes no configuration.
    expect(env.VIBE_HOME).toBe("set")
    // Nothing else about the environment is ever recorded.
    expect(Object.keys(env).sort()).toEqual(["MISTRAL_API_KEY", "PATH", "VIBE_HOME"])
  })

  test.skipIf(process.platform !== "win32")("a child that cannot be contained is refused", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    await expect(
      discover({
        binary: process.execPath,
        args: f.args,
        env: process.env,
        seam: { contain: null },
      }),
    ).rejects.toThrow(ContainmentError)
  })

  test("an already-aborted discovery does not run", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    const error = await discover({
      binary: process.execPath,
      args: f.args,
      env: process.env,
      signal: AbortSignal.abort(),
    }).then(
      () => undefined,
      (cause: unknown) => cause,
    )
    expect(error).toBeInstanceOf(DiscoveryRefused)
    expect(String((error as Error).message)).toContain("stopped")
    await stopAll()
  })

  test.skipIf(process.platform !== "win32")(
    "a discovery failure keeps its own error and carries the cleanup failure",
    async () => {
      // The request failed on its own terms (stopped before it started) and the
      // close cannot prove the tree gone. The caller gets the request's error,
      // with the teardown attached as its cause.
      const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
      let active: number | undefined = undefined
      const job = { active: () => active, terminate: () => {}, close: () => {} }
      const error = await discover({
        binary: process.execPath,
        args: f.args,
        env: process.env,
        signal: AbortSignal.abort(),
        seam: { contain: () => job },
      }).then(
        () => undefined,
        (cause: unknown) => cause,
      )
      expect(error).toBeInstanceOf(DiscoveryRefused)
      expect(String((error as Error).message)).toContain("stopped")
      const cause = (error as { cause?: unknown }).cause
      expect(cause).toBeInstanceOf(DiscoveryRefused)
      expect(String((cause as Error).message)).toContain("could not be confirmed gone")
      active = 0
      await stopAll()
    },
  )

  test("a scratch directory that cannot be removed costs no catalogue", async () => {
    // A Windows background child that inherited the scratch directory as its cwd
    // makes the removal throw EBUSY. The catalogue was already established, so it is
    // served, and the failure travels out as a warning instead of refusing discovery.
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    const found = await discover({
      binary: process.execPath,
      args: f.args,
      env: process.env,
      discard: () => {
        throw new Error("EBUSY: resource busy or locked")
      },
    })
    expect(found.models.length).toBe(MODELS.length)
    expect(found.warning).toContain("EBUSY")
    await stopAll()
  })

  // Regression cover for the failure path, which the catalog change leaves unchanged:
  // this one also passes against the parent commit. The branch the change adds is the
  // test above, where a catalogue survives the removal. Kept because the injected
  // `discard` path had no test at all before this.
  test("a failed discovery keeps its own error when the removal also fails", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    const error = await discover({
      binary: process.execPath,
      args: f.args,
      env: process.env,
      signal: AbortSignal.abort(),
      discard: () => {
        throw new Error("EBUSY: resource busy or locked")
      },
    }).then(
      () => undefined,
      (cause: unknown) => cause,
    )
    expect(error).toBeInstanceOf(DiscoveryRefused)
    expect(String((error as Error).message)).toContain("stopped")
    expect(String((error as { cause?: unknown }).cause)).toContain("EBUSY")
    await stopAll()
  })

  // Last in the file: an unprovable teardown deliberately keeps its registration,
  // so it must not colour another test's process accounting.
  test.skipIf(process.platform !== "win32")("a child whose tree cannot be proven gone is an error", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    let active: number | undefined = undefined
    const job = { active: () => active, terminate: () => {}, close: () => {} }
    const error = await discover({
      binary: process.execPath,
      args: f.args,
      env: process.env,
      seam: { contain: () => job },
    }).then(
      () => undefined,
      (cause: unknown) => cause,
    )
    expect(error).toBeInstanceOf(DiscoveryRefused)
    expect(String((error as Error).message)).toContain("could not be confirmed gone")
    // Once the job reports itself empty, the retained registration is released.
    active = 0
    await stopAll()
  })
})
