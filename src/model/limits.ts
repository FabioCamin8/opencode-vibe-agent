// The models' context windows, from Vibe's own catalogue (ARCHITECTURE §3.7).
//
// ACP publishes no window: neither `initialize` nor `session/new` carries one, and
// Vibe's only other size — the one it sends with `usage_update` — is its compaction
// budget, not the model's window (ARCHITECTURE §3.6). Publishing `Model.Info.default()`
// instead means every model claims OpenCode's generic 200000, so this reads the
// catalogue Vibe itself fetched: `<vibe home>/model_catalog_cache.json`, its
// `max_context_length` per model. It is read, never written, and it stays outside
// the plugin's own storage.
//
// Nothing is inferred. A model the catalogue does not list, or one whose id is
// claimed by several entries with different windows, keeps OpenCode's default and
// is reported as unknown rather than guessed.

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

/** What a model's catalogue entry says about its window, when it says anything. */
export interface Limits {
  /** The model's own window in tokens, or `undefined` when it is not established. */
  context(modelID: string): number | undefined
}

export interface LimitsInput {
  readonly env?: NodeJS.ProcessEnv
  /** The Vibe home; `VIBE_HOME` and then `~/.vibe`, as the runtime resolves it. */
  readonly home?: string
  /** Read seam: a test speaks for the file without one existing. */
  readonly read?: (path: string) => string
}

const NOTHING: Limits = { context: () => undefined }

/**
 * Reads the catalogue once. Every failure — no file, unreadable file, no
 * catalogue in it — means "no limits", never a failed discovery: the provider
 * works without them, it only publishes OpenCode's default window.
 */
export function readLimits(input: LimitsInput = {}): Limits {
  const home = input.home ?? (input.env?.VIBE_HOME || join(homedir(), ".vibe"))
  const read = input.read ?? ((path: string) => readFileSync(path, "utf8"))
  let text: string
  try {
    text = read(join(home, "model_catalog_cache.json"))
  } catch {
    return NOTHING
  }
  return parseLimits(text)
}

/** The parsing half of `readLimits`, so the rules are testable without a file. */
export function parseLimits(text: string): Limits {
  let document: unknown
  try {
    document = JSON.parse(text)
  } catch {
    return NOTHING
  }
  const entries = catalogEntries(document)
  // An exact id always wins; an alias is only used when exactly one distinct
  // window is claimed for it, so an account that runs both the metered and the
  // free variant of a model is never given the wrong one silently. Two entries
  // claiming the same exact id with different windows are a conflict, not a race
  // for the last one: that id is unknown, and it never falls through to an alias
  // that would answer with a window another entry guessed.
  const byID = new Map<string, number | null>()
  const byAlias = new Map<string, number | null>()
  for (const entry of entries) {
    const id = identifier(entry["id"])
    const window = tokens(entry["max_context_length"])
    if (id === undefined || window === undefined) continue
    const previous = byID.get(id)
    if (previous === undefined) byID.set(id, window)
    else if (previous !== window) byID.set(id, null)
    for (const alias of aliases(entry["aliases"])) {
      const claimed = byAlias.get(alias)
      if (claimed === undefined) byAlias.set(alias, window)
      else if (claimed !== window) byAlias.set(alias, null)
    }
  }
  return {
    context: (modelID) => {
      const exact = byID.get(modelID)
      if (exact !== undefined) return exact ?? undefined
      return byAlias.get(modelID) ?? undefined
    },
  }
}

/** Every `payload.models` array in the cache document, whatever its key. */
function catalogEntries(document: unknown): Array<Record<string, unknown>> {
  if (!document || typeof document !== "object" || Array.isArray(document)) return []
  const entries: Array<Record<string, unknown>> = []
  for (const value of Object.values(document as Record<string, unknown>)) {
    const models = (value as { payload?: { models?: unknown } } | undefined)?.payload?.models
    if (!Array.isArray(models)) continue
    for (const model of models) {
      if (model && typeof model === "object" && !Array.isArray(model)) entries.push(model as Record<string, unknown>)
    }
  }
  return entries
}

function aliases(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((alias): alias is string => typeof alias === "string" && alias.length > 0)
}

function identifier(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function tokens(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined
}
