// The TUI entrypoint's one sentence (D8). The toast is the only place a user learns
// about a missing or too-old runtime without selecting a model first, and the server
// part has no surface that could say it.

import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startupToast } from "../src/tui.ts"

describe("the TUI startup toast", () => {
  test("a missing runtime says so, and carries the install command", async () => {
    const home = mkdtempSync(join(tmpdir(), "vibe-tui-home-"))
    try {
      const toast = await startupToast({}, { env: { PATH: "" }, home })
      expect(toast?.title).toBe("Vibe Agent")
      expect(toast?.message).toContain("uv tool install mistral-vibe")
      expect(toast?.message).toContain("VIBE_ACP_PATH")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test("a runtime below the floor says so, and the configured binary is the one judged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-tui-bin-"))
    try {
      const exe = join(dir, "vibe-acp.exe")
      writeFileSync(exe, "", "utf8")
      const toast = await startupToast({ binary: exe }, { env: {}, home: tmpdir(), run: async () => "vibe-acp 3.1.4\r\n" })
      expect(toast?.message).toContain("3.1.4")
      expect(toast?.message).toContain("uv tool upgrade mistral-vibe")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a runtime at the floor says nothing at all", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-tui-ok-"))
    try {
      const exe = join(dir, "vibe-acp.exe")
      writeFileSync(exe, "", "utf8")
      expect(await startupToast({ binary: exe }, { env: {}, home: tmpdir(), run: async () => "vibe-acp 3.2.0\r\n" })).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
