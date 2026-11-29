// Shared identifiers and constants (ARCHITECTURE §3.1, §3.3, §3.7, §4.4).
//
// The provider is registered under PROVIDER_ID, and each of its models is served
// by an installed `vibe-acp`; the package name only has to satisfy the `aisdk:`
// routing rule, it is never resolved from npm.

export const PLUGIN_ID = "opencode.vibe-agent"
export const PROVIDER_ID = "vibe-agent"
export const PROVIDER_NAME = "Vibe Agent"
export const PACKAGE_NAME = "opencode-vibe-agent"
/** `Provider.Info.package`; core strips the prefix before the `sdk` hook sees it. */
export const PROVIDER_PACKAGE = `aisdk:${PACKAGE_NAME}`

/** Honest client identity: Vibe reports it upstream, so it is never spoofed. */
export const CLIENT_INFO = { name: "opencode-vibe-agent", version: "0.1.0" } as const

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
