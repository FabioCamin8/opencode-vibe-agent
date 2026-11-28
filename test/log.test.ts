// Diagnostic logging (Paladin M4): off by default, structured, bounded, and
// scrubbed of the credentials the adapter knows about.

import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MAX_LINE, MAX_PENDING, makeLog, redact, silent } from "../src/log.ts"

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

  test("a stalled disk drops diagnostics instead of growing the queue", async () => {
    const root = tempDir()
    try {
      const path = join(root, "vibe.log")
      const log = makeLog({ path })
      // Nothing drains during this loop: the writes are queued behind a disk
      // that has not answered yet, so the ceiling is the only bound left.
      const burst = MAX_PENDING * 4
      for (let index = 0; index < burst; index++) log("info", "burst", { index })
      // The queue is full, so this line is dropped too. Only a line written
      // after it drains can carry the count.
      log("info", "full")
      const queued = await waitForLines(path, (lines) =>
        lines.filter((line) => line.event === "burst").length >= MAX_PENDING,
      )
      log("info", "after")
      const lines = await waitForLines(path, (all) => all.some((line) => line.event === "after"))
      const written = lines.filter((line) => line.event === "burst")
      expect(written.length).toBe(MAX_PENDING)
      // Every dropped line is accounted for on the next line that is written.
      const after = lines.find((line) => line.event === "after")
      expect(after?.dropped).toBe(burst + 1 - written.length)
      // Nothing was buffered past the ceiling.
      expect(queued.length).toBeLessThanOrEqual(MAX_PENDING)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)
})

interface Line {
  readonly event?: string
  readonly dropped?: number
}

/** Parses the log as it stands, tolerating a line still being appended. */
function readLines(path: string): Line[] {
  let text = ""
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return []
  }
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Line]
      } catch {
        return []
      }
    })
}

/** Reads the log until `done` holds, so no test depends on a fixed delay. */
async function waitForLines(path: string, done: (lines: Line[]) => boolean, timeoutMs = 15_000): Promise<Line[]> {
  const start = Date.now()
  for (;;) {
    const lines = readLines(path)
    if (done(lines)) return lines
    if (Date.now() - start > timeoutMs) throw new Error("waitForLines timed out")
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
