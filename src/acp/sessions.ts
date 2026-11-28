// One managed OpenCode session: its Vibe generations, prompts, frozen cohorts,
// quarantine and reconciliation (SPEC §7.2–§7.8, §8).
//
// Fencing — closing admission, cancelling, retiring a route — happens
// synchronously before the session lock is taken, so a stop can never wait on a
// step that is waiting on the stop. Every generation is registered as current
// before its first await, so a stop that arrives during startup fences that
// generation instead of racing into the next one (Oracle review 4, Blocker 4/5).
// Callbacks are bound to the generation they were created for; nothing looks up
// "whatever is current" when a late event arrives.

import { randomUUID } from "node:crypto"
import { join } from "node:path"
import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { AcpClient, type ConfigOption, type PromptResponse } from "./client.ts"
import type { Log } from "../log.ts"
import { CANCELLED_MESSAGE } from "../config.ts"
import type { SessionKind } from "../config.ts"
import { hash, hashes, systemText } from "../sync/fingerprint.ts"
import type { Entry as RecordEntry, Records } from "../sync/record.ts"
import { decide } from "../sync/decide.ts"
import { catchUp, checkpoint, reconciliation, render, systemBlock, type TextBlock } from "../model/prompt.ts"
import { ZERO, delta, readUsage, type FinishReason, type TurnEvent, type UsageSnapshot } from "../model/convert.ts"
import { make as table, type Interface as Table, type Invocation, type Outcome, type State } from "../bridge/invocations.ts"
import { outcome as toOutcome } from "../bridge/result.ts"
import { start as startBridge, publish, type Bridge, type PublishedTool } from "../bridge/server.ts"
import { childEnv, homeID, homePath, prepare, removeHome } from "../runtime/home.ts"
import { stopAll } from "../runtime/process.ts"

export interface RunRequest {
  readonly sessionID?: string
  readonly kind: SessionKind
  readonly model: string
  readonly thinking?: string
  readonly prompt: LanguageModelV3Prompt
  readonly tools: readonly LanguageModelV3FunctionTool[]
  readonly signal: AbortSignal
  readonly emit: (event: TurnEvent) => void
}

export interface SessionsOptions {
  readonly binary: string | undefined
  readonly args?: readonly string[]
  readonly env: NodeJS.ProcessEnv
  readonly cwd: string
  readonly homesRoot: string
  readonly records: Records
  readonly log: Log
  /** How long a cancelled Vibe prompt may take before its process is stopped. */
  readonly drainTimeoutMs?: number
  /** The setup that owns every child this instance spawns. */
  readonly owner?: string
}

const DEFAULT_DRAIN_MS = 15_000
/** Answer for a parked request whose generation ended without a user stop. */
const RELEASED_MESSAGE = "This Vibe generation ended before the host answered."
/** States that can still be resolved by a host result. */
const OPEN: ReadonlySet<State> = new Set<State>(["received", "frozen", "emitted", "committed"])

/** The generation was fenced while a startup or control request was in flight. */
class Fenced extends Error {
  constructor() {
    super("vibe-agent: the generation was fenced")
    this.name = "Fenced"
  }
}

/** A utility request was stopped by its own stream. */
class Stopped extends Error {
  constructor() {
    super("vibe-agent: the utility request was stopped")
    this.name = "Stopped"
  }
}

type Settled =
  | { readonly status: "done"; readonly response: PromptResponse }
  | { readonly status: "error"; readonly error: unknown }

interface Turn {
  readonly settled: Promise<Settled>
  parked: boolean
  pending: string[]
}

class Live {
  bridge?: Bridge
  client?: AcpClient
  acpSessionID = ""
  status: "live" | "quarantined" | "retired" = "live"
  /** Text and reasoning are forwarded only while this is true. */
  text = false
  cancelling = false
  closed = false
  config: readonly ConfigOption[] = []
  model?: string
  thinking?: string
  /** The level the runtime reports for the current model before any override. */
  thinkingBase?: string
  /** A reasoning override is in effect and must be cleared when it is removed. */
  thinkingOverride = false
  /** Cumulative usage Vibe reported for this session. */
  usage: UsageSnapshot = { ...ZERO }
  /** Cumulative usage already reported to OpenCode. */
  debited: UsageSnapshot = { ...ZERO }
  turn?: Turn
  /**
   * Aborted when this generation is fenced, so a request awaiting a handshake,
   * a session or a control write returns instead of holding the session lock
   * for as long as the child takes (Oracle re-check 1 #6).
   */
  readonly cancel = new AbortController()

  constructor(
    readonly id: string,
    readonly token: string,
    readonly tools: readonly PublishedTool[],
    readonly toolsHash: string,
  ) {}
}

type Decision = { readonly kind: "fresh" | "changed" | "continue" | "catch-up"; readonly start: number }
type Mode = "resident" | "loaded" | "new"

interface Utility {
  readonly home: string
  readonly routes: Map<string, (update: Record<string, unknown>) => void>
  client?: AcpClient
  starting?: Promise<AcpClient>
}

export class Sessions {
  private readonly entries = new Map<string, Entry>()
  private utility?: Utility
  private disposed = false

  constructor(private readonly options: SessionsOptions) {}

  get log(): Log {
    return this.options.log
  }

  async run(request: RunRequest): Promise<void> {
    if (request.kind !== "primary") return this.runUtility(request)
    const sessionID = request.sessionID
    if (!sessionID) throw new Error("vibe-agent: a primary request without an OpenCode session id")
    const entry = this.entry(sessionID)
    await entry.lock.run(() => this.turn(entry, request))
  }

  /** OpenCode stopped work in this session (SPEC §7.8). Idempotent. */
  async stop(sessionID: string, reason: string): Promise<void> {
    const entry = this.entries.get(sessionID)
    if (!entry) return
    // The event belongs to the generation current when it was issued, never to
    // whatever exists when the queued cleanup finally runs.
    const target = entry.live?.id
    this.fence(entry, reason, target)
    await entry.lock.run(async () => {
      if (target !== undefined && entry.live && entry.live.id !== target) return
      await this.closeLive(entry, CANCELLED_MESSAGE)
      this.forgetRecovery(entry)
      await this.persist(entry)
    })
  }

  /** Test and diagnostics view of one session's generation state. */
  inspect(sessionID: string): {
    generation?: string
    status?: "live" | "quarantined" | "retired"
    parked: boolean
    pending: Array<{ id: string; tool: string; state: string }>
    /** Every recorded invocation, including terminal and rejected ones. */
    invocations: Array<{ id: string; tool: string; state: string }>
    unsettled: boolean
  } | undefined {
    const entry = this.entries.get(sessionID)
    if (!entry) return undefined
    return {
      ...(entry.live ? { generation: entry.live.id, status: entry.live.status } : {}),
      parked: entry.live?.turn?.parked ?? false,
      pending: entry.table
        .pendingReconciliation()
        .map((invocation) => ({ id: invocation.id, tool: invocation.tool, state: invocation.state })),
      invocations: [...entry.table.all()].map((invocation) => ({
        id: invocation.id,
        tool: invocation.tool,
        state: invocation.state,
      })),
      unsettled: entry.table.unsettled(),
    }
  }

  async remove(sessionID: string): Promise<void> {
    await this.stop(sessionID, "session deleted")
    const entry = this.entries.get(sessionID)
    this.entries.delete(sessionID)
    // A deleted session that this setup never opened still has a home on disk.
    const home = entry?.home ?? homePath(sessionID, this.options.homesRoot)
    try {
      removeHome(this.options.homesRoot, home)
    } catch (error) {
      this.log("warn", "home.remove.failed", { sessionID, error: String(error) })
    }
    await this.options.records.remove(sessionID)
  }

  async dispose(): Promise<void> {
    // Fence before taking any lock: a step parked on a prompt holds the lock,
    // and only the fence can make that prompt return.
    this.disposed = true
    for (const entry of this.entries.values()) {
      entry.disposed = true
      this.fence(entry, "dispose")
    }
    for (const [sessionID, entry] of [...this.entries]) {
      await entry.lock.run(async () => {
        await this.closeLive(entry, undefined)
        await this.persist(entry)
      })
      this.entries.delete(sessionID)
    }
    const utility = this.utility
    this.utility = undefined
    if (utility) {
      await utility.client?.close().catch(() => {})
      try {
        removeHome(this.options.homesRoot, utility.home)
      } catch {
        // Best effort.
      }
    }
    const teardowns = await stopAll(this.options.owner).catch(() => new Map())
    for (const [, result] of teardowns) {
      if (!result.confirmed) this.log("warn", "vibe.teardown.unconfirmed", { note: result.note })
    }
  }

  private entry(sessionID: string): Entry {
    const existing = this.entries.get(sessionID)
    if (existing) return existing
    const home = homePath(sessionID, this.options.homesRoot)
    const entry = new Entry(sessionID, home, (invocation) => this.lost(sessionID, invocation))
    this.entries.set(sessionID, entry)
    return entry
  }

  /** True while a generation is the current, unfenced, un-closed one. */
  private current(entry: Entry, live: Live): boolean {
    return (
      entry.live === live &&
      live.status === "live" &&
      !live.closed &&
      !entry.disposed &&
      !this.disposed
    )
  }

  /** The generation is current and its ACP connection has not ended. */
  private still(entry: Entry, live: Live): boolean {
    return this.current(entry, live) && live.client !== undefined && !live.client.ended
  }

  // ---------------------------------------------------------------- primary

  private async turn(entry: Entry, request: RunRequest): Promise<void> {
    const abort = aborted(request.signal)
    // A stop closes whatever generation this turn is building, even while it is
    // still handshaking or writing a control option (SPEC §7.8, Oracle re-check
    // 1 #3/#6).
    const cancel = () => this.fence(entry, "aborted signal")
    request.signal.addEventListener("abort", cancel, { once: true })
    try {
      await this.ensureRecord(entry)
      const stopped = entry.takeStopped()
      if (request.signal.aborted || entry.disposed) {
        this.fence(entry, "aborted signal")
        await this.closeLive(entry, CANCELLED_MESSAGE)
        this.forgetRecovery(entry)
        await this.persist(entry)
        this.finish(request, "other", "cancelled")
        return
      }

      const collected = collect(request.prompt, entry.table)
      // A user stop and an interrupted tool both dominate: results are never
      // released into a program the user stopped (SPEC §7.8).
      const rebuild = stopped || collected.aborted
      // What the host reported is recorded here but handed over only after the
      // complete cohort, the prefix, the tool set and the abort were checked
      // (Oracle re-check 1 #2). A result recorded for a fenced generation goes
      // to reconciliation instead.
      for (const [id, outcome] of collected.results) entry.table.record(id, outcome)
      if (rebuild) {
        this.fence(entry, stopped ? "user stop" : "tool aborted")
        await this.closeLive(entry, CANCELLED_MESSAGE)
        this.forgetRecovery(entry)
      }

      // A changed tool set restarts the process at a clean boundary (SPEC §7.1).
      const toolsHash = toolsHashOf(request.tools)
      const current = entry.live
      if (current && (!this.still(entry, current) || current.toolsHash !== toolsHash)) {
        await this.closeLive(entry, undefined)
      }

      // Reuse, reload and replacement are decided from the sync decision and the
      // generation's identity before anything is fed to it: history edits, a
      // changed system prompt and a changed tool set all replace, never extend,
      // the stale transcript (Oracle review 4, Major 6).
      const system = systemText(request.prompt)
      const systemChanged = entry.record?.systemHash !== (system ? hash(system) : undefined)
      const decision: Decision = rebuild ? { kind: "fresh", start: 0 } : decide(request.prompt, entry.record)
      const reusable =
        !rebuild &&
        !systemChanged &&
        decision.kind !== "fresh" &&
        decision.kind !== "changed" &&
        (entry.live?.toolsHash === undefined || entry.live.toolsHash === toolsHash)

      const parked = entry.live
      if (reusable && parked?.turn?.parked) {
        const cohort = parked.turn.pending
        const missing = cohort.filter((id) => !collected.results.has(id))
        // Only a complete cohort, an authorized reuse and a live request may
        // put host results back into the old program: a partial cohort could
        // otherwise let Vibe act on an outcome the next step would re-report.
        if (missing.length === 0 && !abort.signal.aborted && this.still(entry, parked)) {
          entry.table.release(cohort)
          if (entry.record) entry.record.groups = hashes(request.prompt)
          await this.step(entry, parked, request, abort)
          return
        }
        this.log("warn", "turn.cannot-continue", { sessionID: entry.id, missing })
        // The parked program may not be resumed: close it before anything of
        // its cohort is handed over.
        await this.closeLive(entry, undefined)
      }

      if (!rebuild && !reusable && entry.live) await this.closeLive(entry, undefined)
      if (!rebuild && entry.table.pendingReconciliation().length > 0) {
        // A generation cannot be continued and unresolved work exists (a
        // quarantine, a replacement or a partial cohort): reconcile in a fresh
        // session (SPEC §7.6.4).
        return await this.reconcile(entry, request, abort)
      }

      const reuse = reusable
      let session: Live | undefined
      let mode: Mode = "new"
      const resident = reuse ? entry.live : undefined
      if (resident && resident.toolsHash === toolsHash) {
        await this.applyControls(resident, request.model, request.thinking)
        if (this.still(entry, resident)) {
          session = resident
          mode = "resident"
        } else {
          await this.closeLive(entry, undefined)
        }
      }
      if (!session) {
        if (entry.live) await this.closeLive(entry, undefined)
        const opened = await this.open(
          entry,
          request,
          reuse && this.cleanBoundary(entry, toolsHash, system || undefined),
        )
        if (!opened) {
          this.finish(request, "other", "cancelled")
          return
        }
        session = opened.live
        mode = opened.loaded ? "loaded" : "new"
      }

      const blocks = this.blocks(entry, request, decision, mode, [])
      if (blocks.length === 0) {
        this.finish(request, "stop", "nothing_to_send")
        return
      }
      if (abort.signal.aborted) {
        this.fence(entry, "aborted signal")
        await this.closeLive(entry, CANCELLED_MESSAGE)
        this.forgetRecovery(entry)
        await this.persist(entry)
        this.finish(request, "other", "cancelled")
        return
      }
      // Persist the dirty transition before a prompt can reach Vibe, so a hard
      // exit cannot leave a clean record pointing at an interrupted transcript.
      await this.markDirty(entry)
      // A stop during the dirty write is still a stop: nothing may be prompted
      // into a generation the user ended (SPEC §7.8).
      if (abort.signal.aborted) {
        this.fence(entry, "aborted signal")
        await this.closeLive(entry, CANCELLED_MESSAGE)
        this.forgetRecovery(entry)
        await this.persist(entry)
        this.finish(request, "other", "cancelled")
        return
      }
      if (!this.still(entry, session)) {
        this.finish(request, "other", "cancelled")
        return
      }
      void this.startPrompt(session, blocks)
      this.recordPrompt(entry, request, session)
      await this.persist(entry)
      await this.step(entry, session, request, abort)
    } finally {
      request.signal.removeEventListener("abort", cancel)
      abort.dispose()
    }
  }

  /** A fresh Vibe session built from OpenCode history, with host outcomes as data. */
  private async reconcile(entry: Entry, request: RunRequest, abort: AbortView): Promise<void> {
    await this.closeLive(entry, undefined)
    // Every unresolved record of the generations this setup retired is the
    // replacement's business, including the one closed just above.
    const pending = entry.table.pendingReconciliation()
    const opened = await this.open(entry, request, false)
    if (!opened) {
      this.finish(request, "other", "cancelled")
      return
    }
    const collected = collect(request.prompt, entry.table)
    // A *delivered* sibling is excluded from the block only when the visible
    // checkpoint already carries its host tool-result by id; everything else is
    // named with its outcome, or as unknown (Oracle re-check 1, owner caveat 1).
    const visible = new Set<string>()
    for (const message of request.prompt) {
      if (message.role === "system") continue
      for (const part of message.content) {
        if (part.type === "tool-result") visible.add(part.toolCallId)
      }
    }
    const delivered = entry.table.delivered()
    const shown = delivered.filter((invocation) => visible.has(invocation.id))
    entry.table.incorporate(shown.map((invocation) => invocation.id))
    const named = [...pending, ...delivered.filter((invocation) => !visible.has(invocation.id))]
    const entries = named.map((invocation) => {
      // OpenCode's committed result is authoritative; the journal keeps no
      // outputs of its own (Paladin M4).
      const outcome = collected.results.get(invocation.id) ?? invocation.outcome
      return {
        id: invocation.id,
        tool: invocation.tool,
        ...(outcome ? { outcome } : {}),
      }
    })
    const blocks = this.blocks(entry, request, { kind: "fresh", start: 0 }, "new", entries)
    await this.markDirty(entry)
    if (abort.signal.aborted || !this.still(entry, opened.live)) {
      await this.closeLive(entry, CANCELLED_MESSAGE)
      this.forgetRecovery(entry)
      await this.persist(entry)
      this.finish(request, "other", "cancelled")
      return
    }
    const accepted = this.startPrompt(opened.live, blocks)
    this.recordPrompt(entry, request, opened.live)
    // Incorporated only once the rebuilt prompt reached the runtime and the
    // generation survived the write; a failed start keeps the records for the
    // next attempt (Oracle re-check 1 #7).
    if (await accepted) {
      entry.table.incorporate(named.map((invocation) => invocation.id))
      this.log("info", "generation.reconciled", {
        sessionID: entry.id,
        generation: opened.live.id,
        invocations: entries.map((entry) => `${entry.tool}:${entry.outcome ? "known" : "unknown"}`),
      })
    }
    await this.persist(entry)
    await this.step(entry, opened.live, request, abort)
  }

  /**
   * Builds one generation. The live record is published before the first await
   * so a stop during startup fences it, and every startup request is raced
   * against that fence so it cannot hold the session lock (Oracle re-check 1 #6).
   * `undefined` means the generation was fenced before it was usable.
   */
  private async open(
    entry: Entry,
    request: RunRequest,
    mayLoad: boolean,
  ): Promise<{ live: Live; loaded: boolean } | undefined> {
    const toolsHash = toolsHashOf(request.tools)
    const generation = randomUUID()
    const token = randomUUID()
    entry.table.addGeneration(generation)
    this.log.register?.(token)
    const published = publish(request.tools)
    const live = new Live(generation, token, published, toolsHash)
    entry.live = live
    if (request.signal.aborted) return await this.abandon(entry, live)
    try {
      await prepare({
        home: entry.home,
        root: this.options.homesRoot,
        remotes: published.map((tool) => tool.remote),
        log: this.log,
      })
      if (!this.current(entry, live)) return await this.abandon(entry, live)
      live.bridge = await startBridge({
        generation,
        token,
        tools: request.tools,
        table: entry.table,
        log: this.log,
      })
      if (!this.current(entry, live)) return await this.abandon(entry, live)
      // Synchronous: the child handle exists on `live` before the first await,
      // so a fence can kill a client that is still handshaking.
      live.client = AcpClient.start({
        binary: this.options.binary ?? "",
        ...(this.options.args ? { args: this.options.args } : {}),
        ...(this.options.owner === undefined ? {} : { owner: this.options.owner }),
        cwd: this.options.cwd,
        env: childEnv(this.options.env, entry.home),
        log: this.log,
        onUpdate: (notification) => this.update(entry, live, notification),
        onRetry: (params) => this.retried(entry, live, params),
      })
    } catch (error) {
      await this.abandon(entry, live)
      throw error
    }
    try {
      await this.until(live, live.client.initialize())
      if (!this.still(entry, live)) return await this.abandon(entry, live)
      const server = AcpClient.mcpServer(live.bridge!.url, live.bridge!.headers)
      let acpSessionID: string | undefined
      let loaded = false
      const record = entry.record
      if (record && mayLoad && this.cleanBoundary(entry, toolsHash, systemText(request.prompt) || undefined)) {
        try {
          const response = await this.until(
            live,
            live.client.loadSession({
              sessionId: record.vibeSessionID,
              cwd: this.options.cwd,
              mcpServers: [server],
            }),
          )
          acpSessionID = response.sessionId
          live.config = response.configOptions ?? []
          loaded = true
          this.log("info", "vibe.session.loaded", { sessionID: entry.id, vibeSessionID: acpSessionID })
        } catch (error) {
          this.log("warn", "vibe.session.load.failed", { sessionID: entry.id, error: String(error) })
          // A failed load does not guarantee a clean client: retire it before
          // rebuilding rather than reusing a half-initialized generation.
          await this.abandon(entry, live)
          // A stop during the fallback must not produce another generation.
          if (error instanceof Fenced || request.signal.aborted) return undefined
          return await this.open(entry, request, false)
        }
      }
      if (!acpSessionID) {
        const response = await this.until(
          live,
          live.client.newSession({ cwd: this.options.cwd, mcpServers: [server] }),
        )
        acpSessionID = response.sessionId
        live.config = response.configOptions ?? []
        this.log("info", "vibe.session.new", { sessionID: entry.id, vibeSessionID: acpSessionID })
      }
      live.acpSessionID = acpSessionID
      live.text = true
      // Controls are applied to the options ACP actually reported, so the very
      // first primary request runs with the requested model and level.
      await this.applyControls(live, request.model, request.thinking)
      if (!this.still(entry, live)) return await this.abandon(entry, live)
      return { live, loaded }
    } catch (error) {
      await this.abandon(entry, live)
      if (error instanceof Fenced || request.signal.aborted) return undefined
      throw error
    }
  }

  /** A startup request that stops mattering the moment its generation is fenced. */
  private async until<T>(live: Live, value: Promise<T>): Promise<T> {
    if (live.cancel.signal.aborted) throw new Fenced()
    let listener: (() => void) | undefined
    const fenced = new Promise<never>((_, reject) => {
      listener = () => reject(new Fenced())
      live.cancel.signal.addEventListener("abort", listener, { once: true })
    })
    try {
      return await Promise.race([value, fenced])
    } finally {
      if (listener) live.cancel.signal.removeEventListener("abort", listener)
      // The losing request keeps running; its rejection is not a turn failure.
      void value.catch(() => {})
    }
  }

  private async abandon(entry: Entry, live: Live): Promise<undefined> {
    if (entry.live === live) entry.live = undefined
    live.closed = true
    live.text = false
    live.status = "retired"
    entry.table.setStatus(live.id, "retired")
    entry.table.releaseGeneration(live.id, RELEASED_MESSAGE)
    await live.bridge?.close().catch(() => {})
    await this.teardown(entry, live)
    return undefined
  }

  /**
   * Starts one prompt and reports whether it reached the runtime: the request
   * was written to the child and the generation survived it. A rebuilt
   * transcript may only be called incorporated after that.
   */
  private startPrompt(live: Live, blocks: readonly TextBlock[]): Promise<boolean> {
    const client = live.client
    if (!client) return Promise.resolve(false)
    live.text = true
    const accepted = client.nextWrite()
    const settled = client
      .prompt(live.acpSessionID, blocks as unknown as Array<Record<string, unknown>>)
      .then(
        (response): Settled => ({ status: "done", response }),
        (error): Settled => ({ status: "error", error }),
      )
    void settled.then((value) => {
      if (value.status === "error") this.log("warn", "vibe.prompt.failed", { error: String(value.error) })
    })
    live.turn = { settled, parked: false, pending: [] }
    return accepted
  }

  private async step(entry: Entry, live: Live, request: RunRequest, abort: AbortView): Promise<void> {
    await this.readStep(entry, live, request, abort)
    await this.persist(entry)
  }

  private async readStep(entry: Entry, live: Live, request: RunRequest, abort: AbortView): Promise<void> {
    const emit = (event: TurnEvent) => {
      if (!this.still(entry, live) && event.type !== "finish") return
      try {
        request.emit(event)
      } catch (error) {
        this.log("warn", "stream.emit.failed", { sessionID: entry.id, error: String(error) })
      }
    }
    entry.emit = emit
    try {
      for (;;) {
        if (entry.table.hasReceived(live.id)) {
          if (await this.freeze(entry, live, emit)) return
          // The cohort never reached the host; the step keeps waiting.
          continue
        }

        // One owner for the stop: the outer race. The waiter below is cancelled
        // with it, so a prompt that finishes normally cannot leave a loser
        // behind (Oracle re-check 1 #12).
        const stop = new AbortController()
        const winner = await (async () => {
          try {
            return await Promise.race([
              this.waitForWork(entry, live, stop.signal).then((kind) =>
                kind === "cohort" ? { kind: "cohort" as const } : { kind: "closed" as const },
              ),
              live.turn!.settled.then((settled) => ({ kind: "prompt" as const, settled })),
              abort.promise.then(() => ({ kind: "aborted" as const })),
            ])
          } finally {
            stop.abort()
          }
        })()

        if (winner.kind === "cohort") {
          if (await this.freeze(entry, live, emit)) return
          continue
        }
        if (winner.kind === "closed") {
          if (live.status !== "live" || live.closed || entry.disposed) {
            // Fenced or quarantined: Vibe's cancelled finish is suppressed
            // (SPEC §7.6.3).
            emit({ type: "finish", reason: "stop", raw: "generation_closed" })
            return
          }
          // The child died on its own: SPEC §10 makes the step fail, rather than
          // appearing as a successful stop.
          entry.recordClean = false
          throw new Error("vibe-agent: the Vibe process exited during the turn")
        }
        if (winner.kind === "aborted") {
          this.fence(entry, "aborted signal")
          await this.closeLive(entry, CANCELLED_MESSAGE)
          this.forgetRecovery(entry)
          emit({ type: "finish", reason: "stop", raw: "cancelled" })
          return
        }

        const settled = winner.settled
        if (settled.status === "error") {
          entry.recordClean = false
          throw settled.error
        }
        const stopReason = settled.response.stopReason ?? "end_turn"
        entry.recordClean = stopReason === "end_turn"
        const reported = usageOf(settled.response)
        if (reported && !progressed(live.usage, live.debited)) {
          // Nothing arrived through `usage_update`: the response is the fallback,
          // and it is cumulative like the notifications.
          live.usage = reported
        }
        this.reportUsage(live, emit)
        emit({
          type: "finish",
          reason: stopReason === "max_tokens" ? "length" : stopReason === "end_turn" ? "stop" : "other",
          raw: stopReason,
        })
        return
      }
    } finally {
      entry.emit = undefined
    }
  }

  /** Returns true when the step ended, false when the cohort never left. */
  private async freeze(entry: Entry, live: Live, emit: (event: TurnEvent) => void): Promise<boolean> {
    const cohort = entry.table.freeze(live.id)
    if (cohort.length === 0) {
      emit({ type: "finish", reason: "stop", raw: "empty_cohort" })
      return true
    }
    const ids = cohort.map((invocation) => invocation.id)
    // Usage accrues before the step parks, so it is debited here rather than
    // being carried into the next step (Oracle review 4, Major 9).
    this.reportUsage(live, emit)
    // Durable dispatch intent before a tool-call part leaves for OpenCode.
    await this.persist(entry)
    if (!this.still(entry, live)) {
      // The generation was fenced while the intent was written: nothing was
      // handed to the host, so nothing may be reported as executed and no
      // `tool-calls` finish may claim a cohort.
      entry.table.reject(ids)
      emit({ type: "finish", reason: "stop", raw: "generation_closed" })
      return true
    }
    // Only the invocations that actually made frozen → emitted reached the
    // host. A request that closed during the write is `rejected` and is never
    // announced, and an empty result claims no tool step at all (Oracle
    // re-check 1 #1).
    const emitted = entry.table.dispatch(ids)
    if (emitted.length === 0) {
      this.log("warn", "cohort.rejected", { sessionID: entry.id, generation: live.id, ids })
      return false
    }
    if (emitted.length < ids.length) {
      // A request that closed while the intent was written never reached the
      // host and is reported as such, never as work that ran.
      const skipped = new Set(emitted.map((invocation) => invocation.id))
      this.log("warn", "cohort.partial", {
        sessionID: entry.id,
        generation: live.id,
        rejected: ids.filter((id) => !skipped.has(id)),
      })
    }
    emit({
      type: "tool-calls",
      calls: emitted.map((invocation) => ({
        id: invocation.id,
        tool: invocation.tool,
        input: invocation.input,
      })),
    })
    emit({ type: "finish", reason: "tool-calls", raw: "tool_calls" })
    if (live.turn) {
      live.turn.parked = true
      live.turn.pending = emitted.map((invocation) => invocation.id)
    }
    this.log("info", "cohort.frozen", { sessionID: entry.id, generation: live.id, ids: live.turn?.pending })
    return true
  }

  /** Emits the delta since the last debited snapshot. */
  private reportUsage(live: Live, emit: (event: TurnEvent) => void): void {
    const usage = delta(live.debited, live.usage)
    live.debited = { ...live.usage }
    if ((usage.inputTokens.total ?? 0) + (usage.outputTokens.total ?? 0) > 0) {
      emit({ type: "usage", usage })
    }
  }

  private async waitForWork(entry: Entry, live: Live, cancel: AbortSignal): Promise<"cohort" | "closed"> {
    for (;;) {
      if (cancel.aborted) return "closed"
      if (live.status !== "live" || live.closed || entry.disposed) return "closed"
      if (entry.table.hasReceived(live.id)) return "cohort"
      if (live.client?.ended) return "closed"
      const wait = entry.table.startWait()
      let listener: (() => void) | undefined
      const cancelled = new Promise<void>((resolve) => {
        listener = () => resolve()
        cancel.addEventListener("abort", listener, { once: true })
      })
      try {
        await Promise.race([wait.promise, cancelled])
      } finally {
        wait.cancel()
        if (listener) cancel.removeEventListener("abort", listener)
      }
    }
  }

  // -------------------------------------------------------- fencing paths

  /**
   * Close admission and cancel, synchronously: a step waiting on this
   * generation is woken by the status change, so the lock is never held by the
   * stopping side.
   */
  private fence(entry: Entry, reason: string, target?: string): void {
    const live = entry.live
    if (target !== undefined && live && live.id !== target) return
    entry.stopped = true
    if (!live) return
    // A request still awaiting its handshake, a session or a control write
    // returns now; its generation is never reused (SPEC §7.8 ordering).
    live.cancel.abort()
    if (live.status === "live") {
      live.status = "retired"
      this.log("info", "generation.fenced", { sessionID: entry.id, generation: live.id, reason })
      entry.table.setStatus(live.id, "retired")
      live.cancelling = true
      void live.client?.cancel(live.acpSessionID)
    } else {
      entry.table.setStatus(live.id, live.status)
    }
    live.text = false
  }

  /** A lost request quarantines its whole generation (SPEC §7.6). */
  private lost(sessionID: string, invocation: Invocation): void {
    const entry = this.entries.get(sessionID)
    if (!entry) return
    const live = entry.live
    if (!live || live.id !== invocation.generation || live.status !== "live") return
    live.status = "quarantined"
    live.text = false
    entry.table.setStatus(live.id, "quarantined")
    this.log("warn", "generation.quarantined", {
      sessionID,
      generation: live.id,
      invocation: invocation.id,
      tool: invocation.tool,
    })
    live.cancelling = true
    void live.client?.cancel(live.acpSessionID)
    void entry.lock.run(async () => {
      // The cleanup belongs to the generation that was quarantined; a
      // replacement built meanwhile is never touched.
      if (entry.live !== live) return
      await this.closeLive(entry, undefined)
      // Reconciliation is the next legitimate request's job; never feed late
      // results into the old program.
      this.log("info", "generation.quarantined.ready", { sessionID, generation: invocation.generation })
    })
  }

  /**
   * Cancel, drain, settle or release parked requests, retire the route, stop
   * the process. `settleWith` is a user stop; without it the generation ended
   * for another reason and unresolved outcomes stay eligible for reconciliation.
   */
  private async closeLive(entry: Entry, settleWith: string | undefined): Promise<void> {
    const live = entry.live
    if (!live || live.closed) return
    live.closed = true
    live.text = false
    // Anything still waiting on this generation's startup or controls stops
    // waiting here, before the teardown that needs the lock runs.
    live.cancel.abort()
    if (live.status === "live") {
      live.status = "retired"
      entry.table.setStatus(live.id, "retired")
    }
    if (live.client && !live.cancelling && live.acpSessionID) {
      live.cancelling = true
      await live.client.cancel(live.acpSessionID).catch(() => {})
    }
    if (live.turn && !(await this.drain(live))) {
      this.log("warn", "vibe.drain.timeout", { sessionID: entry.id, generation: live.id })
    }
    if (settleWith) entry.table.cancelGeneration(live.id, settleWith)
    else entry.table.releaseGeneration(live.id, RELEASED_MESSAGE)
    entry.table.setStatus(live.id, "retired")
    await live.bridge?.close().catch(() => {})
    await this.teardown(entry, live)
    // The route and the bearer are gone: the token no longer needs scrubbing.
    this.log.unregister?.(live.token)
    if (entry.live === live) entry.live = undefined
  }

  /**
   * Stops the runtime child and records a teardown that could not be confirmed,
   * so a surviving process is visible in the log rather than silent.
   */
  private async teardown(entry: Entry, live: Live): Promise<void> {
    const result = await live.client?.close().catch(() => undefined)
    if (result && !result.confirmed) {
      this.log("warn", "vibe.teardown.unconfirmed", {
        sessionID: entry.id,
        generation: live.id,
        note: result.note,
      })
    }
  }

  /** Bounded drain; the timer is always cleared. */
  private async drain(live: Live): Promise<boolean> {
    const turn = live.turn
    if (!turn) return true
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const budget = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), this.options.drainTimeoutMs ?? DEFAULT_DRAIN_MS)
        timer.unref?.()
      })
      return await Promise.race([turn.settled.then(() => true as const), budget])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /** Waits for a request that was already cancelled, bounded and without throwing. */
  private async bounded(value: Promise<unknown>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        value.catch(() => {}),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.options.drainTimeoutMs ?? DEFAULT_DRAIN_MS)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private forgetRecovery(entry: Entry): void {
    // A user stop suppresses automatic recovery even after a Vibe loss.
    const pending = entry.table.pendingReconciliation().map((invocation) => invocation.id)
    entry.table.incorporate(pending)
    entry.recordClean = false
    if (entry.record) entry.record.clean = false
  }

  // ------------------------------------------------------------ bookkeeping

  private async ensureRecord(entry: Entry): Promise<void> {
    if (entry.record) return
    const record = await this.options.records.get(entry.id)
    entry.record = record
    if (entry.hydrated) return
    entry.hydrated = true
    // Saved dispatch intent must be validated before any host result is used,
    // and it invalidates a clean boundary recorded by another process.
    entry.table.seed(Object.values(record?.invocations ?? {}))
    if (record && Object.keys(record.invocations ?? {}).length > 0) record.clean = false
  }

  private async markDirty(entry: Entry): Promise<void> {
    const record = entry.record
    if (!record) return
    entry.recordClean = false
    if (record.clean !== false) {
      record.clean = false
      await this.persist(entry)
    }
  }

  private async persist(entry: Entry): Promise<void> {
    const record = entry.record
    if (!record) return
    record.invocations = entry.table.snapshot()
    record.clean =
      entry.recordClean && entry.table.pendingReconciliation().length === 0 && !entry.table.unsettled()
    const live = entry.live
    if (live) {
      record.generation = live.id
      if (live.acpSessionID) record.vibeSessionID = live.acpSessionID
    }
    record.homeID = homeID(entry.id)
    await this.options.records.set(entry.id, record)
    // Records whose disposition is now durable leave the table: incorporated
    // ones always, terminal and delivered ones at a clean boundary.
    if (record.clean) entry.table.prune()
    else entry.table.pruneIncorporated()
    record.invocations = entry.table.snapshot()
  }

  private cleanBoundary(entry: Entry, toolsHash: string, system: string | undefined): boolean {
    const record = entry.record
    return (
      Boolean(record?.clean) &&
      record?.toolsHash === toolsHash &&
      record?.systemHash === (system ? hash(system) : undefined) &&
      !entry.table.unsettled() &&
      entry.table.pendingReconciliation().length === 0
    )
  }

  private blocks(
    entry: Entry,
    request: RunRequest,
    decision: Decision,
    mode: Mode,
    reconciliationSet: readonly { id: string; tool: string; outcome?: Outcome }[],
  ): TextBlock[] {
    const blocks: TextBlock[] = []
    const system = systemText(request.prompt)
    if (system && (mode === "new" || entry.record?.systemHash !== hash(system))) {
      blocks.push(systemBlock(system))
    }
    if (reconciliationSet.length > 0) blocks.push(reconciliation(reconciliationSet))
    if (mode === "new" || decision.kind === "fresh" || decision.kind === "changed") {
      // A fresh transcript always carries the current instructions and the
      // whole visible history as a tagged checkpoint (Oracle review 4, Major 6).
      blocks.push(...checkpoint(request.prompt))
    } else {
      blocks.push(...catchUp(request.prompt, decision.start))
    }
    return blocks
  }

  private recordPrompt(entry: Entry, request: RunRequest, live: Live): void {
    const system = systemText(request.prompt)
    const record = entry.record ?? {
      generation: live.id,
      vibeSessionID: live.acpSessionID,
      homeID: homeID(entry.id),
      groups: [],
      invocations: {},
    }
    record.generation = live.id
    record.vibeSessionID = live.acpSessionID
    record.homeID = homeID(entry.id)
    record.groups = hashes(request.prompt)
    record.systemHash = system ? hash(system) : undefined
    record.toolsHash = live.toolsHash
    record.clean = false
    entry.record = record
    entry.recordClean = false
  }

  private async applyControls(live: Live, model: string, thinking: string | undefined): Promise<void> {
    const client = live.client
    if (!client || !live.acpSessionID) return
    // Initialize from the options ACP actually reports, never from the request:
    // the cache must not claim a setting that was never written.
    if (live.model === undefined) live.model = optionValue(live.config, "model")
    if (live.thinkingBase === undefined && !live.thinkingOverride) {
      live.thinkingBase = optionValue(live.config, "thinking")
    }
    if (model && model !== live.model) {
      const response = await this.setControl(live, "model", model)
      live.model = model
      if (response.configOptions) live.config = response.configOptions
      // The runtime resets the dependent option when the model changes, so the
      // baseline for the new model is whatever it now reports.
      live.thinking = optionValue(live.config, "thinking")
      live.thinkingBase = live.thinking
      live.thinkingOverride = false
    }
    // ACP publishes no default marker for a select option: the value the
    // runtime reported when the generation opened is the resolved default, and
    // removing the OpenCode variant restores it instead of leaving the last
    // override in effect.
    const target = thinking ?? (live.thinkingOverride ? live.thinkingBase : live.thinking)
    if (target && target !== live.thinking) {
      const response = await this.setControl(live, "thinking", target)
      live.thinking = target
      live.thinkingOverride = thinking !== undefined
      if (response.configOptions) live.config = response.configOptions
    }
  }

  private async setControl(
    live: Live,
    configId: string,
    value: string,
  ): Promise<{ configOptions?: ReadonlyArray<ConfigOption> | null }> {
    const client = live.client!
    try {
      // Raced against the fence: a control write on a stopped generation must
      // not hold the session lock (Oracle re-check 1 #6).
      return await this.until(live, client.setConfigOption(live.acpSessionID, configId, value))
    } catch (error) {
      // A fenced generation is not a rejected option; it is a stopped one.
      if (error instanceof Fenced) throw error
      // A rejected selection is surfaced, never treated as applied (Major 7).
      throw new Error(`vibe-agent: Vibe rejected the ${configId} option "${value}": ${message(error)}`)
    }
  }

  private update(
    entry: Entry,
    live: Live,
    notification: { sessionId: string; update: Record<string, unknown> & { sessionUpdate?: string } },
  ): void {
    if (live.acpSessionID !== "" && notification.sessionId !== live.acpSessionID) return
    const update = notification.update
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        if (!live.text) return
        const content = update.content as { type?: string; text?: string } | undefined
        if (content?.type === "text" && content.text) entry.emit?.({ type: "text", text: content.text })
        return
      }
      case "agent_thought_chunk": {
        if (!live.text) return
        const content = update.content as { type?: string; text?: string } | undefined
        if (content?.type === "text" && content.text) entry.emit?.({ type: "reasoning", text: content.text })
        return
      }
      case "usage_update": {
        // Recorded only; the step reports its own delta when it finishes.
        const usage = readUsage(update)
        if (usage) live.usage = merge(live.usage, usage)
        return
      }
      case "tool_call":
      case "tool_call_update":
        // Bookkeeping only: announcements never decide execution (SPEC §7.3).
        // Arguments and content are not logged (Paladin M4).
        this.log("debug", "vibe.tool-call", {
          id: update.toolCallId,
          tool: (update._meta as { tool_name?: unknown } | undefined)?.tool_name,
          status: update.status,
        })
        return
      default:
        return
    }
  }

  /** `_session/retrying`: documented quota evidence, recorded verbatim. */
  private retried(entry: Entry, live: Live, params: unknown): void {
    this.log("warn", "vibe.retrying", {
      sessionID: entry.id,
      generation: live.id,
      detail: params,
      note: "Vibe retries internally; this adapter never replays a step",
    })
  }

  // ---------------------------------------------------------------- utility

  private async runUtility(request: RunRequest): Promise<void> {
    const emit = (event: TurnEvent) => {
      try {
        request.emit(event)
      } catch {
        // The stream is gone.
      }
    }
    if (request.signal.aborted) {
      emit({ type: "finish", reason: "other", raw: "cancelled" })
      return
    }
    const abort = aborted(request.signal)
    // The stop is raced from the first startup request, not only around the
    // prompt (Oracle re-check 1 #6).
    const stop = <T,>(value: Promise<T>): Promise<T> => this.raced(abort, value)
    let sessionID: string | undefined
    let routes: Map<string, (update: Record<string, unknown>) => void> | undefined
    let client: AcpClient | undefined
    let collected = ""
    let stopped = false
    try {
      const state = await stop(this.utilityClient(abort.signal))
      client = state.client
      routes = state.routes
      const session = await stop(client.newSession({ cwd: this.options.cwd, mcpServers: [] }))
      sessionID = session.sessionId
      const routing = (update: Record<string, unknown>) => {
        if (stopped || update.sessionUpdate !== "agent_message_chunk") return
        const content = update.content as { type?: string; text?: string } | undefined
        if (content?.type === "text" && content.text) collected += content.text
      }
      // Per-request routing: overlapping title and compaction requests never
      // share output (Oracle review 4, Major 8).
      routes.set(sessionID, routing)
      const config = session.configOptions ?? []
      if (request.model && optionValue(config, "model") !== request.model) {
        // The response is not read again: only the model selection matters here
        // (Oracle re-check 1 #12).
        await stop(client.setConfigOption(sessionID, "model", request.model))
      }
      if (request.thinking) {
        await stop(client.setConfigOption(sessionID, "thinking", request.thinking))
      }
      const running = client.prompt(
        sessionID,
        utilityBlocks(request.prompt) as unknown as Array<Record<string, unknown>>,
      )
      running.catch(() => {})
      const outcome = await Promise.race([
        running.then((value) => ({ kind: "done" as const, value })),
        abort.promise.then(() => ({ kind: "stopped" as const })),
      ])
      if (outcome.kind === "stopped") {
        stopped = true
        // A utility request is cancelled, not abandoned: send the cancel and
        // wait for the request itself, bounded.
        await client.cancel(sessionID).catch(() => {})
        await this.bounded(running)
        emit({ type: "finish", reason: "other", raw: "cancelled" })
        return
      }
      if (request.signal.aborted) {
        emit({ type: "finish", reason: "other", raw: "cancelled" })
        return
      }
      if (collected) emit({ type: "text", text: collected })
      const stopReason = outcome.value.stopReason ?? "end_turn"
      emit({
        type: "finish",
        reason: stopReason === "max_tokens" ? "length" : stopReason === "end_turn" ? "stop" : "other",
        raw: stopReason,
      })
    } catch (error) {
      if (!(error instanceof Stopped)) throw error
      emit({ type: "finish", reason: "other", raw: "cancelled" })
    } finally {
      abort.dispose()
      if (sessionID && routes) routes.delete(sessionID)
      // A teardown budget for the throwaway session: an unresponsive close must
      // not outlive the request that owned it (SPEC §7.8).
      if (sessionID && client) await this.bounded(client.closeSession(sessionID)).catch(() => {})
    }
  }

  /** Races one utility request against the stop, from its very first byte. */
  private raced<T>(abort: AbortView, value: Promise<T>): Promise<T> {
    return Promise.race([
      value,
      abort.promise.then(() => {
        throw new Stopped()
      }),
    ])
  }

  private async utilityClient(signal: AbortSignal): Promise<{
    client: AcpClient
    routes: Map<string, (update: Record<string, unknown>) => void>
  }> {
    if (this.disposed) throw new Error("vibe-agent: the plugin is shutting down")
    const home = join(this.options.homesRoot, "utility")
    this.utility ??= { home, routes: new Map() }
    const state = this.utility
    if (state.client && !state.client.ended) return { client: state.client, routes: state.routes }
    if (state.starting) {
      return { client: await this.racedSignal(signal, state.starting), routes: state.routes }
    }
    // Single-flight startup: concurrent first requests never each start a
    // process of their own.
    const starting = (async () => {
      if (state.client) {
        await state.client.close().catch(() => {})
        state.client = undefined
      }
      await prepare({ home, root: this.options.homesRoot, remotes: [], log: this.log })
      // Teardown can start while the home is being prepared.
      if (this.disposed) throw new Error("vibe-agent: the plugin is shutting down")
      if (signal.aborted) throw new Stopped()
      const client = AcpClient.start({
        binary: this.options.binary ?? "",
        ...(this.options.args ? { args: this.options.args } : {}),
        ...(this.options.owner === undefined ? {} : { owner: this.options.owner }),
        cwd: this.options.cwd,
        env: childEnv(this.options.env, home),
        log: this.log,
        onUpdate: (notification) => state.routes.get(notification.sessionId)?.(notification.update),
      })
      // A stop closes a client that is still handshaking instead of waiting.
      const onStop = () => {
        void client.close().catch(() => {})
      }
      signal.addEventListener("abort", onStop, { once: true })
      try {
        await this.racedSignal(signal, client.initialize())
      } catch (error) {
        await client.close().catch(() => {})
        throw error
      } finally {
        signal.removeEventListener("abort", onStop)
      }
      state.client = client
      return client
    })()
    state.starting = starting
    try {
      return { client: await this.racedSignal(signal, starting), routes: state.routes }
    } finally {
      if (state.starting === starting) state.starting = undefined
    }
  }

  private async racedSignal<T>(signal: AbortSignal, value: Promise<T>): Promise<T> {
    if (signal.aborted) throw new Stopped()
    let listener: (() => void) | undefined
    const stopped = new Promise<never>((_, reject) => {
      listener = () => reject(new Stopped())
      signal.addEventListener("abort", listener, { once: true })
    })
    try {
      return await Promise.race([value, stopped])
    } finally {
      if (listener) signal.removeEventListener("abort", listener)
      // The losing request is not this request's failure to report.
      void value.catch(() => {})
    }
  }

  /** Test and diagnostics view of the utility process. */
  get utilityRunning(): boolean {
    return Boolean(this.utility?.client && !this.utility.client.ended)
  }

  private finish(request: RunRequest, reason: FinishReason, raw: string): void {
    try {
      request.emit({ type: "finish", reason, raw })
    } catch {
      // The stream is gone.
    }
  }
}

function collect(prompt: LanguageModelV3Prompt, table: Table): { results: Map<string, Outcome>; aborted: boolean } {
  const results = new Map<string, Outcome>()
  let aborted = false
  for (const message of prompt) {
    if (message.role === "system") continue
    for (const part of message.content) {
      if (part.type !== "tool-result") continue
      const flags = (part.providerOptions?.["vibe-agent"] ?? {}) as { toolError?: boolean; toolAborted?: boolean }
      if (results.has(part.toolCallId)) continue
      results.set(part.toolCallId, toOutcome(part.output, flags.toolError === true))
      // Only an interruption of work that is still open dominates; an abort
      // earlier in the conversation is history (Oracle review 4, Blocker 4).
      const state = table.get(part.toolCallId)?.state
      if (flags.toolAborted === true && state !== undefined && OPEN.has(state)) aborted = true
    }
  }
  return { results, aborted }
}

function toolsHashOf(tools: readonly LanguageModelV3FunctionTool[]): string {
  return hash(tools.map((tool) => ({ name: tool.name, description: tool.description, schema: tool.inputSchema })))
}

function usageOf(response: PromptResponse): UsageSnapshot | undefined {
  const usage = response.usage as
    | { inputTokens?: number; outputTokens?: number; totalTokens?: number; cachedReadTokens?: number }
    | undefined
  if (!usage) return undefined
  return {
    ...(typeof usage.inputTokens === "number" ? { input: usage.inputTokens } : {}),
    ...(typeof usage.outputTokens === "number" ? { output: usage.outputTokens } : {}),
    ...(typeof usage.cachedReadTokens === "number" ? { cached: usage.cachedReadTokens } : {}),
    ...(typeof usage.totalTokens === "number" ? { total: usage.totalTokens } : {}),
  }
}

/** True when more cumulative usage arrived than was already reported. */
function progressed(usage: UsageSnapshot, debited: UsageSnapshot): boolean {
  return (usage.input ?? 0) > (debited.input ?? 0) || (usage.output ?? 0) > (debited.output ?? 0)
}

/** Field-wise update: a notification that omits a field keeps the old value. */
function merge(base: UsageSnapshot, next: UsageSnapshot): UsageSnapshot {
  const pick = (a: number | undefined, b: number | undefined): number | undefined => b ?? a
  const input = pick(base.input, next.input)
  const cached = pick(base.cached, next.cached)
  const output = pick(base.output, next.output)
  const total = pick(base.total, next.total)
  return {
    ...(input === undefined ? {} : { input }),
    ...(cached === undefined ? {} : { cached }),
    ...(output === undefined ? {} : { output }),
    ...(total === undefined ? {} : { total }),
  }
}

function optionValue(options: readonly ConfigOption[], id: string): string | undefined {
  const found = options.find((option) => option.id === id)
  return typeof found?.currentValue === "string" && found.currentValue.length > 0 ? found.currentValue : undefined
}

function utilityBlocks(prompt: LanguageModelV3Prompt): TextBlock[] {
  const system = systemText(prompt)
  const blocks: TextBlock[] = []
  if (system) blocks.push(systemBlock(system))
  blocks.push(...render(prompt))
  return blocks
}

function message(error: unknown): string {
  const value = error as { message?: string }
  return typeof value?.message === "string" ? value.message : String(error)
}

interface AbortView {
  readonly signal: AbortSignal
  readonly promise: Promise<void>
  dispose(): void
}

function aborted(signal: AbortSignal): AbortView {
  if (signal.aborted) return { signal, promise: Promise.resolve(), dispose() {} }
  let listener: (() => void) | undefined
  const promise = new Promise<void>((resolve) => {
    listener = () => resolve()
    signal.addEventListener("abort", listener, { once: true })
  })
  return {
    signal,
    promise,
    dispose() {
      if (listener) signal.removeEventListener("abort", listener)
    },
  }
}

class Mutex {
  private tail: Promise<unknown> = Promise.resolve()
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn)
    this.tail = next.then(
      () => {},
      () => {},
    )
    return next
  }
}

class Entry {
  readonly lock = new Mutex()
  readonly table: Table
  record?: RecordEntry
  live?: Live
  stopped = false
  disposed = false
  hydrated = false
  recordClean = false
  emit?: (event: TurnEvent) => void

  constructor(
    readonly id: string,
    readonly home: string,
    lost: (invocation: Invocation) => void,
  ) {
    this.table = table({ notify: { lost } })
  }

  takeStopped(): boolean {
    const stopped = this.stopped
    this.stopped = false
    return stopped
  }
}
