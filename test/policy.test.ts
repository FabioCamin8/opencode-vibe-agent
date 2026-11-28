// The policy the child Vibe is given (SPEC §9.1, §9.2, §9.3, §9.8).
//
// Three surfaces say the same thing and all three are checked here: the
// environment this plugin pins (the highest layer), the generated `config.toml`
// (the fallback when Vibe discards an environment value), and the catalogue Vibe
// is allowed to offer.

import { describe, expect, test } from "bun:test"
import { DENIED_ROUTES, ENABLED_TOOLS, UTILITY_TOOL } from "../src/config.ts"
import {
  CREDENTIAL_VARS,
  childEnv,
  configToml,
  credentialMode,
  enabledTools,
  toolPolicy,
} from "../src/runtime/home.ts"
import { harness, text, userPrompt } from "./lib/harness.ts"

const BASE = { PATH: "/usr/bin", HOME: "/home/user", MISTRAL_API_KEY: "synthetic-not-a-real-key" }
/** The three shell keys §9.1 pins to `never`, whatever the catalogue offers. */
const SHELL_ROUTES = ["bash", "git_bash", "powershell"] as const

function policyOf(env: Record<string, string>): Record<string, Record<string, unknown>> {
  return JSON.parse(env.VIBE_TOOLS!) as Record<string, Record<string, unknown>>
}

const NEVER = { permission: "never", allowlist: [], denylist: [] }
const ASK = { permission: "ask", allowlist: [], denylist: [] }

describe("the pinned environment", () => {
  test("the file tools ask and everything else is never", () => {
    const policy = policyOf(childEnv({ base: BASE, home: "/data/vibe", utility: false }))
    expect(policy.read_file).toEqual(ASK)
    expect(policy.write_file).toEqual(ASK)
    expect(policy.edit).toEqual(ASK)
    for (const route of DENIED_ROUTES) {
      expect(policy[route]).toEqual(NEVER)
    }
  })

  test("the shell keys are never, with empty allowlists", () => {
    const policy = policyOf(childEnv({ base: BASE, home: "/data/vibe", utility: false }))
    for (const shell of SHELL_ROUTES) {
      expect(policy[shell]).toEqual({ permission: "never", allowlist: [], denylist: [] })
    }
    expect(DENIED_ROUTES).toEqual(expect.arrayContaining([...SHELL_ROUTES]))
  })

  test("provided routes are pinned under their Vibe group too", () => {
    const policy = policyOf(childEnv({ base: BASE, home: "/data/vibe", utility: false }))
    for (const route of ["todo", "cron", "start_session", "list_projects", "get_goal"]) {
      expect(policy[`vibe.${route}`]).toEqual(NEVER)
    }
  })

  test("the catalogue is the three file tools, and the scalars are pinned", () => {
    const env = childEnv({ base: BASE, home: "/data/vibe", utility: false })
    expect(JSON.parse(env.VIBE_ENABLED_TOOLS!)).toEqual([...ENABLED_TOOLS])
    expect(env.VIBE_OUTSIDE_WORKDIR).toBe("ask")
    expect(env.VIBE_BYPASS_TOOL_PERMISSIONS).toBe("false")
    expect(env.VIBE_ENABLE_AUTO_APPROVE).toBe("false")
    expect(env.VIBE_ENABLE_SUBAGENTS).toBe("false")
    expect(env.VIBE_ENABLE_BACKGROUND_PROCESSES).toBe("false")
    expect(env.VIBE_ENABLE_CONNECTORS).toBe("false")
    expect(env.VIBE_ENABLE_MCP).toBe("false")
    expect(env.VIBE_AUTO_WORKTREE).toBe("false")
    expect(env.VIBE_INCLUDE_PROJECT_CONTEXT).toBe("false")
    expect(env.VIBE_HOME).toBe("/data/vibe")
  })

  test("no inherited Vibe variable survives, whatever its case", () => {
    const hostile = {
      PATH: "/usr/bin",
      VIBE_HOME: "/home/user/.vibe",
      VIBE_ENABLED_TOOLS: '["*"]',
      VIBE_TOOLS: '{"bash":{"permission":"always"}}',
      VIBE_BYPASS_TOOL_PERMISSIONS: "true",
      VIBE_CLI_OIDC_ENABLED: "1",
      vibe_enable_subagents: "true",
      NODE_OPTIONS: "--require evil.js",
      SENTRY_DSN: "https://key@sentry.invalid/1",
      MISTRAL_API_KEY: "synthetic-not-a-real-key",
      MISTRAL_API_BASE: "https://proxy.invalid",
    }
    const env = childEnv({ base: hostile, home: "/data/vibe", utility: false })
    expect(env.VIBE_HOME).toBe("/data/vibe")
    expect(JSON.parse(env.VIBE_TOOLS!).bash).toEqual(NEVER)
    expect(env.VIBE_BYPASS_TOOL_PERMISSIONS).toBe("false")
    expect(env.VIBE_ENABLE_SUBAGENTS).toBe("false")
    expect(env.VIBE_ENABLED_TOOLS).not.toBe('["*"]')
    for (const dropped of ["VIBE_CLI_OIDC_ENABLED", "NODE_OPTIONS", "SENTRY_DSN"]) {
      expect(Object.keys(env).map((key) => key.toUpperCase())).not.toContain(dropped.toUpperCase())
    }
    // Every Vibe name the child sees is one this plugin wrote, and only these.
    expect(Object.keys(env).filter((key) => key.toUpperCase().startsWith("VIBE_")).sort()).toEqual([
      "VIBE_AUTO_WORKTREE",
      "VIBE_BYPASS_TOOL_PERMISSIONS",
      "VIBE_ENABLED_TOOLS",
      "VIBE_ENABLE_AUTO_APPROVE",
      "VIBE_ENABLE_BACKGROUND_PROCESSES",
      "VIBE_ENABLE_CONNECTORS",
      "VIBE_ENABLE_MCP",
      "VIBE_ENABLE_SUBAGENTS",
      "VIBE_HOME",
      "VIBE_INCLUDE_PROJECT_CONTEXT",
      "VIBE_OUTSIDE_WORKDIR",
      "VIBE_TOOLS",
    ])
    expect(env.PATH).toBe("/usr/bin")
  })
})

describe("the credential origin", () => {
  test("every credential and endpoint name is dropped without being read", () => {
    const env = childEnv({ base: BASE, home: "/data/vibe", utility: false })
    const names = Object.keys(env).map((key) => key.toUpperCase())
    for (const name of CREDENTIAL_VARS) expect(names).not.toContain(name)
    expect(JSON.stringify(env)).not.toContain("synthetic-not-a-real-key")
  })

  test("a present credential source refuses before inference", () => {
    for (const name of [...CREDENTIAL_VARS, "VIBE_CLI_OIDC_ENABLED"]) {
      const mode = credentialMode({ PATH: "/usr/bin", [name]: "x" })
      expect("refused" in mode).toBe(true)
      if ("refused" in mode) {
        expect(mode.refused).toContain(name)
        expect(mode.refused).toContain("vibe --setup")
      }
    }
  })

  test("a scrubbed environment is the official keyring mode", () => {
    expect(credentialMode({ PATH: "/usr/bin" })).toEqual({ mode: "keyring" })
  })

  test("the child sees the keyring mode and no key", async () => {
    const h = harness({ turns: [[{ text: "ok" }]] })
    await h.drive({ prompt: userPrompt("hello") })
    const env = h.childEnv()
    expect(Object.keys(env).map((key) => key.toUpperCase())).not.toContain("MISTRAL_API_KEY")
    expect(credentialMode(env)).toEqual({ mode: "keyring" })
    await h.dispose()
  })
})

describe("the utility profile", () => {
  test("it names one harmless entry and refuses every route", () => {
    const env = childEnv({ base: BASE, home: "/data/discovery", utility: true })
    expect(JSON.parse(env.VIBE_ENABLED_TOOLS!)).toEqual([UTILITY_TOOL])
    const policy = policyOf(env)
    for (const route of [...DENIED_ROUTES, ...ENABLED_TOOLS]) expect(policy[route]).toEqual(NEVER)
    expect(enabledTools(true)).toEqual([UTILITY_TOOL])
  })

  test("its generated configuration carries the same profile", () => {
    const toml = configToml(true)
    expect(toml).toContain(`enabled_tools = ["${UTILITY_TOOL}"]`)
    expect(toml).toContain('[tools."read_file"]')
    expect(toml).toContain('permission = "never"')
  })

  test("a title turn reaches the child with the utility catalogue and a plain request", async () => {
    const h = harness({ turns: [[{ text: "Title" }]] })
    const parts = await h.drive({ prompt: userPrompt("hello there"), kind: "title" })
    expect(text(parts)).toBe("Title")
    const env = h.childEnv()
    expect(JSON.parse(env.VIBE_ENABLED_TOOLS!)).toEqual([UTILITY_TOOL])
    expect(policyOf(env).read_file).toEqual(NEVER)
    // Not a transcript: a utility turn shows the request alone.
    expect(h.prompts()[0]).toBe("hello there")
    await h.dispose()
  })

  test("a permission request in a utility turn is cancelled", async () => {
    const h = harness({
      turns: [[{ call: { id: "c1", tool: "read_file", input: { filePath: "/etc/hosts", offset: null, limit: 2000 } } }, { permission: { id: "c1" } }]],
    })
    await h.drive({ prompt: userPrompt("title please"), kind: "title" })
    const answers = h.entries("permission-answer")
    expect(answers.length).toBe(1)
    expect(answers[0]!.answer).toEqual({ outcome: { outcome: "cancelled" } })
    await h.dispose()
  })
})

describe("the generated configuration", () => {
  test("it has no allowlist anywhere, and no shell permission that could act", () => {
    const toml = configToml(false)
    expect(toml).not.toContain("allowlist")
    expect(toml).toContain('enabled_tools = ["read_file", "write_file", "edit"]')
    expect(toml).toContain('include_project_context = false')
    expect(toml).toContain('outside_workdir = "ask"')
    expect(toml).toContain('bypass_tool_permissions = false')
    expect(toml).toContain('auto_worktree = false')
    for (const shell of SHELL_ROUTES) {
      expect(toml).toContain(`[tools."${shell}"]`)
    }
    expect(toml).toContain(`[tools."bash"]\npermission = "never"`)
  })

  test("the turn's child receives the same pins the unit test asserts", async () => {
    const h = harness({ turns: [[{ text: "ok" }]] })
    await h.drive({ prompt: userPrompt("hello") })
    const env = h.childEnv()
    expect(env.VIBE_TOOLS).toBe(JSON.stringify(toolPolicy(false)))
    expect(JSON.parse(env.VIBE_TOOLS!).bash).toEqual(NEVER)
    expect(JSON.parse(env.VIBE_TOOLS!).run_typescript).toEqual(NEVER)
    expect(env.VIBE_HOME).toBe(h.root + (process.platform === "win32" ? "\\vibe" : "/vibe"))
    await h.dispose()
  })
})
