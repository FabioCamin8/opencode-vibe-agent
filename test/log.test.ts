// Diagnostic logging (Paladin M4): off by default, structured, bounded, and
// scrubbed of the credentials the adapter knows about.

import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MAX_LINE, makeLog, redact, silent } from "../src/log.ts"

const BEARER = "9f2b7c14-0a52-4f3d-9a51-0d1c4b7e5a63"

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "vibe-log-"))
}

/** The file logger queues its writes; wait for the queue to settle. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50))
}

describe("diagnostics", () => {
  test("logging is off unless a path is configured", () => {
    expect(makeLog({})).toBe(silent)
    // A silent logger never throws, whatever it is handed.
    expect(() => silent("warn", "x", { error: "y" })).not.toThrow()
  })

  test("a line is one JSON object and the bearer is never written", async () => {
    const root = tempDir()
    try {
      const path = join(root, "nested", "vibe.log")
      const log = makeLog({ path })
      log.register?.(BEARER)
      log("info", "bridge.started", { url: `http://127.0.0.1:1/${BEARER}/mcp`, authorization: `Bearer ${BEARER}` })
      log("warn", "child.stderr", { error: `failed with Authorization: Bearer ${BEARER}` })
      await settle()
      const text = readFileSync(path, "utf8")
      expect(text).not.toContain(BEARER)
      expect(text).toContain("[redacted]")
      for (const line of text.trim().split("\n")) {
        const parsed = JSON.parse(line) as { event?: string; level?: string }
        expect(typeof parsed.event).toBe("string")
      }
      // The file is created for this user only.
      if (process.platform !== "win32") {
        expect(statSync(path).mode & 0o077).toBe(0)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("a hostile field cannot forge lines or grow without bound", async () => {
    const root = tempDir()
    try {
      const path = join(root, "vibe.log")
      const log = makeLog({ path })
      const long = "x".repeat(MAX_LINE * 2)
      log("warn", "child.stderr", { error: `line one\nline two ${long}` })
      await settle()
      const lines = readFileSync(path, "utf8").trim().split("\n")
      // The newline stays inside the JSON string: one record, not two.
      expect(lines).toHaveLength(1)
      expect(lines[0]!.length).toBeLessThanOrEqual(MAX_LINE + 64)
      expect(existsSync(path)).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("redaction covers bearer and authorization forms", () => {
    expect(redact(`Origin: x, Authorization: Bearer ${BEARER}`)).not.toContain(BEARER)
    expect(redact(`authorization: ${BEARER}`)).not.toContain(BEARER)
    expect(redact("ordinary text")).toBe("ordinary text")
  })
})
