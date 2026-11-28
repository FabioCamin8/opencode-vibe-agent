// Dynamic model and thinking discovery (SPEC §6).
//
// A dedicated `discovery` home runs one throwaway session in an empty directory:
// `session/new`, one `set_config_option(model)` to make Vibe load the remote
// catalog, then per model its advertised thinking levels. Model ids are never
// hardcoded here.

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AcpClient, type ConfigOption } from "./acp/client.ts"
import { childEnv, prepare } from "./runtime/home.ts"
import type { Log } from "./log.ts"

export interface CatalogModel {
  readonly id: string
  readonly name: string
  /** The thinking levels Vibe advertises for this model, in its order. */
  readonly thinking: string[]
}

export interface DiscoverInput {
  readonly binary: string
  readonly args?: readonly string[]
  /** The plugin-owned discovery home; `root` is the data root it must sit in. */
  readonly home: string
  readonly root: string
  readonly cwd?: string
  readonly env: NodeJS.ProcessEnv
  readonly log: Log
  /** The setup that owns the discovery child. */
  readonly owner?: string
}

export async function discover(input: DiscoverInput): Promise<CatalogModel[]> {
  const cwd = input.cwd ?? mkdtempSync(join(tmpdir(), "vibe-agent-discovery-"))
  await prepare({ home: input.home, root: input.root, remotes: [], log: input.log })
  const client = await AcpClient.start({
    binary: input.binary,
    ...(input.args ? { args: input.args } : {}),
    ...(input.owner === undefined ? {} : { owner: input.owner }),
    cwd,
    env: childEnv(input.env, input.home),
    log: input.log,
    onUpdate: () => {},
  })
  try {
    await client.initialize()
    const session = await client.newSession({ cwd, mcpServers: [] })
    let options = session.configOptions ?? []
    let models = selectValues(options, "model")
    if (models.length === 0) return []
    // The first advertisement can predate the remote catalog; one write loads it.
    const loaded = await client.setConfigOption(session.sessionId, "model", models[0]!)
    options = loaded.configOptions ?? options
    const refreshed = selectValues(options, "model")
    if (refreshed.length > 0) models = refreshed

    const catalog: CatalogModel[] = []
    let current = options
    for (const id of models) {
      if (id !== currentModel(current)) {
        const response = await client.setConfigOption(session.sessionId, "model", id)
        current = response.configOptions ?? current
      }
      const name = optionValueName(current, "model", id) ?? id
      const thinking = selectValues(current, "thinking")
      catalog.push({ id, name, thinking })
    }
    input.log("info", "catalog.discovered", { models: catalog.map((model) => model.id) })
    return catalog
  } finally {
    await client.close().catch(() => {})
    if (!input.cwd) rmSync(cwd, { recursive: true, force: true })
  }
}

function option(options: readonly ConfigOption[], id: string): ConfigOption | undefined {
  return options.find((candidate) => candidate.id === id)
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

/** Model ids of a cached catalog, used to keep the picker stable between runs. */
export function ids(catalog: readonly CatalogModel[]): string[] {
  return catalog.map((model) => model.id)
}
