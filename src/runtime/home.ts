// The plugin-owned Vibe home (SPEC §4.4, §9.2, §9.3, §9.8).
//
// Nothing here reads or writes `~/.vibe`. Every path is derived from the
// platform's local-data directory; the home is containment-checked on every
// launch; and the effective policy is pinned in the child environment, which
// ranks above every TOML layer and is skipped by Vibe's migrations.
//
// Two generated homes exist, both produced by this module: one for turns and one
// for discovery. They are separate so a discovery run's `set_config_option(model)`
// (which persists `active_model`) cannot rewrite a live turn's configuration.
// Neither is per session.

import { randomUUID } from "node:crypto"
import { lstatSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs"
import { mkdir, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path"
import {
  DENIED_ROUTES,
  DISCOVERY_HOME_DIR,
  ENABLED_TOOLS,
  HOME_DIR,
  PROVIDED_GROUP,
  UTILITY_TOOL,
} from "../config.ts"

export const APP_DIR = "opencode-vibe-agent"
export const CONFIG_FILE = "config.toml"
export const TRUSTED_FILE = "trusted_folders.toml"

export type HomeRole = "turn" | "discovery"

/**
 * Entries a reused home may not hold. This is deliberately this exact list and
 * not "anything unknown": Vibe creates its own caches here, and a fail-closed
 * check on those would make the provider unusable after one run.
 *
 * `hooks` is a prefix because Vibe loads `hooks.toml` and its variants; `.env` is
 * checked for any filesystem type because Vibe's environment layer loads it
 * before any config layer this plugin controls.
 */
const REFUSED_EXACT = ["plugins", "skills", "tools", "agents", "mcp_servers", "AGENTS.md"]
const REFUSED_PREFIX = ["hooks"]
const DOTENV = ".env"

/** The plugin's own directory: the home and everything else lives under it. */
export function dataRoot(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || join(home, "AppData", "Local")
    return join(base, APP_DIR)
  }
  const base = env.XDG_DATA_HOME || join(home, ".local", "share")
  return join(base, APP_DIR)
}

/** The generated home for one role, strictly inside `root`. */
export function homePath(root: string, role: HomeRole): string {
  return join(root, role === "discovery" ? DISCOVERY_HOME_DIR : HOME_DIR)
}

export class HomeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "HomeError"
  }
}

export class ForeignHomeError extends HomeError {
  constructor(home: string, entry: string) {
    super(
      `Vibe home ${home} contains ${entry}, which this plugin did not write. ` +
        `Delete the home to let the plugin recreate it.`,
    )
    this.name = "ForeignHomeError"
  }
}

export class UnsafeHomeError extends HomeError {
  constructor(home: string, reason: string) {
    super(`Refusing Vibe home ${home}: ${reason}.`)
    this.name = "UnsafeHomeError"
  }
}

function exists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

function isLink(path: string): boolean {
  const stats = lstatSync(path)
  if (stats.isSymbolicLink()) return true
  // Windows junctions are reparse points; current Node reports them as symbolic
  // links, older ones expose only `isJunction`.
  const junction = (stats as { isJunction?: () => boolean }).isJunction
  return typeof junction === "function" ? junction.call(stats) : false
}

/** Case-insensitive on Windows, exact elsewhere. */
function samePath(left: string, right: string): boolean {
  const a = resolve(left)
  const b = resolve(right)
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b
}

function inside(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path))
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel)
}

/**
 * The owned path and every launch-sensitive component must be real directories
 * and files, not links: a redirected home would be written by us and read by Vibe.
 */
function assertNoLinks(path: string, stopAt: string) {
  const parts = relative(resolve(stopAt), resolve(path)).split(sep).filter(Boolean)
  let current = resolve(stopAt)
  for (const part of parts) {
    current = join(current, part)
    if (!exists(current)) continue
    if (isLink(current)) throw new UnsafeHomeError(path, `${current} is a link or reparse point`)
    let real: string
    try {
      real = realpathSync.native(current)
    } catch {
      real = realpathSync(current)
    }
    if (!samePath(real, current)) throw new UnsafeHomeError(path, `${current} resolves to ${real}`)
  }
}

/**
 * The data root and every component above it must be real directories too: a
 * redirected root would put every check below it on the wrong side of a link.
 *
 * Windows ACLs cannot be read without native code, so the assumption is that the
 * user profile directory itself is trusted: this refuses redirection, not a
 * privileged writer.
 */
function assertRoot(root: string, home: string = root) {
  const absolute = resolve(root)
  const volume = parse(absolute).root
  const parts = relative(volume, absolute).split(sep).filter(Boolean)
  let current = volume
  for (const part of parts) {
    current = join(current, part)
    if (!exists(current)) return
    if (isLink(current)) throw new UnsafeHomeError(home, `${current} is a link or reparse point`)
    let real: string
    try {
      real = realpathSync.native(current)
    } catch {
      real = realpathSync(current)
    }
    if (!samePath(real, current)) throw new UnsafeHomeError(home, `${current} resolves to ${real}`)
  }
}

function assertContainment(root: string, home: string) {
  if (!isAbsolute(root)) throw new UnsafeHomeError(home, `the data root ${root} is not absolute`)
  if (!isAbsolute(home)) throw new UnsafeHomeError(home, "the home path is not absolute")
  if (!inside(root, home)) throw new UnsafeHomeError(home, `it is not a child of the data root ${root}`)
  assertRoot(root, home)
  assertNoLinks(home, root)
}

/** A home another principal can write is not private: Vibe would load it. */
function assertPrivate(home: string) {
  if (process.platform === "win32") return
  let stats
  try {
    stats = statSync(home)
  } catch {
    return
  }
  const uid = process.getuid?.()
  if (uid !== undefined && stats.uid !== uid) throw new UnsafeHomeError(home, "it is owned by another user")
  if ((stats.mode & 0o022) !== 0) throw new UnsafeHomeError(home, "it is writable by other users")
}

function assertOwned(home: string) {
  for (const entry of readdirSync(home)) {
    const refused =
      entry === DOTENV ||
      REFUSED_EXACT.includes(entry) ||
      REFUSED_PREFIX.some((prefix) => entry.startsWith(prefix))
    if (refused) throw new ForeignHomeError(home, entry)
  }
  if (isUserVibeHome(home)) {
    throw new UnsafeHomeError(home, "it is inside the user's own Vibe home")
  }
}

async function writeOwned(path: string, contents: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  // A planted link at the destination would be followed by an ordinary write,
  // and the refusal would come too late.
  if (exists(path) && isLink(path)) {
    throw new UnsafeHomeError(path, "the destination is a link or reparse point")
  }
  // A uniquely created file in the same directory, then an atomic rename: the
  // destination is never truncated in place.
  const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`)
  await writeFile(temp, contents, { encoding: "utf8", mode: 0o600, flag: "wx" })
  try {
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
  if (isLink(path)) throw new UnsafeHomeError(path, "the written file became a link")
}

/** `~/.vibe` must never be produced by `homePath` (checked in tests and gates). */
export function isUserVibeHome(path: string, home: string = homedir()): boolean {
  const userHome = join(home, ".vibe")
  return samePath(path, userHome) || inside(userHome, path)
}

/**
 * Every tool route, as the environment layer receives it. `read_file`,
 * `write_file` and `edit` may act and always ask; everything else is refused.
 * The shell allowlists are explicitly empty so no built-in prefix can auto-approve
 * a command even if a `never` pin were lifted.
 */
export function toolPolicy(utility: boolean): Record<string, Record<string, unknown>> {
  const denied = { permission: "never", allowlist: [], denylist: [] }
  const policy: Record<string, Record<string, unknown>> = {}
  for (const name of DENIED_ROUTES) {
    policy[name] = { ...denied }
    // Provided routes are also published under Vibe's `vibe.<name>` group.
    policy[`${PROVIDED_GROUP}.${name}`] = { ...denied }
  }
  // The permitted set is written last, so a route that appears in both lists is
  // refused: only the file tools may act, and only when they can ask.
  for (const name of ENABLED_TOOLS) {
    policy[name] = utility ? { ...denied } : { permission: "ask", allowlist: [], denylist: [] }
  }
  return policy
}

/** The native catalogue: the file tools for a turn, a harmless entry for utility. */
export function enabledTools(utility: boolean): string[] {
  return utility ? [UTILITY_TOOL] : [...ENABLED_TOOLS]
}

/**
 * The generated `config.toml`. It holds the same policy the environment pins, as
 * a lower layer that survives an environment value Vibe discards, and it has no
 * `allowlist` anywhere: both shell migrations return early when the editable TOML
 * layer has no bash allowlist, so nothing can be inserted behind the pins.
 */
export function configToml(utility: boolean): string {
  const lines = [
    "# Generated by opencode-vibe-agent on every launch. Do not edit.",
    "include_project_context = false",
    "enable_connectors = false",
    "enable_mcp = false",
    "enable_subagents = false",
    "enable_background_processes = false",
    "enable_auto_approve = false",
    "bypass_tool_permissions = false",
    "auto_worktree = false",
    'outside_workdir = "ask"',
    `enabled_tools = [${enabledTools(utility).map((name) => JSON.stringify(name)).join(", ")}]`,
    "",
  ]
  for (const [name, table] of Object.entries(toolPolicy(utility))) {
    lines.push(`[tools.${JSON.stringify(name)}]`, `permission = ${JSON.stringify(table.permission)}`, "")
  }
  return lines.join("\n")
}

export interface PrepareInput {
  readonly root: string
  readonly home: string
  /** Utility and discovery homes are generated with every route refused. */
  readonly utility: boolean
}

/**
 * Refuses a foreign home, deletes the trust store, and rewrites the generated
 * configuration. Runs before every launch, for turns and discovery alike.
 */
export async function prepare(input: PrepareInput): Promise<void> {
  assertContainment(input.root, input.home)
  if (exists(input.home)) {
    const stats = lstatSync(input.home)
    if (!stats.isDirectory()) throw new UnsafeHomeError(input.home, "it is not a directory")
    assertPrivate(input.home)
  }
  await mkdir(input.home, { recursive: true, mode: 0o700 })
  // Re-checked after creation: the directory must still be ours and unlinked.
  assertNoLinks(input.home, input.root)
  assertPrivate(input.home)
  assertOwned(input.home)
  const trusted = join(input.home, TRUSTED_FILE)
  if (exists(trusted)) rmSync(trusted, { force: true })
  await writeOwned(join(input.home, CONFIG_FILE), configToml(input.utility))
}

/**
 * Variables whose presence would let Vibe select a credential or an endpoint
 * other than the keyring. `MISTRAL_API_KEY` is the one its provider config names;
 * the rest are the endpoint and domain names a runtime build could read, and
 * `VIBE_CLI_OIDC_ENABLED` is covered by the `VIBE_` prefix below. Dropping a name
 * is not reading a secret: only names are inspected, never values.
 */
export const CREDENTIAL_VARS = [
  "MISTRAL_API_KEY",
  "MISTRAL_API_BASE",
  "MISTRAL_API_HOSTS",
  "MISTRAL_API_ORIGIN",
  "MISTRAL_SERVER_URL",
  "MISTRAL_DOMAIN",
] as const

/** Interpreters and loaders read behavior from the environment. */
const DROPPED_EXACT = [
  "NODE_OPTIONS",
  "NODE_PATH",
  "PYTHONSTARTUP",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "SENTRY_DSN",
  ...CREDENTIAL_VARS,
]
const DROPPED_PREFIXES = ["VIBE_", "PYTHON", "DYLD_", "UV_"]

/** What the child needs to know besides the pinned policy. */
export interface ChildEnvInput {
  readonly base: NodeJS.ProcessEnv
  readonly home: string
  readonly utility: boolean
}

/**
 * The child environment: inherited, minus every `VIBE_*` variable, minus the
 * interpreter and loader overrides, minus every credential and endpoint name
 * Vibe's selection reads, plus this plugin's own home and the pinned policy.
 *
 * The rest of the user environment is kept because Vibe's keyring integration
 * reads it. Windows environment names are case-insensitive.
 */
export function childEnv(input: ChildEnvInput): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(input.base)) {
    if (value === undefined) continue
    const upper = key.toUpperCase()
    if (DROPPED_PREFIXES.some((prefix) => upper.startsWith(prefix))) continue
    if (DROPPED_EXACT.includes(upper)) continue
    env[key] = value
  }
  env.VIBE_HOME = input.home
  env.VIBE_ENABLED_TOOLS = JSON.stringify(enabledTools(input.utility))
  env.VIBE_TOOLS = JSON.stringify(toolPolicy(input.utility))
  env.VIBE_OUTSIDE_WORKDIR = "ask"
  env.VIBE_BYPASS_TOOL_PERMISSIONS = "false"
  env.VIBE_ENABLE_AUTO_APPROVE = "false"
  env.VIBE_ENABLE_SUBAGENTS = "false"
  env.VIBE_ENABLE_BACKGROUND_PROCESSES = "false"
  env.VIBE_ENABLE_CONNECTORS = "false"
  env.VIBE_ENABLE_MCP = "false"
  env.VIBE_AUTO_WORKTREE = "false"
  env.VIBE_INCLUDE_PROJECT_CONTEXT = "false"
  return env
}

/**
 * The credential origin, established before inference (SPEC §9.8). The official
 * mode is Vibe's own keyring flow; anything that could select an environment key,
 * an OIDC session or another endpoint is a refusal rather than a fallback. The
 * check reads names only.
 */
export type CredentialMode = { readonly mode: "keyring" } | { readonly refused: string }

export function credentialMode(env: Record<string, string>): CredentialMode {
  const names = new Set(Object.keys(env).map((name) => name.toUpperCase()))
  for (const name of [...CREDENTIAL_VARS, "VIBE_CLI_OIDC_ENABLED"]) {
    if (!names.has(name)) continue
    return {
      refused:
        `vibe-agent: ${name} is set, so Vibe could select a different credential origin than its ` +
        `keyring. Unset it and run the official \`vibe --setup\` flow; the worker never reads or copies keys.`,
    }
  }
  return { mode: "keyring" }
}
