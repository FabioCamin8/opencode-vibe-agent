// The OpenCode V2 plugin entry (SPEC §3, §9.6).
//
// Authored against the public *Effect* plugin entry, because that is where the
// interruptible permission assertion lives: `ctx.permission.assert` returns an
// Effect, and the turn runs it as a fiber it can interrupt on abort, fencing,
// disposal and session deletion (SPEC §9.5).
//
// What it registers: the provider and its models, the `aisdk` language model, the
// `model.request` handoff that carries the effective agent and request kind to the
// provider, the retry veto, `session.deleted`, and a dispose that fences and kills
// everything this plugin started.

import { Model, Plugin, Provider } from "@opencode/plugin/effect"
import { Effect, Stream } from "effect"
import { isAbsolute } from "node:path"
import {
  AGENT_HEADER,
  KIND_HEADER,
  PACKAGE_NAME,
  PLUGIN_ID,
  PROVIDER_ID,
  PROVIDER_NAME,
  PROVIDER_PACKAGE,
  STORAGE_CATALOG,
} from "./config.ts"
import { Turns, isDirectory, type AdmissionStore, type TurnOptions } from "./acp/turn.ts"
import { discover, type CatalogModel } from "./catalog.ts"
import { VibeLanguageModel, type Binding } from "./model/language-model.ts"
import { dataRoot } from "./runtime/home.ts"
import { locate } from "./runtime/locate.ts"

const PROVIDER = Provider.ID.make(PROVIDER_ID)

interface CatalogCache {
  readonly models: readonly CatalogModel[]
  readonly fetched: number
}

/** How long a cached catalogue is trusted before discovery runs again. */
const CATALOG_TTL_MS = 6 * 60 * 60 * 1000

export default Plugin.define({
  id: PLUGIN_ID,
  effect: (ctx) =>
    Effect.gen(function* () {
      const options = ctx.options as Record<string, unknown>
      const binary = locate({ binary: stringOption(options.binary) })
      const args = argsOption(options.args)
      const root = dataRoot(process.env)
      const bindings = new Map<string, Binding>()

      // The host's storage domain is Effect-based; the turn and the admission
      // marker are plain promises, so this is the one adapter between them.
      const admission: AdmissionStore = {
        get: (key) => Effect.runPromise(ctx.storage.get(key)),
        set: (key, value) => Effect.runPromise(ctx.storage.set(key, value as never)),
        remove: (key) => Effect.runPromise(ctx.storage.remove(key)),
      }
      const turnOptions: TurnOptions = {
        launcher: {
          binary,
          ...(args ? { args } : {}),
          env: process.env,
          root,
        },
        admission,
        // The public Effect assertion: the turn owns the fiber that runs it.
        assert: (input) =>
          ctx.permission.assert(input as unknown as Parameters<typeof ctx.permission.assert>[0]),
      }
      const turns = new Turns(turnOptions)

      const cached = yield* Effect.promise(() => readCache(ctx))
      let catalog: CatalogModel[] = [...(cached?.models ?? [])]
      yield* ctx.provider.transform((editor) => {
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

      yield* ctx.aisdk.hook(
        "sdk",
        (event) => {
          if (event.package !== PACKAGE_NAME) return Effect.void
          event.sdk = {
            languageModel: (modelID: string) =>
              new VibeLanguageModel(modelID, {
                turns,
                binding: (sessionID) => bindings.get(sessionID),
              }),
          }
          return Effect.void
        },
        { providerID: PROVIDER_ID },
      )

      // The public handoff: kind and agent travel as provider-scoped headers, and
      // the binding is validated here, against this location, before the model
      // ever sees the request (SPEC §9.6).
      yield* ctx.session.hook("model.request", modelRequest(ctx, bindings, turns), { providerID: PROVIDER_ID })

      // Vibe's own runtime owns retries; replaying a whole turn here could repeat
      // an effect whose result never arrived (SPEC §3.1).
      yield* ctx.session.hook("retry", vetRetry(), { providerID: PROVIDER_ID })

      yield* Effect.forkScoped(
        ctx.event
          .subscribe({ types: ["session.deleted"] })
          .pipe(
            Stream.runForEach((event) =>
              Effect.promise(async () => {
                const data = (event as { data?: { sessionID?: string } }).data
                const sessionID = data?.sessionID
                if (!sessionID) return
                bindings.delete(sessionID)
                await turns.stop(sessionID, "session deleted")
              }),
            ),
            Effect.catchCause(() => Effect.void),
          ),
      )

      // A refresh that starts after teardown must not spawn a child, so the
      // controller is aborted by the finalizer below (which also joins it).
      const discovery = new AbortController()
      const refresh = Effect.gen(function* () {
        if (!binary) return
        const discovered = yield* Effect.promise(() =>
          discover({
            binary,
            ...(args ? { args } : {}),
            root,
            env: process.env,
            signal: discovery.signal,
          }),
        )
        if (discovered.length === 0) return
        if (JSON.stringify(discovered) === JSON.stringify(catalog)) return
        catalog = discovered
        yield* ctx.storage.set(STORAGE_CATALOG, { models: discovered, fetched: Date.now() } as never)
        yield* ctx.provider.reload()
      }).pipe(Effect.catchCause(() => Effect.void))
      // Only a missing or stale cache is refreshed; a fresh one is served as is.
      if (!cached || Date.now() - cached.fetched > CATALOG_TTL_MS) yield* Effect.forkScoped(refresh)

      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          discovery.abort()
          await turns.dispose()
        }),
      )
    }).pipe(Effect.orDie),
})

/**
 * The `model.request` handoff (SPEC §9.6). It writes the provider-scoped headers,
 * validates the session's location and agent, and records the binding the model
 * requires on ingress. The hook cannot fail, so every problem becomes a recorded
 * refusal that the model turns into a failed stream.
 */
export function modelRequest(
  ctx: Plugin.Context,
  bindings: Map<string, Binding>,
  turns: Pick<Turns, "bind" | "unbind">,
): (event: ModelRequestEvent) => Effect.Effect<void> {
  return (event) =>
    Effect.gen(function* () {
      event.headers[KIND_HEADER] = event.kind
      event.headers[AGENT_HEADER] = event.agent
      const binding = yield* bindSession(ctx, String(event.sessionID), String(event.agent))
      if (binding.kind === "refused") turns.unbind(event.sessionID)
      else turns.bind(event.sessionID, { location: binding.location, agent: binding.agent })
      bindings.set(event.sessionID, binding)
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          turns.unbind(event.sessionID)
          bindings.set(event.sessionID, {
            kind: "refused",
            reason: `vibe-agent: the request binding failed (${describe(cause)}), so the request is refused`,
          })
        }),
      ),
    )
}

/** The retry veto: a Vibe turn is never replayed by the host (SPEC §3.1). */
export function vetRetry(): (event: { decision: { retry: boolean; delay?: number } }) => Effect.Effect<void> {
  return (event) =>
    Effect.sync(() => {
      event.decision = { retry: false }
    })
}

/** The fields of the public `model.request` hook this plugin reads. */
export interface ModelRequestEvent {
  readonly sessionID: string
  readonly agent: string
  readonly kind: string
  readonly headers: Record<string, string>
}

/**
 * Validates the ingress binding: the session's own location must be a local,
 * existing, absolute directory in this workspace, and the agent must exist at this
 * location. Anything else — missing, invalid, remote or ambiguous — is a refusal.
 */
export const bindSession = (ctx: Plugin.Context, sessionID: string, agent: string) =>
  Effect.gen(function* () {
    const session = yield* ctx.session.get({ sessionID } as unknown as Parameters<typeof ctx.session.get>[0])
    const location = session.location
    if (!location || typeof location.directory !== "string") {
      return { kind: "refused", reason: "vibe-agent: the session has no location, so the request is refused" } as const
    }
    if (!isAbsolute(location.directory) || !isDirectory(location.directory)) {
      return {
        kind: "refused",
        reason: `vibe-agent: the session location ${location.directory} is not an existing local directory, so the request is refused`,
      } as const
    }
    const here = ctx.location
    if (location.workspaceID !== undefined && here.workspaceID !== undefined && location.workspaceID !== here.workspaceID) {
      return {
        kind: "refused",
        reason: "vibe-agent: the session belongs to another workspace, so the request is refused",
      } as const
    }
    yield* ctx.agent.get({ agentID: agent } as unknown as Parameters<typeof ctx.agent.get>[0])
    return { kind: "bound", location: location.directory, agent } as const
  })

function modelInfo(model: CatalogModel): Model.Info {
  const defaults = Model.Info.default(PROVIDER, Model.ID.make(model.id))
  return {
    ...defaults,
    name: model.name,
    // Vibe takes text prompts; attachments are not forwarded and never reach the
    // model (SPEC §6, README). Its native tools are its own, not OpenCode's.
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

async function readCache(ctx: Plugin.Context): Promise<CatalogCache | undefined> {
  const value = (await Effect.runPromise(ctx.storage.get(STORAGE_CATALOG))) as CatalogCache | undefined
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

function describe(cause: unknown): string {
  const value = cause as { message?: string } | undefined
  return typeof value?.message === "string" ? value.message : "unknown error"
}
