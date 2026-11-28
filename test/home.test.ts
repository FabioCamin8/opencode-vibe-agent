// The generated Vibe home (SPEC §5, §11): exact config, env scrub, the refusal
// rule, and the guarantee that `~/.vibe` is never touched.

import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  ForeignHomeError,
  childEnv,
  configToml,
  homePath,
  isUserVibeHome,
  prepare,
  removeHome,
  systemPrompt,
} from "../src/runtime/home.ts"

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "vibe-home-"))
}

describe("generated config", () => {
  test("the config carries every documented key", () => {
    const toml = configToml({ remotes: ["read", "bash"] })
    expect(toml).toContain('enabled_tools = ["opencode_*", "search_tool_functions", "run_typescript"]')
    expect(toml).toContain("enable_subagents = false")
    expect(toml).toContain("enable_background_processes = false")
    expect(toml).toContain("include_project_context = false")
    expect(toml).toContain("enable_connectors = false")
    expect(toml).toContain("enable_auto_approve = false")
    expect(toml).toContain("bypass_tool_permissions = false")
    expect(toml).toContain('system_prompt_id = "opencode"')
    // No native tool may run anything: Vibe has no fs rights (SPEC §5).
    for (const name of ["bash", "read_file", "write_file", "edit"]) {
      expect(toml).toContain(`[tools.${name}]`)
    }
    expect(toml).toContain('permission = "never"')
    expect(toml).toContain("allowlist = []")
    // One always-permission entry per bridged tool, by display name.
    expect(toml).toContain("[tools.opencode_read]")
    expect(toml).toContain("[tools.opencode_bash]")
    expect(toml).toContain('permission = "always"')
  })

  test("the config is valid TOML and parses to the same values", () => {
    const toml = configToml({ remotes: ["read"] })
    const parsed = (Bun as unknown as { TOML: { parse(value: string): Record<string, unknown> } }).TOML.parse(toml)
    expect(parsed.enabled_tools).toEqual(["opencode_*", "search_tool_functions", "run_typescript"])
    expect(parsed.system_prompt_id).toBe("opencode")
    expect(parsed.enable_connectors).toBe(false)
    const tools = parsed.tools as Record<string, Record<string, unknown>>
    expect(tools.bash).toEqual({ permission: "never", allowlist: [] })
    expect(tools.read_file).toEqual({ permission: "never" })
    expect(tools.opencode_read).toEqual({ permission: "always" })
  })

  test("the system prompt is never a command and names the host tools", () => {
    const prompt = systemPrompt()
    expect(prompt.startsWith("/")).toBe(false)
    expect(prompt).toContain("`opencode` MCP server")
    expect(prompt).toContain("<opencode-system>")
  })
})

describe("home preparation", () => {
  test("prepare writes config and prompt and deletes the trust store", async () => {
    const home = tempDir()
    writeFileSync(join(home, "trusted_folders.toml"), "trust = ['C:/anywhere']\n", "utf8")

    await prepare({ home, remotes: ["read"] })

    expect(readFileSync(join(home, "config.toml"), "utf8")).toContain("[tools.opencode_read]")
    expect(readFileSync(join(home, "prompts", "opencode.md"), "utf8")).toBe(systemPrompt())
    expect(existsSync(join(home, "trusted_folders.toml"))).toBe(false)
  })

  test("a home holding anything the plugin did not write is refused", async () => {
    for (const foreign of ["tools", "skills", "agents", "plugins", "hooks.toml", "AGENTS.md"]) {
      const home = tempDir()
      const path = join(home, foreign)
      if (foreign.includes(".")) writeFileSync(path, "x", "utf8")
      else mkdirSync(path)
      await expect(prepare({ home, remotes: [] })).rejects.toBeInstanceOf(ForeignHomeError)
    }
  })

  test("a home is rewritten on every launch", async () => {
    const home = tempDir()
    await prepare({ home, remotes: ["read"] })
    const first = readFileSync(join(home, "config.toml"), "utf8")
    await prepare({ home, remotes: ["write"] })
    const second = readFileSync(join(home, "config.toml"), "utf8")
    expect(first).not.toBe(second)
    expect(second).toContain("[tools.opencode_write]")
  })
})

describe("environment and paths", () => {
  test("every VIBE_* variable is scrubbed and VIBE_HOME is the generated home", () => {
    const env = childEnv(
      {
        PATH: "C:/bin",
        VIBE_HOME: "C:/Users/someone/.vibe",
        VIBE_ENABLED_TOOLS: '["*"]',
        Vibe_Bypass_Tool_Permissions: "true",
        VIBE_API_KEY: "secret",
        HOME: "C:/Users/someone",
      },
      "C:/data/homes/abc",
    )
    expect(env.VIBE_HOME).toBe("C:/data/homes/abc")
    expect(env.VIBE_ENABLED_TOOLS).toBeUndefined()
    expect(env.Vibe_Bypass_Tool_Permissions).toBeUndefined()
    expect(env.VIBE_API_KEY).toBeUndefined()
    expect(env.PATH).toBe("C:/bin")
    expect(env.HOME).toBe("C:/Users/someone")
  })

  test("a generated home is never inside ~/.vibe", () => {
    const user = join("C:", "Users", "someone")
    const generated = homePath("ses_123", join(user, "AppData", "Local", "opencode-vibe-agent", "homes"))
    expect(isUserVibeHome(generated, user)).toBe(false)
    expect(isUserVibeHome(join(user, ".vibe"), user)).toBe(true)
    expect(isUserVibeHome(join(user, ".vibe", "logs"), user)).toBe(true)
  })

  test("a session's home is removed on request and only then", () => {
    const root = tempDir()
    const home = homePath("ses_1", root)
    mkdirSync(home, { recursive: true })
    expect(readdirSync(root)).toHaveLength(1)
    removeHome(home)
    expect(existsSync(home)).toBe(false)
  })

  test("the user's ~/.vibe is never written", async () => {
    const userHome = tempDir()
    const vibeHome = join(userHome, ".vibe")
    mkdirSync(vibeHome, { recursive: true })
    writeFileSync(join(vibeHome, "config.toml"), "precious = true\n", "utf8")
    const before = createHash("sha256").update(readFileSync(join(vibeHome, "config.toml"))).digest("hex")

    const generated = homePath("ses_9", join(userHome, "AppData", "Local", "opencode-vibe-agent", "homes"))
    await prepare({ home: generated, remotes: ["read"] })

    const after = createHash("sha256").update(readFileSync(join(vibeHome, "config.toml"))).digest("hex")
    expect(after).toBe(before)
    expect(readdirSync(vibeHome)).toEqual(["config.toml"])
    removeHome(generated)
  })
})
