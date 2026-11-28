// Dynamic model and thinking discovery (SPEC §3, §9.8).
//
// A dedicated generated home runs one throwaway session in an empty directory:
// `session/new`, one `set_config_option(model)` to make Vibe load the remote
// catalog, then per model its advertised thinking levels. Model ids are never
// hardcoded here, and no inference happens: the catalogue is what Vibe offers.
//
// The launch path is the turn's, not a second one: the same generated home, the
// same environment policy, the same credential-origin check and the same
// contained child. A discovery child that cannot be contained is refused exactly
// as a turn's is.

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AcpClient, type ConfigOption } from "./acp/client.ts"
import { childEnv, credentialMode, homePath, prepare } from "./runtime/home.ts"
import type { SpawnSeam, Teardown } from "./runtime/process.ts"

export interface CatalogModel {
  readonly id: string
  readonly name: string
  /** The thinking levels Vibe advertises for this model, in its order. */
  readonly thinking: string[]
}

export interface DiscoverInput {
  readonly binary: string
  readonly args?: readonly string[]
  /** The plugin's data root; the generated discovery home sits strictly inside. */
  readonly root: string
  readonly env: NodeJS.ProcessEnv
  readonly seam?: SpawnSeam
  /** Teardown: a starting discovery child is closed instead of awaited. */
  readonly signal?: AbortSignal
}

export class DiscoveryRefused extends Error {
  constructor(message: string) {
    super(message)
    this.name = "DiscoveryRefused"
  }
}

export async function discover(input: DiscoverInput): Promise<CatalogModel[]> {
  const cwd = mkdtempSync(join(tmpdir(), "vibe-agent-discovery-"))
  const home = homePath(input.root, "discovery")
  try {
    await prepare({ root: input.root, home, utility: true })
    const env = childEnv({ base: input.env, home, utility: true })
    const credential = credentialMode(env)
    if ("refused" in credential) throw new DiscoveryRefused(credential.refused)

    const client = AcpClient.start({
      binary: input.binary,
      ...(input.args ? { args: input.args } : {}),
      ...(input.seam ? { seam: input.seam } : {}),
      cwd,
      env,
      onUpdate: () => {},
      // Discovery never prompts, so nothing may ever be approved here.
      onPermission: async () => "cancelled",
    })
    const onAbort = () => {
      void client.close().catch(() => {})
    }
    input.signal?.addEventListener("abort", onAbort, { once: true })
    try {
      if (input.signal?.aborted) throw new DiscoveryRefused("vibe-agent: discovery was stopped")
      await client.initialize()
      const session = await client.newSession(cwd)
      let options = session.configOptions ?? []
      let models = selectValues(options, "model")
      // The first advertisement can predate the remote catalog; one write loads it.
      const loaded = models.length === 0 ? undefined : await client.setConfigOption(session.sessionId, "model", models[0]!)
      if (loaded) {
        options = loaded.configOptions ?? options
        const refreshed = selectValues(options, "model")
        if (refreshed.length > 0) models = refreshed
      }

      const catalog: CatalogModel[] = []
      let current = options
      for (const id of models) {
        if (id !== currentModel(current)) {
          const response = await client.setConfigOption(session.sessionId, "model", id)
          current = response.configOptions ?? current
        }
        const name = optionValueName(current, "model", id) ?? id
        catalog.push({ id, name, thinking: selectValues(current, "thinking") })
      }
      // Confirmed before the catalogue is handed back: an unproven teardown is an
      // error here, never a discarded note. The `finally` close is a no-op then.
      await confirmedGone(client)
      return catalog
    } finally {
      input.signal?.removeEventListener("abort", onAbort)
      await client.close().catch(() => {})
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

function option(options: readonly ConfigOption[], id: string): ConfigOption | undefined {
  return options.find((candidate) => candidate.id === id)
}

/**
 * Closes the discovery child and refuses when its tree cannot be proven gone: the
 * catalogue would otherwise describe a session whose orphan is still running.
 */
async function confirmedGone(client: AcpClient): Promise<void> {
  const teardown: Teardown | undefined = await client.close().catch(() => undefined)
  if (teardown && !teardown.confirmed) {
    throw new DiscoveryRefused(
      `vibe-agent: the discovery process tree could not be confirmed gone (${teardown.note ?? "unknown reason"}). ` +
        "The Job Object's kill-on-close remains in effect.",
    )
  }
}

function selectValues(options: readonly ConfigOption[], id: string): string[] {
  const found = option(options, id)
  if (!found || !Array.isArray(found.options)) return []
  const values: string[] = []
  for (const entry of found.options) {
    if (typeof entry?.value === "string" && entry.value.length > 0) values.push(entry.value)
  }
  return values
}

function optionValueName(options: readonly ConfigOption[], id: string, value: string): string | undefined {
  const found = option(options, id)
  return found?.options?.find((entry) => entry.value === value)?.name
}

function currentModel(options: readonly ConfigOption[]): string | undefined {
  const found = option(options, "model")
  return typeof found?.currentValue === "string" ? found.currentValue : undefined
}
