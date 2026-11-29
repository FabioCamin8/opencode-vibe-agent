// The isolated profile for the Phase D step 0 gate (docs/PLAN.md).
//
// Nothing here reads or copies a credential. The child environment is built from
// a short allow-list of operating-system variables plus the paths this run owns,
// so a variable the owner's shell exported cannot reach OpenCode, the plugin or
// the fake agent by inheritance. The allow-list is what makes the "no
// MISTRAL_*/OPENAI_*/ANTHROPIC_/*_API_KEY/*_TOKEN" requirement a construction,
// not a scrub: anything not named below is simply absent.

import { mkdirSync } from "node:fs"
import { join } from "node:path"

/**
 * Operating-system variables a Windows process needs to start a child at all.
 * `PATH` is kept because OpenCode resolves `git`, `rg` and the Bun executable
 * from it; a path is not a credential. No variable that can carry a secret is on
 * this list.
 */
const KEEP = new Set(
  [
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "PATH",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "PROCESSOR_IDENTIFIER",
    "PROCESSOR_LEVEL",
    "PROCESSOR_REVISION",
    "OS",
    "PUBLIC",
    "ALLUSERSPROFILE",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "PROGRAMW6432",
    "COMMONPROGRAMFILES",
    "COMMONPROGRAMW6432",
    "COMPUTERNAME",
    "USERNAME",
    "USERDOMAIN",
    "LOGONSERVER",
    "SESSIONNAME",
    "LANG",
    "NO_COLOR",
  ].map((name) => name.toUpperCase()),
)

/** The name patterns the task forbids in the isolated environment. */
export const FORBIDDEN = [/(^|_)MISTRAL(_|$)/i, /^OPENAI(_|$)/i, /^ANTHROPIC(_|$)/i, /_API_KEY$/i, /_TOKEN$/i]

export function forbidden(name: string): boolean {
  return FORBIDDEN.some((pattern) => pattern.test(name))
}

/** What the isolated process environment must never contain, as a check. */
export function offenders(env: Record<string, string>): string[] {
  return Object.keys(env).filter(forbidden)
}

export interface ProfilePaths {
  readonly root: string
  readonly home: string
  readonly tmp: string
  readonly config: string
  readonly data: string
  readonly cache: string
  readonly state: string
  readonly workspace: string
  readonly outside: string
}

/** Creates the directories one scenario's profile owns and returns their paths. */
export function profile(root: string): ProfilePaths {
  const paths: ProfilePaths = {
    root,
    home: join(root, "home"),
    tmp: join(root, "tmp"),
    config: join(root, "xdg", "config"),
    data: join(root, "xdg", "data"),
    cache: join(root, "xdg", "cache"),
    state: join(root, "xdg", "state"),
    workspace: join(root, "workspace"),
    outside: join(root, "outside"),
  }
  for (const directory of [
    paths.home,
    paths.tmp,
    paths.config,
    paths.data,
    paths.cache,
    paths.state,
    paths.workspace,
    paths.outside,
  ])
    mkdirSync(directory, { recursive: true })
  return paths
}

export interface EnvironmentInput {
  readonly parent: Record<string, string | undefined>
  readonly paths: ProfilePaths
  readonly content: string
  readonly password: string
  readonly extra?: Record<string, string>
}

/**
 * Builds the isolated environment. Every path OpenCode would write to is inside
 * `paths.root`: the XDG roots it documents (`packages/util/src/global-roots.ts`),
 * the temp root, and the home it falls back to for anything else.
 */
export function environment(input: EnvironmentInput): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(input.parent)) {
    if (value === undefined) continue
    if (!KEEP.has(name.toUpperCase())) continue
    env[name] = value
  }
  Object.assign(env, {
    HOME: input.paths.home,
    USERPROFILE: input.paths.home,
    HOMEDRIVE: input.paths.root.slice(0, 2),
    HOMEPATH: input.paths.root.slice(2),
    TEMP: input.paths.tmp,
    TMP: input.paths.tmp,
    TMPDIR: input.paths.tmp,
    XDG_CONFIG_HOME: input.paths.config,
    XDG_DATA_HOME: input.paths.data,
    XDG_CACHE_HOME: input.paths.cache,
    XDG_STATE_HOME: input.paths.state,
    OPENCODE_TEST_HOME: input.paths.home,
    OPENCODE_CONFIG_CONTENT: input.content,
    OPENCODE_PASSWORD: input.password,
    OPENCODE_CLIENT: "vibe-agent-step0",
    // No catalogue download: the only provider in this profile is the plugin's.
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    // The disposable workspace must not pick up a project configuration.
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    NO_COLOR: "1",
    ...(input.extra ?? {}),
  })
  return env
}
