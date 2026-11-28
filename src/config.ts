// Shared identifiers and constants for the Vibe Worker Provider (SPEC v0.4 §3, §9).
//
// The provider is registered under PROVIDER_ID, and each of its models is served
// by an installed `vibe-acp`; the package name only has to satisfy the `aisdk:`
// routing rule, it is never resolved from npm (research A §4.3, K Q1).

export const PLUGIN_ID = "opencode.vibe-agent"
export const PROVIDER_ID = "vibe-agent"
export const PROVIDER_NAME = "Vibe Agent"
export const PACKAGE_NAME = "opencode-vibe-agent"
/** `Provider.Info.package`; core strips the prefix before the `sdk` hook sees it. */
export const PROVIDER_PACKAGE = `aisdk:${PACKAGE_NAME}`

/** Honest client identity: Vibe reports it upstream, so it is never spoofed. */
export const CLIENT_INFO = { name: "opencode-vibe-agent", version: "0.1.0" } as const

/**
 * Provider-scoped request headers. `kind`, `agent` and `request` are the public
 * `model.request` handoff (SPEC §9.6); the session id is set by core itself. All
 * four are validated on ingress and bound to the turn. `request` is a
 * per-`model.request` correlation id: the handoff stores exactly one binding under
 * it and the model deletes it on ingress, so two requests on one session can never
 * read each other's binding.
 */
export const KIND_HEADER = "x-opencode-vibe-agent-kind"
export const AGENT_HEADER = "x-opencode-vibe-agent-agent"
export const REQUEST_HEADER = "x-opencode-vibe-agent-request"
export const SESSION_HEADER = "x-opencode-session-id"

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

/** Only a primary request may run with a native tool catalogue (SPEC §3.1). */
export function isPrimary(kind: SessionKind): boolean {
  return kind === "primary"
}

/** Storage keys. `PluginHost.storage` namespaces them per plugin. */
export const STORAGE_CATALOG = "models"
export const STORAGE_ADMISSION = "admission/"

/** The approval mode every Vibe session is switched to before its prompt. */
export const APPROVAL_MODE = "ask"

/**
 * The positive native catalogue (SPEC §9.2). Vibe keeps every other Rust
 * builtin visible to the model, so this list and the `never` pins are both
 * needed: the list decides what is offered, the pins decide what can act.
 */
export const ENABLED_TOOLS = ["read_file", "write_file", "edit"] as const

/**
 * The utility profile names one harmless entry that does not exist. An empty
 * `enabled_tools` is the default and therefore not deny-all, so it is never
 * used for a utility turn (SPEC §9.3).
 */
export const UTILITY_TOOL = "vibe_worker_utility_has_no_tool"

/**
 * Every route pinned to `permission = "never"`. Shell is disabled in v0.1.0
 * unconditionally (§9.1), the provided/session/project routes are the ones the
 * reviewer named in B1, and the programmatic surface belongs to them because a
 * `run_typescript` program is one call that can reach any of them.
 */
export const DENIED_ROUTES = [
  // Native and shell routes.
  "bash",
  "git_bash",
  "powershell",
  "grep",
  "skill",
  "web_fetch",
  "web_search",
  "task",
  "ask_user_question",
  "todo",
  // The programmatic surface.
  "search_tool_functions",
  "run_typescript",
  // Provided routes: session, project, worktree, goals, cron, scratchpad.
  "unified_harness_scratchpad",
  "cron",
  "start_session",
  "list_sessions",
  "read_session",
  "send_to_session",
  "archive_sessions",
  "restore_sessions",
  "mark_sessions_seen",
  "list_projects",
  "move_to_project",
  "enter_worktree",
  "get_goal",
  "create_goal",
  "update_goal",
] as const

/** Provided routes are also published under Vibe's `vibe.<name>` group. */
export const PROVIDED_GROUP = "vibe"

/** The generated home is the only Vibe state this plugin owns (SPEC §4.4). */
export const HOME_DIR = "vibe"
/** Discovery gets its own generated home so it cannot rewrite a live turn's. */
export const DISCOVERY_HOME_DIR = "discovery"
