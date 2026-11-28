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
//
// The catalogue leaves only with a positive teardown. A close that throws, or that
// cannot prove the tree gone, fails the request; when the request had already
// failed, its own error is what propagates and the cleanup failure is attached to
// it as the cause, so neither fact is dropped.

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AcpClient, type ConfigOption } from "./acp/client.ts"
import { withCleanup } from "./runtime/cleanup.ts"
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
    let failure: unknown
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
      // The catalogue leaves only through the close below: a `throw` in the `finally`
      // overrides this return, so an unproven teardown can never hand one back.
      return catalog
    } catch (error) {
      failure = error
      throw error
    } finally {
      input.signal?.removeEventListener("abort", onAbort)
      // Closed exactly once, and never swallowed: closed() reports a throwing or
      // unproven close as an error, and it is attached to the request's own failure
      // rather than replacing it.
      const cleanup = await closed(client)
      if (cleanup !== undefined) throw withCleanup(failure, cleanup)
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

function option(options: readonly ConfigOption[], id: string): ConfigOption | undefined {
  return options.find((candidate) => candidate.id === id)
}

/**
 * Closes the discovery child and reports why its tree is not proven gone, or
 * `undefined` when it is: the catalogue would otherwise describe a session whose
 * orphan is still running, so a throwing close and an absent teardown are errors
 * too, not notes.
 */
async function closed(client: AcpClient): Promise<DiscoveryRefused | undefined> {
  let teardown: Teardown | undefined
  try {
    teardown = await client.close()
  } catch (error) {
    return new DiscoveryRefused(
      `vibe-agent: the discovery child could not be closed (${describe(error)}), so its tree is not proven gone. ` +
        "The Job Object's kill-on-close remains in effect.",
    )
  }
  if (teardown?.confirmed === true) return undefined
  return new DiscoveryRefused(
    `vibe-agent: the discovery process tree could not be confirmed gone (${teardown?.note ?? "no teardown report"}). ` +
      "The Job Object's kill-on-close remains in effect.",
  )
}

function describe(error: unknown): string {
  const value = error as { message?: unknown } | undefined
  return typeof value?.message === "string" ? value.message : "unknown error"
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
