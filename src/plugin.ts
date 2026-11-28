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
//
// Interactive approval is refused, not published (SPEC §9.5, B2). v0.1.0 has no
// packaged-host proof for the approval prompt, so a turn whose rules can resolve
// to `ask` is refused before it launches, and the `evaluate` hook refuses such an
// outcome if the host ever reaches one anyway.

import { Model, Plugin, Provider } from "@opencode/plugin/effect"
import { Effect, Stream } from "effect"
import { realpathSync } from "node:fs"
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
  parseKind,
} from "./config.ts"
import { Turns, isDirectory, type AdmissionStore, type TurnBinding, type TurnOptions } from "./acp/turn.ts"
import { discover, type CatalogModel } from "./catalog.ts"
import { VibeLanguageModel, type Binding } from "./model/language-model.ts"
import { dataRoot } from "./runtime/home.ts"
import { locate } from "./runtime/locate.ts"

const PROVIDER = Provider.ID.make(PROVIDER_ID)

/**
 * The one error a refused interactive approval carries, wherever it is detected:
 * the same words in the refused binding, in the hook's deny message and in the
 * README, so the instruction is never ambiguous.
 */
export const NO_INTERACTIVE_APPROVAL =
  "interactive approval is not supported in v0.1.0; set an allow or deny rule for read, edit and external_directory"

/**
 * The only actions this plugin ever asserts. A rule that asks for one of them
 * could publish a prompt, so it is refused with the turn; an unrelated `ask` rule
 * (a shell command, say) is never reached by this catalogue and does not block the
 * turn. This scans rule effects only: it is not a matcher and takes no decision
 * about a resource.
 */
const ASSERTED_ACTIONS = ["read", "edit", "external_directory"] as const

const EFFECTS = ["allow", "deny", "ask"] as const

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

      // The no-prompt backstop (B2). The host evaluates its rules and hands the
      // outcome here before it would publish an approval; only this plugin's own
      // requests are touched, and only to turn an `ask` into a documented denial.
      yield* ctx.permission.hook("evaluate", (evaluation) =>
        Effect.sync(() => {
          const metadata = evaluation.metadata as { provider?: unknown } | undefined
          if (metadata?.provider !== PROVIDER_ID) return
          if (evaluation.effect !== "ask") return
          evaluation.effect = "deny"
          evaluation.message = `vibe-agent: ${NO_INTERACTIVE_APPROVAL}`
        }),
      )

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
      yield* ctx.session.hook("model.request", modelRequest(ctx, bindings), { providerID: PROVIDER_ID })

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
 * validates the session's location, workspace identity, agent and rules, and pins
 * one binding object per request. The hook cannot fail, so every problem becomes a
 * recorded refusal that the model turns into a failed stream.
 */
export function modelRequest(
  ctx: Plugin.Context,
  bindings: Map<string, Binding>,
): (event: ModelRequestEvent) => Effect.Effect<void> {
  return (event) =>
    Effect.gen(function* () {
      event.headers[KIND_HEADER] = event.kind
      event.headers[AGENT_HEADER] = event.agent
      const sessionID = String(event.sessionID)
      const kind = parseKind(event.kind)
      if (kind === undefined) {
        bindings.set(sessionID, {
          kind: "refused",
          reason: `vibe-agent: the request kind "${event.kind}" is not one this plugin serves, so it is refused`,
        })
        return
      }
      const binding = yield* bindSession(ctx, sessionID, String(event.agent), kind)
      bindings.set(sessionID, binding)
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          bindings.set(String(event.sessionID), {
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
 * Validates, then pins, the ingress binding: the session's own location must be a
 * local, existing, absolute directory in this workspace; the workspace identity
 * must be known on both sides and equal; the agent must exist at that location;
 * and none of its rules may ask for an action this plugin asserts. Anything else —
 * missing, invalid, remote, ambiguous or asking — is a refusal.
 */
export const bindSession = (ctx: Plugin.Context, sessionID: string, agent: string, kind: TurnBinding["kind"]) =>
  Effect.gen(function* () {
    const session = yield* ctx.session.get({ sessionID } as unknown as Parameters<typeof ctx.session.get>[0])
    const location = session.location
    if (!location || typeof location.directory !== "string") {
      return refused("vibe-agent: the session has no location, so the request is refused")
    }
    if (!isAbsolute(location.directory) || !isDirectory(location.directory)) {
      return refused(
        `vibe-agent: the session location ${location.directory} is not an existing local directory, so the request is refused`,
      )
    }
    // The session's workspace and this plugin's host must both name one, and they
    // must agree: a half-known identity cannot be checked, so it is ambiguous.
    const sessionWorkspace = location.workspaceID === undefined ? undefined : String(location.workspaceID)
    const hostWorkspace = ctx.location.workspaceID === undefined ? undefined : String(ctx.location.workspaceID)
    if ((sessionWorkspace === undefined) !== (hostWorkspace === undefined)) {
      return refused(
        "vibe-agent: only one of the session and the host reports a workspace id, so the workspace identity " +
          "is ambiguous and the request is refused",
      )
    }
    if (sessionWorkspace !== undefined && hostWorkspace !== undefined && sessionWorkspace !== hostWorkspace) {
      return refused("vibe-agent: the session belongs to another workspace, so the request is refused")
    }
    const canonical = realLocation(location.directory)
    if (canonical === undefined) {
      return refused(
        `vibe-agent: the session location ${location.directory} does not resolve to a canonical directory, so the request is refused`,
      )
    }
    const answer = yield* ctx.agent.get({
      agentID: agent,
      location: { directory: canonical },
    } as unknown as Parameters<typeof ctx.agent.get>[0])
    const info = (answer as { readonly data?: { readonly permissions?: unknown } }).data
    if (!info) {
      return refused(`vibe-agent: the agent ${agent} does not exist at ${canonical}, so the request is refused`)
    }
    const approval = approvalRefusal(info.permissions)
    if (approval !== undefined) return refused(approval)
    return { kind: "bound", binding: { sessionID, provider: PROVIDER_ID, kind, agent, location: canonical } } as const
  })

/**
 * Whether the bound agent's rules can resolve to an interactive approval for an
 * action this plugin asserts. Only rule effects are read: the host owns matching,
 * and this is not a second evaluator. An unreadable rule list is a refusal, never
 * an assumption that nothing asks.
 */
function approvalRefusal(rules: unknown): string | undefined {
  if (!Array.isArray(rules)) {
    return `vibe-agent: the agent's permission rules are not readable, so the worker cannot prove that none of them asks. ${NO_INTERACTIVE_APPROVAL}`
  }
  for (const rule of rules) {
    if (!rule || typeof rule !== "object") {
      return `vibe-agent: one of the agent's permission rules is not readable. ${NO_INTERACTIVE_APPROVAL}`
    }
    const { action, effect } = rule as { readonly action?: unknown; readonly effect?: unknown }
    if (typeof action !== "string" || !(EFFECTS as readonly unknown[]).includes(effect)) {
      return `vibe-agent: one of the agent's permission rules is not readable. ${NO_INTERACTIVE_APPROVAL}`
    }
    if (effect === "ask" && (ASSERTED_ACTIONS as readonly string[]).includes(action)) {
      return `vibe-agent: the agent's rules ask for \`${action}\`, and ${NO_INTERACTIVE_APPROVAL}`
    }
  }
  return undefined
}

function refused(reason: string) {
  return { kind: "refused", reason } as const
}

/** The canonical form of a session directory, or `undefined` if it has none. */
function realLocation(directory: string): string | undefined {
  try {
    return realpathSync.native(directory)
  } catch {
    try {
      return realpathSync(directory)
    } catch {
      return undefined
    }
  }
}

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
