// The plugin's TUI entrypoint (D8, ARCHITECTURE §3.1).
//
// The server part has no way to tell a user anything: its Effect context carries
// `event` (subscribe only) and `rpc`, and no UI surface. So the one sentence a user must
// not miss — the runtime is missing or too old, here is the command — is shown here,
// where a TUI plugin does have `ui.toast.show`.

import type { Plugin } from "@opencode/plugin/tui"
import { PLUGIN_ID } from "./config.ts"
import { resolveRuntime } from "./runtime/locate.ts"

export interface StartupToast {
  readonly title: string
  readonly message: string
}

/**
 * What one TUI startup says, or `undefined` when there is nothing to say. This runs the
 * same `resolveRuntime` activation runs: a second read of the same facts, not a second
 * copy of the rule — and one `--version` spawn, bounded, at startup only, awaited so
 * the TUI's own loop is never frozen while the runtime answers.
 */
export async function startupToast(
  options: unknown,
  locate: Parameters<typeof resolveRuntime>[0] = {},
): Promise<StartupToast | undefined> {
  // SAFETY: the TUI hands the plugin its own `options`; this reads one field of it.
  const raw = (options as { binary?: unknown } | undefined)?.binary
  const binary = typeof raw === "string" && raw.length > 0 ? raw : undefined
  const resolved = await resolveRuntime(binary === undefined ? locate : { ...locate, binary })
  if (resolved.runtime !== undefined) return undefined
  return {
    title: "Vibe Agent",
    message:
      `${resolved.error}\n\n` +
      "The Vibe provider stays registered with one placeholder model; select it in a session for the full steps.",
  }
}

// Written against `Definition` rather than through `Plugin.define`, which only returns
// its argument: the package's TUI entry re-exports Solid helpers, and their `solid-js`
// peer exists only inside the host, so importing it here would make this module demand
// the host's dependencies.
const plugin: Plugin.Definition = {
  id: PLUGIN_ID,
  setup: async ({ ui, options }) => {
    const toast = await startupToast(options)
    if (toast !== undefined) ui.toast.show({ variant: "error", duration: 20_000, ...toast })
  },
}

export default plugin
