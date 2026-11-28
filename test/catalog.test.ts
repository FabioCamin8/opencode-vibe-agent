// Dynamic catalog discovery (SPEC §6): model ids come from Vibe, never from
// this repository, and variants are exactly the thinking levels it advertises.

import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs"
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

function entries(log: string, event: string): Array<Record<string, unknown>> {
  let text = ""
  try {
    text = readFileSync(log, "utf8")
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

  test(
    "a stopped discovery closes a starting child instead of waiting for it",
    async () => {
      const { dir, path, log } = script([{ id: "slow", name: "Slow" }], { stallInitializeMs: 60_000 })
      const controller = new AbortController()
      const running = discover({
        binary: process.execPath,
        args: [AGENT, path, log, dir],
        home: join(dir, "home"),
        root: dir,
        cwd: join(dir, "cwd"),
        env: { ...process.env, HOME: dir, USERPROFILE: dir },
        log: () => {},
        signal: controller.signal,
      })
      await waitFor(
        () => (entries(log, "recv").some((entry) => entry.method === "initialize") ? true : undefined),
        30_000,
      )
      const started = Date.now()
      controller.abort()
      await expect(running).rejects.toThrow(/discovery was stopped/)
      // Teardown is a close of the starting child, not a wait for its handshake.
      expect(Date.now() - started).toBeLessThan(20_000)
      await waitFor(() => (entries(log, "stdin-eof").length > 0 ? true : undefined), 30_000)
      // Nothing was discovered: no session was ever created.
      expect(entries(log, "session-new")).toHaveLength(0)
    },
    90_000,
  )
})
