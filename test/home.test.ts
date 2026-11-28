// The generated Vibe home (SPEC §4.4, §9.2, §9.8).
//
// Two homes exist, both owned by this plugin, both re-checked on every launch,
// and neither is the user's `~/.vibe`. The checks here are the ones a hostile or
// stale directory would have to pass to be used.

import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import {
  ForeignHomeError,
  HomeError,
  TRUSTED_FILE,
  dataRoot,
  homePath,
  isUserVibeHome,
  prepare,
} from "../src/runtime/home.ts"
import { UTILITY_TOOL } from "../src/config.ts"

function dir(): string {
  return mkdtempSync(join(tmpdir(), "vibe-home-"))
}

/** A directory junction needs no privilege on Windows; a file symlink may. */
function canLink(): boolean {
  const root = dir()
  const target = join(root, "target")
  mkdirSync(target)
  try {
    symlinkSync(target, join(root, "link"), process.platform === "win32" ? "junction" : "dir")
    return existsSync(join(root, "link"))
  } catch {
    return false
  }
}

describe("the layout", () => {
  test("the data root is the platform's local data directory", () => {
    expect(dataRoot({ LOCALAPPDATA: "C:/data" }, "win32", "C:/Users/u")).toBe(join("C:/data", "opencode-vibe-agent"))
    expect(dataRoot({ XDG_DATA_HOME: "/data" }, "linux", "/home/u")).toBe(join("/data", "opencode-vibe-agent"))
    expect(dataRoot({}, "linux", "/home/u")).toBe(join("/home/u", ".local", "share", "opencode-vibe-agent"))
  })

  test("turn and discovery have separate homes, both inside the root", () => {
    const root = dataRoot({ XDG_DATA_HOME: "/data" }, "linux", "/home/u")
    expect(homePath(root, "turn")).not.toBe(homePath(root, "discovery"))
    expect(homePath(root, "turn").startsWith(root)).toBe(true)
    expect(homePath(root, "discovery").startsWith(root)).toBe(true)
  })

  test("the user's own Vibe home is recognised, and never generated", () => {
    expect(isUserVibeHome(join(homedir(), ".vibe"))).toBe(true)
    expect(isUserVibeHome(join(homedir(), ".vibe", "sessions"))).toBe(true)
    expect(isUserVibeHome(join(dir(), "vibe"))).toBe(false)
    expect(isUserVibeHome(homePath(dataRoot(), "turn"))).toBe(false)
  })
})

describe("prepare", () => {
  test("it writes one configuration file and nothing else", async () => {
    const root = dir()
    const home = homePath(root, "turn")
    await prepare({ root, home, utility: false })
    expect(readdirSync(home)).toEqual(["config.toml"])
    expect(readFileSync(join(home, "config.toml"), "utf8")).toContain(
      'enabled_tools = ["read_file", "write_file", "edit"]',
    )
  })

  test("a planted trust store is deleted", async () => {
    const root = dir()
    const home = homePath(root, "turn")
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, TRUSTED_FILE), 'paths = ["/"]\n', "utf8")
    await prepare({ root, home, utility: false })
    expect(existsSync(join(home, TRUSTED_FILE))).toBe(false)
  })

  test("a utility home carries the utility profile", async () => {
    const root = dir()
    const home = homePath(root, "discovery")
    await prepare({ root, home, utility: true })
    expect(readFileSync(join(home, "config.toml"), "utf8")).toContain(`enabled_tools = ["${UTILITY_TOOL}"]`)
  })

  test("a second prepare rewrites the file, it does not accumulate state", async () => {
    const root = dir()
    const home = homePath(root, "turn")
    await prepare({ root, home, utility: false })
    await prepare({ root, home, utility: false })
    expect(readdirSync(home)).toEqual(["config.toml"])
  })

  test("a home outside the data root is refused", async () => {
    const root = dir()
    const elsewhere = dir()
    await expect(prepare({ root, home: join(elsewhere, "vibe"), utility: false })).rejects.toThrow(
      /is not a child of the data root/,
    )
  })

  for (const entry of ["hooks.toml", "plugins", "skills", "tools", "agents", "mcp_servers", ".env", "AGENTS.md"]) {
    test(`foreign content is refused: ${entry}`, async () => {
      const root = dir()
      const home = homePath(root, "turn")
      mkdirSync(home, { recursive: true })
      if (entry.includes(".")) writeFileSync(join(home, entry), "x", "utf8")
      else mkdirSync(join(home, entry))
      const error = await prepare({ root, home, utility: false }).then(
        () => undefined,
        (cause: unknown) => cause,
      )
      expect(error).toBeInstanceOf(ForeignHomeError)
      expect(String((error as Error).message)).toContain(entry)
      expect(String((error as Error).message)).toContain("Delete the home")
      // The refusal happens before the configuration is rewritten.
      expect(existsSync(join(home, "config.toml"))).toBe(false)
    })
  }

  test("a home that is a file is refused", async () => {
    const root = dir()
    const home = homePath(root, "turn")
    writeFileSync(home, "x", "utf8")
    await expect(prepare({ root, home, utility: false })).rejects.toThrow(HomeError)
  })

  test.skipIf(!canLink())("a home reached through a link is refused", async () => {
    const root = dir()
    const real = dir()
    const home = homePath(root, "turn")
    symlinkSync(real, home, process.platform === "win32" ? "junction" : "dir")
    const error = await prepare({ root, home, utility: false }).then(
      () => undefined,
      (cause: unknown) => cause,
    )
    expect(error).toBeInstanceOf(HomeError)
    expect(readdirSync(real)).toEqual([])
  })
})
