// Discovery (SPEC §3, §9.8).
//
// One throwaway session in an empty directory, with the utility profile, the
// same generated-home and credential checks as a turn, and a contained child.
// Nothing here infers: the ids and thinking levels are what Vibe advertises.

import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DiscoveryRefused, discover, type CatalogModel } from "../src/catalog.ts"
import { ContainmentError, stopAll } from "../src/runtime/process.ts"
import { UTILITY_TOOL } from "../src/config.ts"
import { AGENT } from "./lib/harness.ts"

const MODELS = [
  { id: "deepseek-v4-1-flash-1017", name: "DeepSeek V4.1 Flash", thinking: ["off", "low", "high", "max"] },
  { id: "zai-glm-5-3-flash", name: "GLM 5.3 Flash", thinking: ["low", "high", "max"] },
]

function fixture(script: unknown): { root: string; args: string[]; stateDir: string } {
  const dir = mkdtempSync(join(tmpdir(), "vibe-catalog-"))
  const scriptPath = join(dir, "script.json")
  const logPath = join(dir, "fake.jsonl")
  writeFileSync(scriptPath, JSON.stringify(script), "utf8")
  writeFileSync(logPath, "", "utf8")
  return {
    root: join(dir, "data"),
    stateDir: dir,
    args: [AGENT, scriptPath, logPath, dir],
  }
}

describe("discover", () => {
  test("it reports the ids and thinking levels Vibe advertises", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    const catalog: CatalogModel[] = await discover({
      binary: process.execPath,
      args: f.args,
      root: f.root,
      env: process.env,
    })
    expect(catalog.map((model) => model.id)).toEqual(MODELS.map((model) => model.id))
    expect(catalog[0]!.thinking).toEqual(["off", "low", "high", "max"])
    expect(catalog[1]!.name).toBe("GLM 5.3 Flash")
    // The model ids are never hardcoded: they came from the fake's advertisement.
    expect(catalog.map((model) => model.id)).not.toContain("test-model")
  })

  test("the discovery child gets the utility profile and a generated home", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    await discover({ binary: process.execPath, args: f.args, root: f.root, env: process.env })
    const env = JSON.parse(readFileSync(join(f.stateDir, "child-env.json"), "utf8")) as Record<string, string>
    expect(JSON.parse(env.VIBE_ENABLED_TOOLS!)).toEqual([UTILITY_TOOL])
    expect(JSON.parse(env.VIBE_TOOLS!).read_file.permission).toBe("never")
    expect(env.VIBE_HOME).toBe(join(f.root, "discovery"))
    expect(existsSync(join(f.root, "discovery", "config.toml"))).toBe(true)
  })

  test("a discovery child that cannot be contained is refused", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    await expect(
      discover({
        binary: process.execPath,
        args: f.args,
        root: f.root,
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
      root: f.root,
      env: process.env,
      signal: AbortSignal.abort(),
    }).then(
      () => undefined,
      (cause: unknown) => cause,
    )
    expect(error).toBeInstanceOf(DiscoveryRefused)
    expect(String((error as Error).message)).toContain("stopped")
  })

  test.skipIf(process.platform !== "win32")(
    "a discovery failure keeps its own error and carries the cleanup failure",
    async () => {
      // The request failed on its own terms (here: it was stopped before it started)
      // and the close cannot prove the tree gone. The caller gets the request's error,
      // which is what a caller acts on, with the teardown attached as its cause.
      const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
      let active: number | undefined = undefined
      const job = { active: () => active, terminate: () => {}, close: () => {} }
      const error = await discover({
        binary: process.execPath,
        args: f.args,
        root: f.root,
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

  // Last in the file: an unprovable teardown deliberately keeps its registration,
  // so it must not colour another test's process accounting. The job reports
  // nothing about its members, which is what an unconfirmed kill looks like.
  test.skipIf(process.platform !== "win32")(
    "a discovery child whose tree cannot be proven gone is an error",
    async () => {
      const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
      let active: number | undefined = undefined
      const job = { active: () => active, terminate: () => {}, close: () => {} }
      const error = await discover({
        binary: process.execPath,
        args: f.args,
        root: f.root,
        env: process.env,
        seam: { contain: () => job },
      }).then(
        () => undefined,
        (cause: unknown) => cause,
      )
      expect(error).toBeInstanceOf(DiscoveryRefused)
      expect(String((error as Error).message)).toContain("could not be confirmed gone")
      // Once the job reports itself empty, the retained registration is released,
      // so this fixture cannot colour another file's process accounting.
      active = 0
      await stopAll()
    },
  )
})
