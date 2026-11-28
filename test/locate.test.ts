// Finding `vibe-acp` (Paladin H3): an explicit absolute path is the operator's
// choice; an automatic candidate must be a canonical absolute file, and where
// the platform reports an owner it must also be writable only by this user.

import { describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { locate } from "../src/runtime/locate.ts"

function binDir(): string {
  const root = mkdtempSync(join(tmpdir(), "vibe-locate-"))
  const dir = join(root, "bin")
  mkdirSync(dir)
  return dir
}

function fake(dir: string): string {
  const path = join(dir, process.platform === "win32" ? "vibe-acp.exe" : "vibe-acp")
  writeFileSync(path, "binary", { mode: 0o755 })
  return path
}

describe("binary lookup", () => {
  test("a relative PATH entry and a relative option never select a binary", () => {
    const dir = binDir()
    try {
      fake(dir)
      // A relative PATH entry resolves against this process's cwd, not the
      // child's, so it is never trusted for an automatic choice.
      expect(locate({ env: { PATH: dir.replace(/^.*[\\/]/, "") }, home: tmpdir() })).toBeUndefined()
      expect(locate({ binary: join("bin", "vibe-acp"), env: {}, home: tmpdir() })).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("an absolute PATH directory is used and a directory is not a candidate", () => {
    const dir = binDir()
    try {
      const exe = fake(dir)
      // A same-named directory is not a file: it must be skipped.
      expect(locate({ env: { PATH: dir }, home: tmpdir() })).toBe(realpathSync(exe))
      expect(locate({ binary: exe, env: {}, home: tmpdir() })).toBe(realpathSync(exe))
      expect(locate({ binary: join(dir, "missing"), env: {}, home: tmpdir() })).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a missing or non-file candidate is skipped, not resolved through the cwd", () => {
    const dir = binDir()
    try {
      mkdirSync(join(dir, process.platform === "win32" ? "vibe-acp.exe" : "vibe-acp"))
      expect(locate({ env: { PATH: dir }, home: tmpdir() })).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// Windows ACLs are not readable without native code, so the ownership rule is
// a documented gap there rather than a claim.
if (process.platform !== "win32") {
  describe("trusted candidates", () => {
    test("a group-writable binary in PATH is not trusted", () => {
      const dir = binDir()
      try {
        const exe = fake(dir)
        expect(locate({ env: { PATH: dir }, home: tmpdir() })).toBe(realpathSync(exe))
        chmodSync(exe, 0o775)
        expect(locate({ env: { PATH: dir }, home: tmpdir() })).toBeUndefined()
        // An explicit path stays the operator's own choice.
        expect(locate({ binary: exe, env: {}, home: tmpdir() })).toBe(realpathSync(exe))
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })
}
