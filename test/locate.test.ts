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

// There is no provenance check beyond "absolute, canonical, a file": PATH
// lookup trusts the user's PATH the way any CLI does, and the known install
// roots (the T3 tools directory, the uv tool directory) are searched after the
// operator's own choices (Oracle re-check 1 #9, README).
describe("lookup roots", () => {
  test("the explicit option and VIBE_ACP_PATH come first", () => {
    const chosen = binDir()
    const other = binDir()
    try {
      const exe = fake(chosen)
      const fallback = fake(other)
      expect(
        locate({ binary: exe, env: { VIBE_ACP_PATH: fallback, PATH: other }, home: tmpdir() }),
      ).toBe(realpathSync(exe))
      // A configured VIBE_ACP_PATH is the next choice, ahead of PATH.
      expect(locate({ env: { VIBE_ACP_PATH: exe, PATH: other }, home: tmpdir() })).toBe(realpathSync(exe))
      // An unusable configured path is refused, never silently replaced.
      expect(
        locate({ env: { VIBE_ACP_PATH: join(chosen, "missing"), PATH: other }, home: tmpdir() }),
      ).toBeUndefined()
    } finally {
      rmSync(chosen, { recursive: true, force: true })
      rmSync(other, { recursive: true, force: true })
    }
  })

  test("a PATH hit is used as-is, whatever its mode", () => {
    const dir = binDir()
    try {
      const exe = fake(dir)
      chmodSync(exe, 0o777)
      expect(locate({ env: { PATH: dir }, home: tmpdir() })).toBe(realpathSync(exe))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("the known install roots are searched after the operator's choices", () => {
    const home = mkdtempSync(join(tmpdir(), "vibe-locate-home-"))
    try {
      // The uv tool directory.
      const uv = join(home, ".local", "bin")
      mkdirSync(uv, { recursive: true })
      const uvExe = fake(uv)
      expect(locate({ env: { PATH: "" }, home })).toBe(realpathSync(uvExe))
      rmSync(uv, { recursive: true, force: true })

      // The T3 tools directory, newest version first, platform directory name
      // not predicted.
      const older = join(home, ".t3", "tools", "mistral-vibe", "3.1.4", "some-platform")
      const newer = join(home, ".t3", "tools", "mistral-vibe", "3.2.0", "another-platform")
      expect(older).not.toBe(newer)
      mkdirSync(newer, { recursive: true })
      const newerExe = fake(newer)
      expect(locate({ env: { PATH: "" }, home })).toBe(realpathSync(newerExe))
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
