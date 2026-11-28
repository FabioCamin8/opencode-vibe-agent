// The OpenCode V2 plugin entry (SPEC §3).
//
// Registers provider `vibe-agent`, supplies its LanguageModelV3 through the
// `aisdk` `sdk` hook, sets the request-kind header, flags tool errors for the
// rebuilt history, disables OpenCode retries (as claude-agent does), and stops
// every child it owns on dispose.

import { Model, Plugin, Provider } from "@opencode/plugin"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import {
  KIND_HEADER,
  PACKAGE_NAME,
  PROVIDER_ID,
  PROVIDER_NAME,
  PROVIDER_PACKAGE,
  STORAGE_CATALOG,
} from "./config.ts"
import { VibeLanguageModel } from "./model/language-model.ts"
import { Sessions } from "./acp/sessions.ts"
import { discover, type CatalogModel } from "./catalog.ts"
import { stopAll } from "./runtime/process.ts"
import { locate } from "./runtime/locate.ts"
import { checkLogDestination, dataRoot, homesRoot, validateLogPath } from "./runtime/home.ts"
import { make as makeRecords, type Storage } from "./sync/record.ts"
import { makeLog } from "./log.ts"

const PROVIDER = Provider.ID.make(PROVIDER_ID)

interface CatalogCache {
  readonly models: readonly CatalogModel[]
  readonly fetched: number
}

export default Plugin.define({
  id: "opencode.vibe-agent",
  async setup(ctx) {
    // Diagnostics are off unless a log path is configured, and an unusable path
    // fails loudly instead of writing somewhere the user did not mean. The only
    // permitted destination is `<dataRoot>/logs/` (Oracle re-check 1 #4).
    const root = dataRoot(process.env)
    const homes = homesRoot(process.env)
    const logPath = stringOption(ctx.options.logPath)
    const log = makeLog(
      logPath === undefined
        ? {}
        : {
            path: validateLogPath(logPath, root),
            // Checked again on every open: the destination can be redirected
            // after this line (Oracle re-check 2, Blocker 3).
            guard: (path: string) => checkLogDestination(path, root),
          },
    )
    const binary = locate({ binary: stringOption(ctx.options.binary) })
    if (!binary) {
      log("warn", "vibe.binary.missing", {
        hint: "set the plugin option `binary` to an absolute path, or VIBE_ACP_PATH",
      })
    }
    const args = argsOption(ctx.options.args)
    const records = makeRecords(ctx.storage as unknown as Storage)
    const owner = `setup:${randomUUID()}`
    const sessions = new Sessions({
      binary,
      ...(args ? { args } : {}),
      env: process.env,
      cwd: ctx.location.directory,
      homesRoot: homes,
      records,
      log,
      owner,
    })

    const cached = await readCache(ctx.storage)
    let catalog: CatalogModel[] = [...(cached?.models ?? [])]
    await ctx.provider.transform((editor) => {
      editor.add({
        info: {
          ...Provider.Info.empty(PROVIDER),
          name: PROVIDER_NAME,
          activation: "auto",
          package: PROVIDER_PACKAGE,
        } as unknown as Provider.Info,
        models: catalog.map((model) => modelInfo(model)) as unknown as Model.Info[],
      })
    })

    await ctx.aisdk.hook(
      "sdk",
      (event) => {
        // `event.package` is the stripped package name (research A §4.3).
        if (event.package !== PACKAGE_NAME) return
        event.sdk = {
          languageModel: (modelID: string) => new VibeLanguageModel(modelID, { sessions }),
        }
      },
      { providerID: PROVIDER_ID },
    )

    await ctx.session.hook(
      "model.request",
      (event) => {
        event.headers[KIND_HEADER] = event.kind
      },
      { providerID: PROVIDER_ID },
    )

    await ctx.session.hook(
      "context",
      (event) => {
        // Preserve the error/abort status the AI SDK would flatten to text; the
        // rebuilt history renders it as data (SPEC §7.6.4). The provider's own
        // metadata namespace is merged, never replaced (Oracle review 4,
        // public-interface paragraph).
        for (const message of event.messages as unknown as Array<{
          role?: string
          content?: unknown
        }>) {
          if (!Array.isArray(message.content)) continue
          for (const part of message.content as Array<{
            type?: string
            result?: { type?: string; value?: unknown }
            providerMetadata?: Record<string, Record<string, unknown>>
          }>) {
            if (part.type !== "tool-result") continue
            if (part.result?.type !== "error") continue
            const value = part.result.value as { error?: { type?: string } } | undefined
            const existing = part.providerMetadata?.[PROVIDER_ID] ?? {}
            part.providerMetadata = {
              ...part.providerMetadata,
              [PROVIDER_ID]: {
                ...existing,
                toolError: true,
                toolAborted: value?.error?.type === "aborted",
              },
            }
          }
        }
      },
      { providerID: PROVIDER_ID },
    )

    await ctx.session.hook(
      "retry",
      (event) => {
        // Vibe's own runtime owns retries; replaying a whole turn here would
        // re-send tool results (claude-agent does the same).
        event.decision = { retry: false }
      },
      { providerID: PROVIDER_ID },
    )

    const subscription = new AbortController()
    void (async () => {
      try {
        // Only `session.deleted` is a lifecycle signal this adapter owns. The
        // execution stop signals carry no execution id, so a delayed event could
        // fence an unrelated replacement; the abort signal, the next request's
        // tool results, deletion and dispose are the wired stops (SPEC §7.8,
        // Oracle re-check 1 #3).
        for await (const event of ctx.event.subscribe({
          types: ["session.deleted"],
          signal: subscription.signal,
        })) {
          const data = (event as { data?: { sessionID?: string } }).data
          const sessionID = data?.sessionID
          if (!sessionID) continue
          await sessions.remove(sessionID)
        }
      } catch (error) {
        if (!subscription.signal.aborted) log("warn", "events.subscribe.failed", { error: String(error) })
      }
    })()

    // A refresh that starts after teardown must not spawn a child, and dispose
    // joins it so no discovery work survives the plugin (Oracle re-check 1 #6).
    let disposed = false
    const discovery = new AbortController()
    let discoveryWork: Promise<void> | undefined
    const refresh = async () => {
      if (!binary || disposed) return
      try {
        const discovered = await discover({
          binary,
          ...(args ? { args } : {}),
          home: join(root, "discovery"),
          root,
          env: process.env,
          log,
          owner,
          signal: discovery.signal,
        })
        if (disposed) return
        if (discovered.length === 0) return
        if (JSON.stringify(discovered) === JSON.stringify(catalog)) return
        catalog = discovered
        await ctx.storage.set(STORAGE_CATALOG, { models: discovered, fetched: Date.now() } as never)
        await ctx.provider.reload()
      } catch (error) {
        if (disposed || discovery.signal.aborted) return
        log("warn", "catalog.refresh.failed", { error: String(error) })
      }
    }
    if (!cached || Date.now() - cached.fetched > 6 * 60 * 60 * 1000) discoveryWork = refresh()

    return async () => {
      disposed = true
      subscription.abort()
      // A discovery child that is still starting is stopped, not awaited
      // indefinitely; joining it afterwards proves its teardown completed.
      discovery.abort()
      await discoveryWork?.catch(() => {})
      await sessions.dispose()
      // A discovery child spawned before the fence is registered under the same
      // owner, so the sweep finishes the teardown the session teardown started.
      await stopAll(owner)
    }
  },
})

function modelInfo(model: CatalogModel): Model.Info {
  const defaults = Model.Info.default(PROVIDER, Model.ID.make(model.id))
  return {
    ...defaults,
    name: model.name,
    // Vibe offers text prompts; attachments are not forwarded and their content
    // never reaches the model (SPEC §5, §8; README).
    capabilities: { ...defaults.capabilities, tools: true, input: ["text"], output: ["text"] },
    // ACP publishes no context window; `usage_update.size` is the compaction
    // budget (P2), not the raw window, so this stays OpenCode's default.
    limit: { context: defaults.limit.context, output: 0 },
    variants: model.thinking.map((level) => ({
      id: Model.VariantID.make(level),
      settings: { thinking: level },
    })),
  }
}

async function readCache(storage: {
  get: (key: string) => Promise<unknown>
}): Promise<CatalogCache | undefined> {
  const value = (await storage.get(STORAGE_CATALOG)) as CatalogCache | undefined
  if (!value || !Array.isArray(value.models)) return undefined
  return { models: value.models, fetched: typeof value.fetched === "number" ? value.fetched : 0 }
}

function stringOption(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function argsOption(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const args = value.filter((entry): entry is string => typeof entry === "string")
  return args.length > 0 ? args : undefined
}
