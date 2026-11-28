// Shared identifiers and wire constants for the vibe-agent provider.
//
// SPEC §3–§9. The provider is registered under PROVIDER_ID and its models are
// served by an installed `vibe-acp`; the package name only has to satisfy the
// `aisdk:` routing rule, it is never resolved from npm (research A §4.3, K Q1).

export const PLUGIN_ID = "opencode.vibe-agent"
export const PROVIDER_ID = "vibe-agent"
export const PROVIDER_NAME = "Vibe Agent"
export const PACKAGE_NAME = "opencode-vibe-agent"
/** `Provider.Info.package`; core strips the prefix before the `sdk` hook sees it. */
export const PROVIDER_PACKAGE = `aisdk:${PACKAGE_NAME}`

export const CLIENT_INFO = { name: "opencode-vibe-agent", version: "0.1.0" } as const

/** Request kind header, mirroring claude-agent's private convention (research A §4.2, K Q2). */
export const KIND_HEADER = "x-opencode-vibe-agent-kind"
/** Set by core itself (research A §5.3). */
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

/** Alias Vibe gives the bridge MCP server in `session/new`. */
export const MCP_SERVER = "opencode"
/** Prefix Vibe puts in front of every MCP tool name to form its display name. */
export const TOOL_PREFIX = "opencode_"
/** Route prefix Vibe reports in `_meta.tool_name` (P3: `mcp_opencode.slow`). */
export const TOOL_ROUTE = `mcp_${MCP_SERVER}`
export const TOOL_ROUTE_PREFIX = `${TOOL_ROUTE}.`

/** Vibe-facing (display) name of a bridged OpenCode tool. */
export function toolDisplayName(name: string): string {
  return TOOL_PREFIX + name
}

/**
 * Vibe normalizes a server tool's display name to an identifier before it keys
 * the permission table, so the MCP name itself stays identifier-safe. OpenCode
 * tool names are already snake_case; anything else is folded to `_` here so the
 * map back to the exact name stays reversible.
 */
export function mcpToolName(name: string): string {
  const safe = name.replace(/[^A-Za-z0-9_-]/g, "_")
  return safe.length > 0 ? safe : "tool"
}

/** Storage keys. `PluginHost.storage` namespaces them per plugin (research K Q1). */
export const STORAGE_CATALOG = "models"
export const STORAGE_RECORD_PREFIX = "sessions/"

/** `system_prompt_id` and the generated prompt file that must exist for it. */
export const SYSTEM_PROMPT_ID = "opencode"

/**
 * Vibe's own auto-compaction must never lead: OpenCode's compaction owns the
 * context (SPEC §5). "Highest allowed" is not published, and Vibe clamps an
 * out-of-range value to the model's own maximum with a warning, so a value above
 * every catalog context window is the safest reading (see the report).
 */
export const AUTO_COMPACT_THRESHOLD = 2_000_000

/**
 * Rust builtins Vibe keeps model-visible but must refuse (research J Q1). Gate G5
 * (Vibe 3.1.4) saw exactly these five offered to the model, and each was refused
 * at call time with `approvalSource: never`, also through `run_typescript`
 * (`file_system.*`). `skill` was refused without an entry. It is listed so the
 * denial does not rest on an unconfigured default.
 */
export const DENIED_NATIVE_TOOLS = ["bash", "read_file", "write_file", "edit", "skill"] as const

/** Reply for a bridge call whose tool is gone (claude-agent behaviour). */
export const GONE_TOOL_MESSAGE = "This tool is no longer available."
/** Reply for an id whose OpenCode outcome was never recorded (SPEC §7.2). */
export const UNKNOWN_OUTCOME_MESSAGE = "outcome unknown; not re-executed"
/** Reply after OpenCode cancelled the turn (SPEC §7.7). */
export const CANCELLED_MESSAGE = "Cancelled by user."
