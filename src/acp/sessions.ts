// The session registry and the turn runner (SPEC §3).
//
// One `vibe-acp` child per OpenCode session, spawned lazily, kept alive across
// turns, contained in a Windows Job Object or a POSIX process group before the
// first ACP byte. One persistent ACP session per OpenCode session: the mapping
// `opencodeSessionId → {vibeSessionId, seen}` is persisted, so a restart of the
// plugin reopens the same Vibe session with `session/load` and suppresses the
// replay that arrives with it.
//
// Everything terminal that this object starts, it also ends: `session.deleted`,
// dispose and a crash terminate the child's tree, and a cancel terminates it only
// when the prompt did not settle or the job still holds a member other than
// `vibe-acp` — in which case the next turn respawns and `session/load`s. A
// process this plugin did not start is never signalled.
//
// Vibe owns tool execution and decides what needs approval; every ask reaches
// OpenCode through `acp/permission.ts` as a session-owned fiber, so a cancel or a
// disposal interrupts a pending approval and the host removes it from its UI.

import { createHash } from "node:crypto"
import { statSync } from "node:fs"
import { isAbsolute } from "node:path"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { Effect, Fiber } from "effect"
import { STORAGE_SESSION, UTILITY_SETTING, parseMode, type ApprovalMode, type SessionKind } from "../config.ts"
import { sanitize } from "../redact.ts"
import { stopAll, type SpawnSeam, type Teardown } from "../runtime/process.ts"
import {
  AcpClient,
  type ConfigOption,
  type PermissionAnswer,
  type PermissionRequest,
  type PromptResponse,
  type SessionResponse,
} from "./client.ts"
import { answer, decide, map, type AnnouncedCall, type Assert, type AssertRequest } from "./permission.ts"
import { NOTICE, content, followUp, transcript } from "../model/prompt.ts"
import {
  EMPTY_USAGE,
  countsFromResponse,
  countsFromUpdate,
  finishReason,
  turnUsage,
  type Counts,
  type TurnEvent,
} from "../model/convert.ts"

/** One request the plugin admits and runs. */
export interface RunInput {
  readonly sessionID: string
  readonly agent: string
  readonly kind: SessionKind
  readonly model: string
  readonly thinking?: string
  readonly mode?: ApprovalMode
  readonly prompt: LanguageModelV3Prompt
  readonly signal: AbortSignal
  readonly emit: (event: TurnEvent) => void
}

/** Public plugin storage, as the host exposes it. */
export interface SessionStore {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
}

/** The session directory OpenCode reports, or a refusal. */
export type DirectorySource = (sessionID: string) => Promise<string>

export interface Launcher {
  readonly binary: string | undefined
  readonly args?: readonly string[]
  readonly env: NodeJS.ProcessEnv
  /** Test seam for the containment refusal path. */
  readonly seam?: SpawnSeam
}

export interface SessionOptions {
  readonly launcher: Launcher
  readonly store: SessionStore
  /** The public Effect assertion, `ctx.permission.assert`. */
  readonly assert: Assert
  /** `ctx.session.get`'s location, read once per session (SPEC §3.1). */
  readonly directory: DirectorySource
  /** Decision trace: used by tests and by the packaged gates, never for secrets. */
  readonly note?: (event: string, data?: Record<string, unknown>) => void
  /** Bounded wait for `session/cancel` to settle its prompt (SPEC §3.5). */
  readonly cancelSettleMs?: number
}

/** How long `session/cancel` gets before the tree is retired. */
export const CANCEL_SETTLE_MS = 5_000

/**
 * What storage keeps for one OpenCode session (SPEC §3.1): the Vibe session id
 * and `seen` — the number of user messages already delivered and the hash of
 * exactly those. No user text is stored.
 */
export interface Seen {
  readonly count: number
  readonly hash: string
}

/** One ACP call announced in the stream; the permission request carries only its id. */
interface Call extends AnnouncedCall {
  readonly tool: string
  readonly rawInput: unknown
}

interface Live {
  readonly sessionID: string
  readonly agent: string
  readonly emit: (event: TurnEvent) => void
  readonly fenced: { value: boolean }
  readonly finished: { value: boolean }
  /** Set when the turn starts closing: every later ask is cancelled, never asserted. */
  readonly closing: { value: boolean }
  readonly calls: Map<string, Call>
  readonly announced: Set<string>
  readonly settled: Set<string>
  readonly open: Map<string, Call>
  readonly fibers: Set<Fiber.Fiber<void, unknown>>
  /** The prompt this turn waits on, so a cancel can be raced against it. */
  pending?: Promise<unknown>
  /** The turn's one join: every terminal path awaits this exact promise. */
  join?: Promise<void>
  /** The turn's one stop: a second fence awaits it instead of returning early. */
  stop?: Promise<void>
  /** The last cumulative counters seen in this turn, as a usage fallback. */
  usage?: Counts
  /** Set while the prompt request is in flight, so only its own updates count. */
  prompting?: boolean
  /**
   * Resolves when a cancelled turn abandons its prompt: a retired child may never
   * answer it, so the turn must not wait for a reply that cannot come (§3.5).
   */
  readonly abandoned: Promise<void>
  readonly abandon: () => void
}

interface Entry {
  readonly sessionID: string
  /** The session directory; the child's cwd and the resource base. */
  cwd: string
  child?: AcpClient
  /** The persistent ACP session, reopened with `session/load` after a restart. */
  vibeSessionId?: string
  seen?: Seen
  /** Cumulative counters as of `session/new` or `session/load` (SPEC §3.6). */
  baseline?: Counts
  /** The model whose §5 gate passed on this ACP session. */
  checkedModel?: string
  /** Set while a `session/load` replay is arriving, so its updates are dropped. */
  loading: boolean
  /** Whether this ACP session is open in the current child. */
  opened?: boolean
  /** The config options in force, so a later turn does not reopen the session. */
  options?: ReadonlyArray<ConfigOption>
  live?: Live
}

/** What one turn sends: the seed of a new session, or the inputs not yet delivered. */
interface Plan {
  readonly seedSession: boolean
  readonly restart: boolean
  readonly seed: string
  readonly fresh: ReadonlyArray<string>
  /** Every user message of this request, which becomes the new `seen`. */
  readonly all: ReadonlyArray<string>
}

function hash(users: ReadonlyArray<string>): string {
  return createHash("sha256").update(JSON.stringify(users)).digest("hex")
}

function seenOf(users: ReadonlyArray<string>): Seen {
  return { count: users.length, hash: hash(users) }
}

function isSeen(value: unknown): value is Seen {
  if (!value || typeof value !== "object") return false
  const seen = value as Record<string, unknown>
  return (
    typeof seen.count === "number" && Number.isInteger(seen.count) && seen.count >= 0 && typeof seen.hash === "string"
  )
}

/**
 * The lineage rule of §3.4 as data: the request extends what was delivered when
 * the first `seen.count` user messages hash to `seen.hash` and at least that many
 * are present. Anything else — an edit, a revert, a fork, a provider switch or a
 * host compaction — is a restart.
 */
export function extendsDelivered(seen: Seen | undefined, users: ReadonlyArray<string>): boolean {
  if (seen === undefined) return false
  if (users.length < seen.count) return false
  return hash(users.slice(0, seen.count)) === seen.hash
}

/** Why a request was refused before it could act; every one is a fail-closed path. */
export class Refused extends Error {
  constructor(message: string) {
    super(message)
    this.name = "Refused"
  }
}

const SUBSCRIPTION_PLAN = "chat"
const VIBE_KEY_SCOPE = "vibe"

/** The identity answer of §5: a local, non-managed account with an id. */
export function requireIdentity(identity: Record<string, unknown>): void {
  for (const field of ["organization", "workspace"] as const) {
    if (identity[field] !== undefined && identity[field] !== null) {
      throw new Refused(
        `vibe-agent: this Vibe account reports a ${field}, so a managed deployment is in effect. This ` +
          "provider supports local, non-managed deployments only; an organisation policy applied silently by " +
          "Vibe is outside that scope.",
      )
    }
  }
  if (typeof identity.id !== "string" || identity.id.length === 0) {
    throw new Refused("vibe-agent: Vibe's identity/read answer carries no identity, so the request is refused")
  }
}

/**
 * The allowance gate of §5, as data. It refuses on anything but the documented
 * positive answers:
 *
 * - `status` must be `ready`, which Vibe answers only when the session's active
 *   model runs on its own Mistral inference backend
 *   (`vibe/app_server/_account.py:402-421`).
 * - `plan.kind` must be `chat`, which covers every Vibe subscription tier, the
 *   free tier included. `api` and `mistral_code` are key scopes for other product
 *   lines, so they are other allowances.
 * - A credential the view names must be a Vibe key: Vibe's own sign-in persists a
 *   key and maps the chat plan to the `vibe` scope. An absent `apiKey` is a user
 *   token, which reads the same chat plan, so it is admitted.
 * - `budget.paygEnabled` must be `false` literally. With pay-as-you-go armed,
 *   usage past the allowance is billed instead of paused, and this provider never
 *   bills. A budget that is absent, or whose flag is not literally `false`, fails
 *   closed before any prompt.
 */
export function decideAllowance(account: Record<string, unknown>): void {
  if (account.status !== "ready") {
    throw new Refused(
      `vibe-agent: Vibe reports the account status ` +
        `${typeof account.status === "string" ? `\`${account.status}\`` : "as unknown"} for the selected model, ` +
        "so the request is refused before any inference. Vibe answers `unavailable` when the selected model's " +
        "provider is not its Mistral inference backend, when no Mistral provider is configured, or when the " +
        "account read failed; `unauthorized` and `missing_key` mean the credential was rejected or absent.",
    )
  }
  const plan = account.plan
  const kind = plan && typeof plan === "object" ? (plan as Record<string, unknown>).kind : undefined
  if (kind !== SUBSCRIPTION_PLAN) {
    throw new Refused(
      `vibe-agent: Vibe reports the plan kind ${typeof kind === "string" ? `\`${kind}\`` : "as missing"}, ` +
        "but only the subscription chat plan (plan kind `chat`) on Vibe's official sign-in may run here. " +
        "An API plan, Mistral Code or an unknown plan is billed to an allowance this provider never uses. " +
        "Sign in with `vibe --setup` on a Vibe subscription account and retry.",
    )
  }
  const apiKey = account.apiKey
  if (apiKey !== undefined && apiKey !== null) {
    const scope = typeof apiKey === "object" ? (apiKey as Record<string, unknown>).scope : undefined
    if (scope !== VIBE_KEY_SCOPE) {
      throw new Refused(
        `vibe-agent: Vibe reports an API key with the scope ` +
          `${typeof scope === "string" ? `\`${scope}\`` : "missing"}, so the request is refused. ` +
          "Only a Vibe-scoped key (scope `vibe`) — what the official `vibe --setup` sign-in stores — or Vibe's " +
          "own user token may run here; a workspace key or a Mistral Code key draws on another allowance.",
      )
    }
  }
  const budget = account.budget
  if (!budget || typeof budget !== "object") {
    throw new Refused(
      "vibe-agent: Vibe could not confirm that pay-as-you-go is off for this account; this provider refuses to " +
        "run without that confirmation. Check the account at admin.mistral.ai, confirm pay-as-you-go is off, " +
        "then retry. The account answer carried no budget view, which is what Vibe reports when its billing " +
        "read fails or exceeds its grace period, and also when the plan has no Vibe budget to report.",
    )
  }
  const payg = (budget as Record<string, unknown>).paygEnabled
  if (payg !== false) {
    throw new Refused(
      `vibe-agent: Vibe reports ` +
        `${payg === true ? "pay-as-you-go is enabled" : "no pay-as-you-go setting"} on this Mistral account; ` +
        "this provider refuses to run so usage can never spill into paid billing. Turn pay-as-you-go off for " +
        "Vibe in the Mistral console and retry.",
    )
  }
}

export class Sessions {
  private readonly entries = new Map<string, Entry>()
  private readonly queues = new Map<string, Promise<void>>()
  private readonly pending = new Set<Promise<void>>()
  /** Sessions that were deleted: nothing may spawn for them again. */
  private readonly closed = new Set<string>()
  private disposed = false

  constructor(private readonly options: SessionOptions) {}

  private note(event: string, data?: Record<string, unknown>): void {
    this.options.note?.(event, data)
  }

  /** Runs one request; a non-primary kind is refused with its setting (§3.3). */
  async run(input: RunInput): Promise<void> {
    if (input.kind !== "primary") {
      throw new Refused(
        `vibe-agent: a ${input.kind} request is not served by Vibe. Vibe keeps its own title and compaction, ` +
          `and a second Vibe session is still an agent session. Point ${UTILITY_SETTING[input.kind]} in your ` +
          "OpenCode configuration; nothing was sent to Vibe.",
      )
    }
    this.launchable(input.sessionID)
    return this.serialised(input.sessionID, () => this.turn(input))
  }

  /** `session.deleted` and every other external stop. Idempotent. */
  async stop(sessionID: string, reason: string): Promise<void> {
    this.closed.add(sessionID)
    const entry = this.entries.get(sessionID)
    if (!entry) return
    if (entry.live) await this.fence(entry.live, reason)
    await this.retire(entry)
    if (this.entries.get(sessionID) === entry) this.entries.delete(sessionID)
  }

  /** Fences every live turn and terminates every child this object started. */
  async dispose(): Promise<void> {
    this.disposed = true
    const entries = [...this.entries.values()]
    await Promise.all(entries.map((entry) => (entry.live ? this.fence(entry.live, "dispose") : undefined)))
    await Promise.all(entries.map((entry) => this.retire(entry)))
    this.entries.clear()
    await Promise.allSettled([...this.pending])
    const results = await stopAll().catch(() => undefined)
    for (const result of results?.values() ?? []) {
      if (!result.confirmed) this.note("teardown.unconfirmed", { note: result.note })
    }
  }

  /** Whether this plugin instance may still start a child for a session. */
  private launchable(sessionID: string): void {
    if (this.disposed) throw new Refused("vibe-agent: the plugin is shutting down")
    if (this.closed.has(sessionID)) throw new Refused("vibe-agent: the session was deleted, so this request is refused")
  }

  /** A per-session queue, so two prompts of one session never interleave (§3.1). */
  private serialised(sessionID: string, work: () => Promise<void>): Promise<void> {
    const previous = this.queues.get(sessionID) ?? Promise.resolve()
    const next = previous.then(work, work)
    const tracked = next.finally(() => {
      if (this.queues.get(sessionID) === tracked) this.queues.delete(sessionID)
    })
    this.queues.set(sessionID, tracked)
    this.pending.add(tracked)
    void tracked.finally(() => this.pending.delete(tracked)).catch(() => {})
    return tracked
  }

  // --------------------------------------------------------------------- turn

  private async turn(input: RunInput): Promise<void> {
    const sessionID = input.sessionID
    this.launchable(sessionID)
    const cwd = await this.options.directory(sessionID)
    if (!isAbsolute(cwd) || !isDirectory(cwd)) {
      throw new Refused(
        `vibe-agent: the session directory ${cwd} is not an existing local directory, so the request is refused`,
      )
    }
    const entry = this.entry(sessionID, cwd)
    const rendered = transcript(input.prompt)
    if (input.signal.aborted) {
      input.emit({ type: "finish", reason: "other", raw: "aborted before start" })
      return
    }

    await this.restore(entry)
    // Lineage (§3.4): a request that does not extend what was delivered starts a
    // new Vibe session seeded with the whole visible history.
    const restart = entry.vibeSessionId !== undefined && !extendsDelivered(entry.seen, rendered.users)
    const seedSession = entry.vibeSessionId === undefined || restart
    const plan: Plan = {
      seedSession,
      restart,
      seed: rendered.seed,
      fresh: seedSession ? rendered.users : rendered.users.slice(entry.seen?.count ?? 0),
      all: rendered.users,
    }

    let abandon = () => {}
    const abandoned = new Promise<void>((resolve) => {
      abandon = resolve
    })
    const live: Live = {
      sessionID,
      agent: input.agent,
      abandoned,
      abandon,
      emit: input.emit,
      fenced: { value: false },
      finished: { value: false },
      closing: { value: false },
      calls: new Map(),
      announced: new Set(),
      settled: new Set(),
      open: new Map(),
      fibers: new Set(),
    }
    entry.live = live
    try {
      await this.start(entry, live, input, plan)
    } finally {
      if (entry.live === live) entry.live = undefined
    }
  }

  private entry(sessionID: string, cwd: string): Entry {
    const existing = this.entries.get(sessionID)
    if (existing) {
      existing.cwd = cwd
      return existing
    }
    const created: Entry = { sessionID, cwd, loading: false }
    this.entries.set(sessionID, created)
    return created
  }

  /** Reads the persisted mapping once per entry (SPEC §3.1). */
  private async restore(entry: Entry): Promise<void> {
    if (entry.vibeSessionId !== undefined) return
    const value = await this.options.store.get(STORAGE_SESSION + entry.sessionID).catch(() => undefined)
    if (!value || typeof value !== "object") return
    const record = value as Record<string, unknown>
    if (typeof record.vibeSessionId !== "string" || record.vibeSessionId.length === 0) return
    entry.vibeSessionId = record.vibeSessionId
    if (isSeen(record.seen)) entry.seen = record.seen
  }

  private async persist(entry: Entry, seen: Seen): Promise<void> {
    if (entry.vibeSessionId === undefined) return
    entry.seen = seen
    await this.options.store
      .set(STORAGE_SESSION + entry.sessionID, { vibeSessionId: entry.vibeSessionId, seen } as never)
      .catch(() => {})
  }

  private async start(entry: Entry, live: Live, input: RunInput, plan: Plan): Promise<void> {
    const onAbort = () => {
      void this.fence(live, "aborted")
    }
    input.signal.addEventListener("abort", onAbort, { once: true })
    let failure: unknown
    let response: PromptResponse | undefined
    let delivered = false
    try {
      const client = await this.connection(entry)
      if (plan.restart) await this.forget(entry)
      const opened = await this.open(client, entry, live)
      const options = await this.control(client, entry, live, opened, input)
      await this.allowance(client, entry, live, input.model, options)
      if (live.fenced.value) return
      if (plan.restart) live.emit({ type: "text", text: NOTICE })
      // The messages belong to this Vibe session from here on, whatever the
      // prompt answers, so `seen` moves with the request and not with the reply.
      delivered = true
      const text = plan.seedSession ? plan.seed : followUp(plan.fresh)
      live.prompting = true
      const pending = client.prompt(opened.sessionId, content(text))
      live.pending = pending
      // A prompt the client abandons never answers, so the turn races its own
      // cancellation instead of waiting for a reply that cannot come.
      const settle = pending.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      )
      const raced = await Promise.race([
        settle,
        live.abandoned.then(() => ({ ok: false as const, error: new Refused("vibe-agent: the request was cancelled") })),
      ])
      if (raced.ok) response = raced.value
      else throw raced.error
    } catch (error) {
      failure = error
    } finally {
      live.prompting = false
      input.signal.removeEventListener("abort", onAbort)
      // Every terminal path joins the outstanding assertions before anything else.
      await this.joinFibers(live)
      if (delivered && entry.vibeSessionId !== undefined) await this.persist(entry, seenOf(plan.all))
      if (live.fenced.value) this.stopped(live, "cancelled")
      else if (failure !== undefined) this.stopped(live, "failed")
      else if (response !== undefined) this.finish(live, entry, response)
      // A fenced turn is not over until its cancellation path has decided whether
      // the child is kept: otherwise the next turn on this session could start
      // while the retirement is in flight and reuse a child being terminated.
      if (live.stop) await live.stop
    }
    if (live.fenced.value) return
    if (failure !== undefined) throw failure
  }

  // -------------------------------------------------------------- connection

  /** Spawns the child on first use and keeps it for later turns (§3.1). */
  private async connection(entry: Entry): Promise<AcpClient> {
    if (entry.child) return entry.child
    const launcher = this.options.launcher
    if (!launcher.binary) {
      throw new Refused(
        "vibe-agent: no `vibe-acp` was found. Set the plugin option `binary` to its absolute path, or " +
          "install the official Vibe runtime so it is on PATH.",
      )
    }
    if (this.disposed || this.closed.has(entry.sessionID)) throw new Refused("vibe-agent: the session is closed")
    const client = AcpClient.start({
      binary: launcher.binary,
      ...(launcher.args ? { args: launcher.args } : {}),
      cwd: entry.cwd,
      env: launcher.env,
      ...(launcher.seam ? { seam: launcher.seam } : {}),
      onUpdate: (notification) => this.update(entry, notification.sessionId, notification.update),
      onPermission: (request) => this.permission(entry, request),
    })
    entry.child = client
    try {
      await client.initialize()
    } catch (error) {
      entry.child = undefined
      await client.close().catch(() => undefined)
      throw error
    }
    return client
  }

  /**
   * Opens the ACP session: `session/new` for a session this plugin has not seen,
   * `session/load` for one it has (SPEC §3.1). The replay a load carries is
   * suppressed, and its `usage_update` becomes the usage baseline (§3.6).
   */
  private async open(client: AcpClient, entry: Entry, live: Live): Promise<SessionResponse> {
    // Already open in this child: a later turn reuses it as it is (§3.1).
    if (entry.opened && entry.vibeSessionId !== undefined) {
      return { sessionId: entry.vibeSessionId, configOptions: entry.options ?? [] }
    }
    if (entry.vibeSessionId === undefined) {
      const created = await client.newSession(entry.cwd)
      entry.vibeSessionId = created.sessionId
      entry.baseline = {}
      entry.options = created.configOptions ?? []
      entry.opened = true
      return created
    }
    const sessionId = entry.vibeSessionId
    entry.loading = true
    try {
      const loaded = await client.loadSession(sessionId, entry.cwd)
      entry.options = loaded.configOptions ?? []
      entry.opened = true
      return { ...loaded, sessionId }
    } catch (error) {
      if (live.fenced.value) throw new Refused("vibe-agent: the request was cancelled")
      throw loadFailure(sessionId, error)
    } finally {
      entry.loading = false
    }
  }

  /** Drops the current Vibe session so the next open starts a new one (§3.4). */
  private async forget(entry: Entry): Promise<void> {
    this.note("session.restarted", { sessionID: entry.sessionID, reason: "lineage" })
    entry.vibeSessionId = undefined
    entry.seen = undefined
    entry.baseline = {}
    entry.checkedModel = undefined
    entry.opened = false
    entry.options = undefined
    await this.options.store.remove(STORAGE_SESSION + entry.sessionID).catch(() => {})
  }

  // ------------------------------------------------------------------ controls

  /**
   * model, then thinking, then mode — each only when the effective value differs,
   * and each verified against the answer Vibe returns (SPEC §3.2). Returns the
   * options in force afterwards.
   */
  private async control(
    client: AcpClient,
    entry: Entry,
    live: Live,
    opened: SessionResponse,
    input: RunInput,
  ): Promise<ReadonlyArray<ConfigOption>> {
    let current = opened.configOptions ?? []
    current = await this.select(client, entry, live, current, "model", input.model)
    if (input.thinking !== undefined) {
      current = await this.select(client, entry, live, current, "thinking", input.thinking)
    }
    current = await this.select(client, entry, live, current, "mode", parseMode(input.mode))
    entry.options = current
    return current
  }

  private async select(
    client: AcpClient,
    entry: Entry,
    live: Live,
    options: ReadonlyArray<ConfigOption>,
    configId: string,
    value: string,
  ): Promise<ReadonlyArray<ConfigOption>> {
    if (option(options, configId)?.currentValue === value) return options
    if (live.fenced.value) throw new Refused("vibe-agent: the request was cancelled")
    let response
    try {
      response = await client.setConfigOption(entry.vibeSessionId ?? "", configId, value)
    } catch (error) {
      if (live.fenced.value) throw new Refused("vibe-agent: the request was cancelled")
      throw new Refused(
        `vibe-agent: Vibe rejected the ${configId} option "${value}", so the request is refused ` +
          `(${sanitize(error, 300)})`,
      )
    }
    const next = response.configOptions ?? options
    const effective = option(next, configId)?.currentValue
    if (effective !== undefined && effective !== value) {
      throw new Refused(
        `vibe-agent: Vibe reports the effective ${configId} option as ` +
          `${typeof effective === "string" ? `"${effective}"` : "unknown"} after selecting "${value}", ` +
          "so the request is refused rather than run on a setting the user did not choose.",
      )
    }
    return next
  }

  /**
   * The §5 gate: `identity/read` and `account/read` before the first prompt of
   * each Vibe session and after any effective model change. It runs after the
   * model selection, so the account answer describes the session's active model.
   */
  private async allowance(
    client: AcpClient,
    entry: Entry,
    live: Live,
    model: string,
    options: ReadonlyArray<ConfigOption>,
  ): Promise<void> {
    const effective = option(options, "model")?.currentValue
    const key = typeof effective === "string" && effective.length > 0 ? effective : model
    if (entry.checkedModel === key) return
    const sessionId = entry.vibeSessionId ?? ""
    try {
      requireIdentity(await client.readIdentity(sessionId))
      decideAllowance(await client.readAccount(sessionId))
    } catch (error) {
      if (live.fenced.value) throw new Refused("vibe-agent: the request was cancelled")
      if (error instanceof Refused) throw error
      throw new Refused(`vibe-agent: the credential check failed, so the request is refused (${sanitize(error, 400)})`)
    }
    entry.checkedModel = key
  }

  // -------------------------------------------------------------------- stream

  private update(entry: Entry, sessionId: string, update: Record<string, unknown> & { sessionUpdate?: string }): void {
    if (entry.vibeSessionId !== undefined && sessionId !== entry.vibeSessionId) return
    if (update.sessionUpdate === "usage_update") {
      const counts = countsFromUpdate(update)
      // During a load this is the session's cumulative usage, so it is the
      // baseline for every later turn (§3.6).
      if (entry.loading) {
        if (counts !== undefined) entry.baseline = counts
        return
      }
      // Only counters that arrived while this turn's prompt was in flight are
      // this turn's; the zeros Vibe sends at session start belong to the baseline.
      if (counts !== undefined && entry.live?.prompting) entry.live.usage = counts
      return
    }
    if (entry.loading) return
    const live = entry.live
    if (!live || live.fenced.value) return
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const text = contentOf(update)
        if (text) live.emit({ type: "text", text })
        return
      }
      case "agent_thought_chunk": {
        const text = contentOf(update)
        if (text) live.emit({ type: "reasoning", text })
        return
      }
      case "tool_call":
      case "tool_call_update": {
        this.announce(live, update)
        this.settle(live, update)
        return
      }
      default:
        return
    }
  }

  /**
   * Emits one provider-executed tool-call the first time a call is known. A
   * duplicate announcement is ignored; an update that arrives before its
   * announcement carries the call instead, so nothing is lost and nothing is
   * emitted twice.
   */
  private announce(live: Live, update: Record<string, unknown>): void {
    const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined
    if (!id || live.announced.has(id)) return
    const tool = toolName(update)
    const rawInput = update.rawInput
    // Vibe announces a call with its input before it asks; an update without an
    // input is not enough to publish a call whose arguments OpenCode must judge.
    if (tool === undefined || rawInput === undefined) return
    live.announced.add(id)
    const call: Call = { id, tool, rawInput }
    live.calls.set(id, call)
    live.open.set(id, call)
    live.emit({ type: "tool-call", id, tool, input: rawInput })
  }

  /** A terminal update settles a call exactly once. */
  private settle(live: Live, update: Record<string, unknown>): void {
    const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined
    if (!id || live.settled.has(id)) return
    const status = typeof update.status === "string" ? update.status : undefined
    if (status !== "completed" && status !== "failed") return
    const call = live.open.get(id)
    if (!call) return
    live.settled.add(id)
    live.open.delete(id)
    live.calls.delete(id)
    const failure = status === "failed"
    live.emit({ type: "tool-result", id, tool: call.tool, text: resultText(update, failure), isError: failure })
  }

  /** The finish of one turn: settle open calls as errors, then report per-turn usage. */
  private finish(live: Live, entry: Entry, response: PromptResponse): void {
    if (live.fenced.value) return this.stopped(live, "cancelled")
    if (live.finished.value) return
    live.finished.value = true
    for (const call of [...live.open.values()]) {
      live.settled.add(call.id)
      live.open.delete(call.id)
      live.emit({
        type: "tool-result",
        id: call.id,
        tool: call.tool,
        text: "The call ended without a result before the turn finished.",
        isError: true,
      })
    }
    const cumulative = countsFromResponse(response.usage) ?? live.usage
    live.emit({ type: "usage", usage: turnUsage(cumulative, entry.baseline) ?? EMPTY_USAGE })
    // The next turn's delta starts where this one ended.
    if (cumulative !== undefined) entry.baseline = cumulative
    live.emit({ type: "finish", reason: finishReason(response.stopReason), raw: response.stopReason })
  }

  private stopped(live: Live, reason: string): void {
    if (live.finished.value) return
    live.finished.value = true
    live.emit({ type: "finish", reason: "other", raw: reason })
  }

  // --------------------------------------------------------------- permissions

  /**
   * One ask, relayed to OpenCode's own actions and asserted through the public
   * Effect entry, with the session's effective agent. Anything unmapped or
   * mismatched is answered cancelled; a granted request is `allow_once`, a denied
   * one is `reject_once`, and a plain rejection also stops the step.
   */
  private async permission(entry: Entry, request: PermissionRequest): Promise<PermissionAnswer> {
    const live = entry.live
    if (!live || live.closing.value || live.fenced.value) return "cancelled"
    const mapping = map({
      request,
      acpSessionId: entry.vibeSessionId ?? "",
      calls: live.calls,
      location: entry.cwd,
    })
    const id = request.toolCall.toolCallId
    if (id !== undefined) {
      // A request consumes its announcement: a second ask for the same call can
      // never be mapped again.
      live.calls.delete(id)
    }
    if (mapping.kind === "refuse") {
      this.note("permission.refused", { sessionID: entry.sessionID, reason: mapping.reason })
      return "cancelled"
    }
    // No `source` is sent: the host uses it to attribute a rejection to the
    // OpenCode tool call that asked, and no such id reaches a provider.
    const asserts: AssertRequest[] = mapping.checks.map((check) => ({
      sessionID: entry.sessionID,
      agent: live.agent,
      action: check.action,
      resources: [...check.resources],
      metadata: { provider: "vibe-agent", tool: mapping.tool },
    }))
    const outcome = await decide(this.options.assert, asserts, live.fibers)
    if (outcome === "interrupted" || live.fenced.value) return "cancelled"
    if (outcome === "rejected") {
      // A plain rejection ends the step: fence the turn before answering, so the
      // rejection reaches a Vibe that is already being cancelled.
      void this.fence(live, `rejected ${mapping.tool}`)
    }
    this.note("permission.answered", { sessionID: entry.sessionID, tool: mapping.tool, outcome })
    return answer(request.options, outcome)
  }

  // ------------------------------------------------------------------ fencing

  /**
   * Interrupts and *joins* every outstanding assertion fiber of this turn — their
   * finalizers are what remove a pending approval from the host's UI. It is the
   * one fence every terminal path runs: a clean finish, a prompt failure, abort,
   * `session.deleted`, dispose and an ACP close that surfaces as a failed prompt.
   */
  private joinFibers(live: Live): Promise<void> {
    live.closing.value = true
    live.join ??= this.drain(live)
    return live.join
  }

  private async drain(live: Live): Promise<void> {
    const fibers = [...live.fibers]
    live.fibers.clear()
    await Promise.all(fibers.map((fiber) => Effect.runPromise(Fiber.interrupt(fiber)).catch(() => undefined)))
  }

  /**
   * Stops admission, joins the turn's assertion fibers, sends `session/cancel` and
   * waits for the prompt to settle within a bounded time. If it does not settle,
   * or the job still holds a member other than `vibe-acp`, or membership cannot be
   * read, the tree is terminated and the next turn respawns and `session/load`s
   * (SPEC §3.5). Idempotent by memoisation: every path that fences the same turn
   * awaits the same stop.
   */
  private fence(live: Live, reason: string): Promise<void> {
    live.stop ??= this.stopping(live, reason)
    return live.stop
  }

  private async stopping(live: Live, reason: string): Promise<void> {
    live.fenced.value = true
    this.note("turn.fenced", { sessionID: live.sessionID, reason })
    await this.joinFibers(live)
    const entry = this.entryOf(live)
    const client = entry?.child
    if (!entry || !client) return
    if (entry.vibeSessionId !== undefined) await client.cancel(entry.vibeSessionId)
    const settled = live.pending === undefined ? true : await within(live.pending, this.options.cancelSettleMs ?? CANCEL_SETTLE_MS)
    const members = client.members()
    if (settled && members === 1) return
    this.note("session.retired", {
      sessionID: entry.sessionID,
      reason: settled ? "membership" : "unsettled",
      members: members ?? "unreadable",
    })
    await this.retire(entry)
    live.abandon()
  }

  /** The entry a live turn belongs to, if the registry still holds it. */
  private entryOf(live: Live): Entry | undefined {
    const entry = this.entries.get(live.sessionID)
    return entry?.live === live ? entry : undefined
  }

  /**
   * Terminates one child's tree and forgets it, keeping the Vibe session id so the
   * next turn `session/load`s it. Nothing outside this child's containment is
   * signalled: the job/group was created for it, and it is the only handle used.
   */
  private async retire(entry: Entry): Promise<void> {
    const client = entry.child
    entry.child = undefined
    entry.checkedModel = undefined
    entry.baseline = undefined
    entry.opened = false
    entry.options = undefined
    if (!client) return
    try {
      client.terminate()
      const teardown: Teardown = await client.close()
      if (!teardown.confirmed) this.note("teardown.unconfirmed", { sessionID: entry.sessionID, note: teardown.note })
    } catch {
      this.note("teardown.unconfirmed", { sessionID: entry.sessionID, note: "the close call threw" })
    }
  }
}

function option(options: ReadonlyArray<ConfigOption>, id: string): ConfigOption | undefined {
  return options.find((candidate) => candidate.id === id)
}

function contentOf(update: Record<string, unknown>): string | undefined {
  const content = update.content as { type?: string; text?: string } | undefined
  return content?.type === "text" && content.text ? content.text : undefined
}

/** Vibe announces the tool name in `_meta.tool_name` (`session_updates.py:696-704`). */
function toolName(update: Record<string, unknown>): string | undefined {
  const meta = update._meta as { tool_name?: unknown } | undefined
  if (typeof meta?.tool_name === "string" && meta.tool_name.length > 0) return meta.tool_name
  if (typeof update.name === "string" && update.name.length > 0) return update.name
  return undefined
}

/**
 * The text a terminal update carries. ACP expresses a failure as `status: failed`
 * plus content or `rawOutput`; there is no separate error field, and a metadata
 * `error` is read only when a runtime adds one.
 */
function resultText(update: Record<string, unknown>, failure: boolean): string {
  const texts: string[] = []
  for (const block of Array.isArray(update.content) ? update.content : []) {
    const value = block as { text?: unknown; content?: { text?: unknown } }
    if (typeof value.text === "string") texts.push(value.text)
    else if (typeof value.content?.text === "string") texts.push(value.content.text)
  }
  const raw = update.rawOutput
  if (typeof raw === "string") texts.push(raw)
  else if (raw && typeof raw === "object") {
    const value = raw as { message?: unknown; error?: unknown; text?: unknown }
    for (const candidate of [value.message, value.error, value.text]) {
      if (typeof candidate === "string") texts.push(candidate)
    }
  }
  const meta = update._meta as { error?: { message?: unknown } } | undefined
  if (failure && typeof meta?.error?.message === "string") texts.push(meta.error.message)
  const text = texts.join("\n").trim()
  if (text.length === 0) return failure ? "The call failed." : "The call completed."
  return text.length > 100_000 ? `${text.slice(0, 100_000)}…` : text
}

/** A `session/load` failure, named as what the user has to do about it (§3.1). */
function loadFailure(sessionId: string, error: unknown): Refused {
  const text = sanitize(error, 400)
  if (/busy|lease|in use|locked/i.test(text)) {
    return new Refused(
      `vibe-agent: the Vibe session ${sessionId} is owned by another live process (${text}). Close the other ` +
        "Vibe client using this account and session, then retry; a session has one owner at a time.",
    )
  }
  return new Refused(
    `vibe-agent: the saved Vibe session ${sessionId} could not be reopened (${text}). Its log may have been ` +
      "removed or its Vibe home changed. Start a new OpenCode session to begin a fresh Vibe session.",
  )
}

/** Resolves `true` when `value` settles within `ms`; the losing timer is cleared. */
async function within(value: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      value.then(
        () => true as const,
        () => true as const,
      ),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(0, ms))
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Whether a path is an existing directory; the session cwd must be one. */
export function isDirectory(path: string): boolean {
  try {
    return isAbsolute(path) && statSync(path).isDirectory()
  } catch {
    return false
  }
}
