// Dynamic catalog discovery (SPEC §6): model ids come from Vibe, never from
// this repository, and variants are exactly the thinking levels it advertises.

import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { discover, ids } from "../src/catalog.ts"
import { AGENT } from "./lib/harness.ts"

function script(models: unknown, extra: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "vibe-catalog-"))
  const path = join(dir, "script.json")
  const log = join(dir, "fake.jsonl")
  mkdirSync(join(dir, "cwd"), { recursive: true })
  Bun.write(path, JSON.stringify({ models, ...extra }))
  return { dir, path, log }
}

describe("catalog", () => {
  test(
    "discovers every advertised model and its thinking levels",
    async () => {
      const { dir, path, log } = script(
        [
          { id: "devstral-small", name: "Devstral Small", thinking: ["low", "medium", "high"] },
          { id: "mistral-large", name: "Mistral Large" },
        ],
        { initialModels: ["devstral-small"] },
      )
      const catalog = await discover({
        binary: process.execPath,
        args: [AGENT, path, log, dir],
        home: join(dir, "home"),
        root: dir,
        cwd: join(dir, "cwd"),
        env: { ...process.env, HOME: dir, USERPROFILE: dir },
        log: () => {},
      })

      expect(ids(catalog)).toEqual(["devstral-small", "mistral-large"])
      expect(catalog[0]).toEqual({
        id: "devstral-small",
        name: "Devstral Small",
        thinking: ["low", "medium", "high"],
      })
      // A model that advertises no levels has no variants.
      expect(catalog[1]!.thinking).toEqual([])
    },
    30_000,
  )

  test(
    "variants are exactly what Vibe advertises, not a fixed list",
    async () => {
      const { dir, path, log } = script([{ id: "plain", name: "Plain" }])
      const catalog = await discover({
        binary: process.execPath,
        args: [AGENT, path, log, dir],
        home: join(dir, "home"),
        root: dir,
        cwd: join(dir, "cwd"),
        env: { ...process.env, HOME: dir, USERPROFILE: dir },
        log: () => {},
      })
      expect(catalog).toHaveLength(1)
      expect(catalog[0]!.thinking).toEqual([])
    },
    30_000,
  )
})
