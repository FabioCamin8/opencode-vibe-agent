// Shared identifiers and constants (ARCHITECTURE §3.1, §3.3, §3.7, §4.4).
//
// The provider is registered under PROVIDER_ID, and each of its models is served
// by an installed `vibe-acp`; the package name only has to satisfy the `aisdk:`
// routing rule, it is never resolved from npm.

import { readFileSync } from "node:fs"

export const PLUGIN_ID = "opencode.vibe-agent"
export const PROVIDER_ID = "vibe-agent"
export const PROVIDER_NAME = "Vibe Agent"
export const PACKAGE_NAME = "opencode-vibe-agent"
/** `Provider.Info.package`; core strips the prefix before the `sdk` hook sees it. */
export const PROVIDER_PACKAGE = `aisdk:${PACKAGE_NAME}`

/**
 * The version this package ships as, read from its own manifest the way `bridge.mjs`
 * reads it for its `serverInfo`: a release bump is the only edit, so a version the
 * wire claims can never disagree with the package it came from.
 */
function manifestVersion(): string {
  try {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
    return typeof manifest.version === "string" ? manifest.version : "0.0.0"
  } catch {
    return "0.0.0"
  }
}

/** Honest client identity: Vibe reports it upstream, so it is never spoofed. */
export const CLIENT_INFO = { name: PACKAGE_NAME, version: manifestVersion() } as const

/**
 * The two provider-scoped request headers this plugin adds (ARCHITECTURE §3.3). The
 * session id is set by core itself on every `model.request`
 * (`packages/core/src/session/model-request.ts:323`); `kind` is what the
 * `model.request` hook marks so a title, compaction or generate request can be
 * refused with a clear error, and `agent` is the effective OpenCode agent the
 * permission relay asserts with.
 */
export const KIND_HEADER = "x-opencode-vibe-agent-kind"
export const AGENT_HEADER = "x-opencode-vibe-agent-agent"
export const SESSION_HEADER = "x-opencode-session-id"

/**
 * The live plugin generation serving the request. The current generation's
 * `model.request` hook writes its id, so a cached language model — OpenCode keeps
 * one per location across a plugin reload — resolves the live runtime instead of
 * the disposed one it captured.
 */
export const ROUTE_HEADER = "x-opencode-vibe-agent-generation"

export type SessionKind = "primary" | "compaction" | "title" | "generate"

export function parseKind(value: string | undefined): SessionKind | undefined {
  switch (value) {
    case "primary":
    case "compaction":
    case "title":
    case "generate":
      return value
    default:
      return undefined
  }
}

/**
 * The OpenCode setting a non-primary request has to change (ARCHITECTURE §3.3). Vibe
 * keeps its own title and compaction, and a secondary Vibe session is still an
 * agent session, so neither is served here. The keys are OpenCode V2's own agent
 * selections (`packages/schema/src/config/agent.ts:12`): the legacy `small_model`
 * is migrated to `agents.title.model` only (`core/src/config/normalize.ts:137-146`),
 * and a compaction summary runs on the `compaction` agent's model
 * (`core/src/session/compaction.ts:283-292`).
 */
export const UTILITY_SETTING: Readonly<Record<Exclude<SessionKind, "primary">, string>> = {
  title: "`agents.title.model` to a non-Vibe model",
  compaction: "`agents.compaction.model` to a non-Vibe model",
  generate: "the model of the caller",
}

/**
 * Vibe's approval policies as ACP session modes (`.upstream/mistral-vibe/vibe/core/agents/models.py:21-25`),
 * exposed as the per-model `mode` option (ARCHITECTURE §4.4). `ask` is this plugin's
 * default, not Vibe's.
 */
export const APPROVAL_MODES = ["ask", "accept-edits", "smart-approve", "auto-approve"] as const
export type ApprovalMode = (typeof APPROVAL_MODES)[number]
export const DEFAULT_APPROVAL_MODE: ApprovalMode = "ask"

export function parseMode(value: unknown): ApprovalMode {
  return APPROVAL_MODES.find((mode) => mode === value) ?? DEFAULT_APPROVAL_MODE
}

/** Storage keys. `PluginHost.storage` namespaces them per plugin. */
export const STORAGE_CATALOG = "models"
/** `opencodeSessionId → { vibeSessionId, seen }` (ARCHITECTURE §3.1). */
export const STORAGE_SESSION = "session/"

/**
 * OpenCode tools whose capability Vibe already covers with its own built-ins, so
 * bridging them would only give the model two ways to do one thing: `bash` and `shell`
 * (Vibe's shell tools — OpenCode 2.4.3 names its shell tool `shell`, and `bash` stays
 * for older hosts), `read`/`write`/`edit` and `patch`/`multiedit`/`apply_patch`
 * (`read_file`, `write_file`, `edit`), `grep`/`glob`/`list` (`grep` and the shell —
 * Vibe has no separate glob or list tool), `webfetch`/`websearch` (`web_fetch`,
 * `web_search`). Closed on purpose: this is the one list that decides what can never
 * be advertised, and OpenCode's `task` is in it because delegation is exposed as the
 * bridged `subagent` instead. `todowrite`, `question` and `skill` are deliberately
 * absent although Vibe has `todo`, `ask_user_question` and `skill`: OpenCode's
 * versions render in OpenCode's UI and read OpenCode's skill folders, so they are
 * advertised and the model is steered toward them. OpenCode's `execute` (Code Mode,
 * which runs JavaScript against a tool catalog) is absent too: Vibe has nothing like it.
 */
export const NATIVE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "bash",
  "shell",
  "read",
  "write",
  "edit",
  "patch",
  "multiedit",
  "apply_patch",
  "grep",
  "glob",
  "list",
  "webfetch",
  "websearch",
  "task",
])

/**
 * The leading sentence prefixed to the advertised description of a host tool, so the
 * model reads it before the host's own words, for either of two reasons: a capability
 * Vibe also has natively, where the host's version is the one to pick — OpenCode's
 * `todowrite`, `question` and `skill` render in the user's interface and read OpenCode's
 * own skill folders, while Vibe's `todo`, `ask_user_question` and `skill` act on none of
 * that — or, for `subagent`, a background child whose result the model cannot see inside
 * its own turn: OpenCode runs the child in the background and its result arrives as a
 * new message only after the turn ends, so the model must not wait or poll for it (live,
 * it parked on its native `self.wait` for up to 5 minutes).
 *
 * `subagent`'s steer also says what the call takes, because the host's own schema sends
 * the model looking for a `models` tool that this request cannot carry: OpenCode publishes
 * `models` as a CodeMode tool (`tool/plugin/opencode.ts:234`), reachable only as
 * `tools.opencode.models` inside `execute`, so it is advertised under no name of its own.
 * Live, a parent spent six tool searches and several `opencode models` shell runs working
 * that out. The route is verified in live run live-20261202115048: `execute` returned the
 * model list for `{ provider: "vibe-agent", query: "deepseek" }`, and an unknown id failed
 * with `Model "vibe-agent/no-such-model" is not available.` (`tool/plugin/subagent.ts:88`).
 *
 * Closed on purpose — a name absent here is advertised with the host's description
 * untouched.
 */
export const TOOL_STEERS: Readonly<Record<string, string>> = {
  todowrite: "Use this instead of your built-in `todo` tool: it is shown in the user's OpenCode interface.",
  question:
    "Use this instead of your built-in `ask_user_question` tool: it is shown in the user's OpenCode interface.",
  skill:
    "Use this instead of your built-in `skill` tool: it reads OpenCode's own registry, including every skill listed " +
    "in these instructions, so a skill your own list does not carry still loads here.",
  subagent:
    "The child runs in the background and its result arrives as a new message only after this turn ends. " +
    "Do not wait or poll for it, including with your own wait tool: finish your remaining steps and end the turn. " +
    "`model` is `provider/model` or `provider/model#variant`: pass one the user names exactly as given, and leave " +
    "`model` out otherwise so the child runs on the agent's own model. " +
    "`agent` must be a subagent this setup offers (`general` and `explore` are OpenCode's built-ins); a primary " +
    "agent cannot be a child. " +
    'When an id is unclear and `execute` is among these tools, look it up with `await tools.opencode.models({ ' +
    'provider, query })` inside it; a wrong id fails the call with `Model "<provider>/<id>" is not available.` ' +
    "The bundled `vibe-agent-host-tools` skill maps every host tool and the full call: load it with the bridged " +
    "`skill` tool under that id.",
}

/**
 * What a `hostTools` option means (ARCHITECTURE §4.6): absent is the default, which
 * is on; `null` and `[]` are the explicit off switch; an array is an allowlist. A
 * name that Vibe already has natively can never be bridged, so naming one is a
 * configuration error and fails activation — a narrowing typo cannot be detected any
 * more now that the tool set comes from the host, and that is documented.
 */
export type HostToolsDecision =
  | { readonly mode: "default" }
  | { readonly mode: "off" }
  | { readonly mode: "allow"; readonly tools: readonly string[] }

export function decideHostTools(value: unknown): HostToolsDecision {
  if (value === undefined) return { mode: "default" }
  if (value === null) return { mode: "off" }
  if (!Array.isArray(value)) {
    throw new Error("vibe-agent: the `hostTools` plugin option must be an array of host tool names")
  }
  const tools: string[] = []
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0) {
      throw new Error(`vibe-agent: every entry of \`hostTools\` must be a non-empty string, got ${JSON.stringify(entry)}`)
    }
    if (!tools.includes(entry)) tools.push(entry)
  }
  if (tools.length === 0) return { mode: "off" }
  const native = tools.filter((tool) => NATIVE_TOOL_NAMES.has(tool))
  if (native.length > 0) {
    throw new Error(
      `vibe-agent: ${native.map((tool) => JSON.stringify(tool)).join(", ")} in \`hostTools\` is never bridged: ` +
        "Vibe already has a native tool for it, and the delegation tool you may mean is `subagent`",
    )
  }
  return { mode: "allow", tools }
}

/**
 * The name of the private stdio MCP server that exposes the allowlisted host
 * tools to Vibe. Vibe announces its tools as `mcp_<name>.<tool>` with the name
 * sanitised, so this name fixes the wire prefix the permission relay matches.
 */
export const BRIDGE_SERVER = "opencode-host"

/**
 * The provider-option key the `context` hook uses to carry the background
 * notification ids of one request to `doStream` (ARCHITECTURE §3.9). Core wraps
 * every non-generation option key under the provider id, so the model reads it
 * back as `providerOptions["vibe-agent"][WAKE_CHANNEL]`.
 */
export const WAKE_CHANNEL = "wakes"

/**
 * The two placeholder models a resolution failure registers (D8, ARCHITECTURE §3.1).
 * The ids are fixed strings so the sentence a user pastes into a support report is
 * greppable, and so `PLACEHOLDER_TEXT[id]` can be the whole lookup the language model
 * needs — no runtime, no session, no headers.
 */
export const VIBE_NOT_INSTALLED = "vibe-not-installed"
export const VIBE_OUTDATED = "vibe-outdated"
export type PlaceholderID = typeof VIBE_NOT_INSTALLED | typeof VIBE_OUTDATED

/**
 * What a request to a placeholder model answers. It is ordinary assistant text, not an
 * `error` stream part: an error part fails the step in one surface and shows nothing
 * useful in the other, while a text answer reads the same in the TUI and the GUI.
 */
export const PLACEHOLDER_TEXT: Readonly<Record<PlaceholderID, string>> = {
  [VIBE_NOT_INSTALLED]:
    "This provider has no model yet, because no `vibe-acp` runtime was found on this machine.\n\n" +
    "Fix it in one command, then restart OpenCode:\n\n" +
    "    uv tool install mistral-vibe\n" +
    "    vibe --setup\n\n" +
    "If your runtime lives somewhere else — another drive, a pinned version, a venv — set the plugin option " +
    "`binary` to its absolute path, or set `VIBE_ACP_PATH` in the environment OpenCode starts from. " +
    "`uv tool upgrade mistral-vibe` updates an existing install. This plugin never downloads a runtime.",
  [VIBE_OUTDATED]:
    "This provider has no model yet, because the `vibe-acp` runtime installed here is older than the version " +
    "this build is written against.\n\n" +
    "Fix it in one command, then restart OpenCode:\n\n" +
    "    uv tool upgrade mistral-vibe\n\n" +
    "If you keep several installs, point the plugin option `binary` (or `VIBE_ACP_PATH`) at the newer one. " +
    "The version this build needs is named in the `runtime.placeholder` line OpenCode logged at startup.",
}
