// One managed OpenCode session: its Vibe generations, prompts, frozen cohorts,
// quarantine and reconciliation (SPEC §7.2–§7.8, §8).
//
// Fencing — closing admission, cancelling, retiring a route — happens
// synchronously before the session lock is taken, so a stop can never wait on a
// step that is waiting on the stop. Everything that decides execution runs
// under the lock.

import { randomUUID } from "node:crypto"
import { join } from "node:path"
import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { AcpClient, type PermissionToolCall, type PromptResponse } from "./client.ts"
import type { Log } from "../log.ts"
import { CANCELLED_MESSAGE, TOOL_ROUTE_PREFIX } from "../config.ts"
import type { SessionKind } from "../config.ts"
import { hash, hashes, systemText } from "../sync/fingerprint.ts"
import type { Entry as RecordEntry, Records } from "../sync/record.ts"
import { decide } from "../sync/decide.ts"
import { catchUp, reconciliation, render, systemBlock, type TextBlock } from "../model/prompt.ts"
import { ZERO, delta, readUsage, type TurnEvent } from "../model/convert.ts"
import { make as table, type Interface as Table, type Invocation, type Outcome } from "../bridge/invocations.ts"
import { outcome as toOutcome } from "../bridge/result.ts"
import {
  publish,
  routeOf,
  start as startBridge,
  type Bridge,
  type PublishedTool,
} from "../bridge/server.ts"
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
}

const DEFAULT_DRAIN_MS = 15_000

type Settled =
  | { readonly status: "done"; readonly response: PromptResponse }
  | { readonly status: "error"; readonly error: unknown }

interface Turn {
  readonly settled: Promise<Settled>
  parked: boolean
  pending: string[]
}

interface Live {
  readonly id: string
  readonly token: string
  readonly bridge: Bridge
  readonly client: AcpClient
  readonly tools: readonly PublishedTool[]
  readonly toolsHash: string
  acpSessionID: string
  status: "live" | "quarantined" | "retired"
  /** Text and reasoning are forwarded only while this is true. */
  text: boolean
  cancelling: boolean
  closed: boolean
  model?: string
  thinking?: string
  usage: { input: number; cached: number; output: number; total: number }
  turn?: Turn
}

type Decision = { readonly kind: "fresh" | "changed" | "continue" | "catch-up"; readonly start: number }

export class Sessions {
  private readonly entries = new Map<string, Entry>()
  private utility?: { client: AcpClient; home: string }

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
    this.fence(entry, reason)
    await entry.lock.run(async () => {
      await this.closeLive(entry, CANCELLED_MESSAGE)
      this.forgetRecovery(entry)
    })
  }

  /** Test and diagnostics view of one session's generation state. */
  inspect(sessionID: string): {
    generation?: string
    status?: "live" | "quarantined" | "retired"
    parked: boolean
    pending: Array<{ id: string; tool: string; state: string }>
  } | undefined {
    const entry = this.entries.get(sessionID)
    if (!entry) return undefined
    return {
      ...(entry.live ? { generation: entry.live.id, status: entry.live.status } : {}),
      parked: entry.live?.turn?.parked ?? false,
      pending: entry.table
        .pendingReconciliation()
        .map((invocation) => ({ id: invocation.id, tool: invocation.tool, state: invocation.state })),
    }
  }

  async remove(sessionID: string): Promise<void> {
    await this.stop(sessionID, "session deleted")
    const entry = this.entries.get(sessionID)
    if (entry) {
      this.entries.delete(sessionID)
      try {
        removeHome(entry.home)
      } catch (error) {
        this.log("warn", "home.remove.failed", { sessionID, error: String(error) })
      }
    }
    await this.options.records.remove(sessionID)
  }

  async dispose(): Promise<void> {
    for (const sessionID of [...this.entries.keys()]) {
      const entry = this.entries.get(sessionID)!
      // An orderly shutdown is not a user stop: an idle, clean session keeps
      // its clean boundary so the next instance may `session/load` (SPEC §7.6).
      await entry.lock.run(async () => {
        await this.closeLive(entry, undefined)
        await this.persist(entry)
      })
      this.entries.delete(sessionID)
    }
    await stopAll()
    const utility = this.utility
    this.utility = undefined
    if (utility) {
      await utility.client.close().catch(() => {})
      try {
        removeHome(utility.home)
      } catch {
        // Best effort.
      }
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

  // ---------------------------------------------------------------- primary

  private async turn(entry: Entry, request: RunRequest): Promise<void> {
    await this.ensureRecord(entry)
    const collected = collect(request.prompt)
    for (const [id, outcome] of collected.results) entry.table.settle(id, outcome)

    const stopped = entry.takeStopped()
    if (request.signal.aborted) {
      this.fence(entry, "aborted signal")
      await this.closeLive(entry, CANCELLED_MESSAGE)
      this.forgetRecovery(entry)
      return
    }

    const live = entry.live
    if (live && (live.status !== "live" || live.client.ended)) {
      await this.closeLive(entry, undefined)
    }

    if (!stopped) {
      const pending = entry.table.pendingReconciliation()
      if (pending.length > 0) return this.reconcile(entry, request, pending)
    }

    const current = entry.live
    if (current?.turn?.parked) {
      const missing = current.turn.pending.filter((id) => !collected.results.has(id))
      if (missing.length > 0 || collected.aborted) {
        this.log("warn", "turn.cannot-continue", { sessionID: entry.id, missing })
        await this.closeLive(entry, undefined)
      } else {
        // The parked program already has its results through the bridge.
        if (entry.record) entry.record.groups = hashes(request.prompt)
        await this.readStep(entry, current, request)
        return this.persist(entry)
      }
    }

    // A user stop suppresses recovery and rebuilds from OpenCode history.
    const decision: Decision = stopped ? { kind: "fresh", start: 0 } : decide(request.prompt, entry.record)
    const opened = await this.open(
      entry,
      request,
      !stopped && !collected.aborted && decision.kind !== "fresh" && decision.kind !== "changed",
    )
    const effective: Decision = opened.loaded ? decision : { kind: "fresh", start: 0 }
    const blocks = this.blocks(entry, request, effective, undefined)
    await this.startPrompt(opened.live, blocks)
    this.recordPrompt(entry, request, opened.live)
    await this.readStep(entry, opened.live, request)
    await this.persist(entry)
  }

  /** A fresh Vibe session built from OpenCode history, with host outcomes as data. */
  private async reconcile(entry: Entry, request: RunRequest, pending: readonly Invocation[]): Promise<void> {
    await this.closeLive(entry, undefined)
    const opened = await this.open(entry, request, false)
    const blocks = this.blocks(entry, request, { kind: "fresh", start: 0 }, pending)
    await this.startPrompt(opened.live, blocks)
    this.recordPrompt(entry, request, opened.live)
    this.log("info", "generation.reconciled", {
      sessionID: entry.id,
      generation: opened.live.id,
      invocations: pending.map((invocation) => `${invocation.tool}:${invocation.state}`),
    })
    await this.readStep(entry, opened.live, request)
    await this.persist(entry)
  }

  private async open(
    entry: Entry,
    request: RunRequest,
    loadAllowed: boolean,
  ): Promise<{ live: Live; loaded: boolean }> {
    const toolsHash = hash(
      request.tools.map((tool) => ({ name: tool.name, description: tool.description, schema: tool.inputSchema })),
    )
    const existing = entry.live
    if (existing && (existing.client.ended || existing.status !== "live")) {
      await this.closeLive(entry, undefined)
    }
    const current = entry.live
    if (current) {
      if (current.toolsHash !== toolsHash) {
        // Vibe ignores tools/list_changed and keys permissions by name, so a
        // changed tool set restarts at a clean boundary (SPEC §7.1).
        if (entry.table.live()) {
          this.log("warn", "tools.changed.mid-turn", { sessionID: entry.id })
        } else {
          await this.closeLive(entry, undefined)
          return this.open(entry, request, loadAllowed)
        }
      } else {
        await this.applyControls(current, request.model, request.thinking)
        return { live: current, loaded: true }
      }
    }

    const generation = randomUUID()
    const token = randomUUID()
    entry.table.addGeneration(generation, token)
    const tools = publish(request.tools)
    await prepare({ home: entry.home, remotes: tools.map((tool) => tool.remote), log: this.log })
    const bridge = await startBridge({ generation, token, tools: request.tools, table: entry.table, log: this.log })
    const client = await AcpClient.start({
      binary: this.options.binary ?? "",
      ...(this.options.args ? { args: this.options.args } : {}),
      cwd: this.options.cwd,
      env: childEnv(this.options.env, entry.home),
      log: this.log,
      onUpdate: (notification) => this.update(entry, notification),
      permission: (toolCall) => this.permission(entry, toolCall),
    })
    const live: Live = {
      id: generation,
      token,
      bridge,
      client,
      tools,
      toolsHash,
      acpSessionID: "",
      status: "live",
      text: false,
      cancelling: false,
      closed: false,
      usage: { ...ZERO },
      model: request.model,
      thinking: request.thinking,
    }
    let loadedSession = false
    try {
      await client.initialize()
      const server = AcpClient.mcpServer(bridge.url, bridge.headers)
      let loaded: string | undefined
      const record = entry.record
      const cleanBoundary =
        loadAllowed &&
        Boolean(record?.clean) &&
        record?.toolsHash === toolsHash &&
        !entry.table.live() &&
        entry.table.pendingReconciliation().length === 0
      if (record && cleanBoundary) {
        try {
          const response = await client.loadSession({
            sessionId: record.vibeSessionID,
            cwd: this.options.cwd,
            mcpServers: [server],
          })
          loaded = response.sessionId
          loadedSession = true
          this.log("info", "vibe.session.loaded", { sessionID: entry.id, vibeSessionID: loaded })
        } catch (error) {
          this.log("warn", "vibe.session.load.failed", { sessionID: entry.id, error: String(error) })
        }
      }
      if (!loaded) {
        const response = await client.newSession({ cwd: this.options.cwd, mcpServers: [server] })
        loaded = response.sessionId
        this.log("info", "vibe.session.new", { sessionID: entry.id, vibeSessionID: loaded })
      }
      live.acpSessionID = loaded
      live.text = true
      await this.applyControls(live, request.model, request.thinking)
    } catch (error) {
      live.closed = true
      await bridge.close().catch(() => {})
      await client.close().catch(() => {})
      throw error
    }
    entry.live = live
    return { live, loaded: loadedSession }
  }

  private async startPrompt(live: Live, blocks: readonly TextBlock[]): Promise<void> {
    live.text = true
    const settled = live.client
      .prompt(live.acpSessionID, blocks as unknown as Array<Record<string, unknown>>)
      .then(
        (response): Settled => ({ status: "done", response }),
        (error): Settled => ({ status: "error", error }),
      )
    void settled.then((value) => {
      if (value.status === "error") this.log("warn", "vibe.prompt.failed", { error: String(value.error) })
    })
    live.turn = { settled, parked: false, pending: [] }
  }

  private async readStep(entry: Entry, live: Live, request: RunRequest): Promise<void> {
    const emit = (event: TurnEvent) => {
      if (live.status !== "live" && event.type !== "finish") return
      try {
        request.emit(event)
      } catch (error) {
        this.log("warn", "stream.emit.failed", { sessionID: entry.id, error: String(error) })
      }
    }
    entry.emit = emit
    const usageBefore = { ...live.usage }
    entry.usageBaseline = usageBefore

    try {
      if (entry.table.hasReceived(live.id)) return await this.freeze(entry, live, emit)

      const abort = aborted(request.signal)
      const winner = await Promise.race([
        this.waitForWork(entry, live, abort.promise).then((kind) => ({ kind })),
        live.turn!.settled.then((settled) => ({ kind: "prompt" as const, settled })),
        abort.promise.then(() => ({ kind: "aborted" as const })),
      ]).finally(() => abort.dispose())

      if (winner.kind === "cohort") return await this.freeze(entry, live, emit)
      if (winner.kind === "closed") {
        // Vibe lost the turn or the generation was fenced; its cancelled finish
        // is suppressed (SPEC §7.6.3).
        emit({ type: "finish", reason: "stop", raw: "generation_closed" })
        return
      }
      if (winner.kind === "aborted") {
        this.fence(entry, "aborted signal")
        await this.closeLive(entry, CANCELLED_MESSAGE)
        this.forgetRecovery(entry)
        emit({ type: "finish", reason: "stop", raw: "cancelled" })
        return
      }
      if (winner.kind !== "prompt") return

      const settled = winner.settled
      if (settled.status === "error") {
        entry.recordClean = false
        throw settled.error
      }
      const stopReason = settled.response.stopReason ?? "end_turn"
      entry.recordClean = stopReason === "end_turn"
      // Vibe's `usage_update` is the authoritative per-step accounting; the
      // prompt response is a fallback for a turn that reported none (SPEC §10).
      const reported = usageOf(settled.response)
      if (reported && live.usage.total === 0) live.usage = reported
      const usage = delta(usageBefore, live.usage)
      if (usage.inputTokens.total || usage.outputTokens.total) emit({ type: "usage", usage })
      emit({
        type: "finish",
        reason: stopReason === "max_tokens" ? "length" : stopReason === "end_turn" ? "stop" : "other",
        raw: stopReason,
      })
    } finally {
      entry.emit = undefined
      entry.usageBaseline = undefined
    }
  }

  private async freeze(entry: Entry, live: Live, emit: (event: TurnEvent) => void): Promise<void> {
    const cohort = entry.table.freeze(live.id)
    if (cohort.length === 0) {
      emit({ type: "finish", reason: "stop", raw: "empty_cohort" })
      return
    }
    // Durable dispatch intent before a tool-call part leaves for OpenCode.
    await this.persist(entry)
    emit({
      type: "tool-calls",
      calls: cohort.map((invocation) => ({ id: invocation.id, tool: invocation.tool, input: invocation.input })),
    })
    emit({ type: "finish", reason: "tool-calls", raw: "tool_calls" })
    if (live.turn) {
      live.turn.parked = true
      live.turn.pending = cohort.map((invocation) => invocation.id)
    }
    this.log("info", "cohort.frozen", {
      sessionID: entry.id,
      generation: live.id,
      ids: cohort.map((invocation) => invocation.id),
    })
  }

  private async waitForWork(
    entry: Entry,
    live: Live,
    abort: Promise<void>,
  ): Promise<"cohort" | "closed"> {
    for (;;) {
      if (live.status !== "live" || live.client.ended) return "closed"
      if (entry.table.hasReceived(live.id)) return "cohort"
      await Promise.race([entry.table.whenReceived(live.id), entry.table.whenChanged(), abort])
    }
  }

  // -------------------------------------------------------- fencing paths

  /**
   * Close admission and cancel, synchronously: a step waiting on this
   * generation is woken by the status change, so the lock is never held by the
   * stopping side.
   */
  private fence(entry: Entry, reason: string): void {
    entry.stopped = true
    const live = entry.live
    if (!live) return
    if (live.status === "live") {
      live.status = "retired"
      this.log("info", "generation.fenced", { sessionID: entry.id, generation: live.id, reason })
      void live.client.cancel(live.acpSessionID)
      live.cancelling = true
    }
    live.text = false
    entry.table.setStatus(live.id, "retired")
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
    void live.client.cancel(live.acpSessionID)
    live.cancelling = true
    void entry.lock.run(async () => {
      await this.closeLive(entry, undefined)
      // Reconciliation is the next legitimate request's job; never feed late
      // results into the old program.
      this.log("info", "generation.quarantined.ready", { sessionID, generation: invocation.generation })
    })
  }

  /** Cancel, drain, settle parked requests, retire the route, stop the process. */
  private async closeLive(entry: Entry, settleWith: string | undefined): Promise<void> {
    const live = entry.live
    if (!live || live.closed) return
    live.closed = true
    live.text = false
    if (live.status === "live") {
      live.status = "retired"
      entry.table.setStatus(live.id, "retired")
    }
    if (!live.cancelling) {
      live.cancelling = true
      await live.client.cancel(live.acpSessionID).catch(() => {})
    }
    if (live.turn) {
      const drained = await Promise.race([
        live.turn.settled.then(() => true),
        delay(this.options.drainTimeoutMs ?? DEFAULT_DRAIN_MS).then(() => false),
      ])
      if (!drained) this.log("warn", "vibe.drain.timeout", { sessionID: entry.id, generation: live.id })
    }
    entry.table.cancelGeneration(live.id, settleWith ?? CANCELLED_MESSAGE)
    entry.table.setStatus(live.id, "retired")
    await live.bridge.close().catch(() => {})
    await live.client.close().catch(() => {})
    entry.live = undefined
  }

  private forgetRecovery(entry: Entry): void {
    // A user stop suppresses automatic recovery even after a Vibe loss.
    for (const invocation of entry.table.pendingReconciliation()) entry.table.markReported([invocation.id])
    if (entry.record) entry.record.clean = false
  }

  // ------------------------------------------------------------ bookkeeping

  private async ensureRecord(entry: Entry): Promise<void> {
    if (entry.record) return
    entry.record = await this.options.records.get(entry.id)
  }

  private async persist(entry: Entry): Promise<void> {
    const record = entry.record
    if (!record) return
    record.invocations = entry.table.snapshot()
    record.clean = entry.recordClean && entry.table.pendingReconciliation().length === 0 && !entry.table.live()
    const live = entry.live
    if (live) {
      record.generation = live.id
      if (live.acpSessionID) record.vibeSessionID = live.acpSessionID
    }
    record.homeID = homeID(entry.id)
    await this.options.records.set(entry.id, record)
  }

  private blocks(
    entry: Entry,
    request: RunRequest,
    decision: Decision,
    reconciliationSet: readonly Invocation[] | undefined,
  ): TextBlock[] {
    const blocks: TextBlock[] = []
    const system = systemText(request.prompt)
    if (system && entry.record?.systemHash !== hash(system)) blocks.push(systemBlock(system))
    if (reconciliationSet && reconciliationSet.length > 0) {
      blocks.push(
        reconciliation(
          reconciliationSet.map((invocation) => ({
            id: invocation.id,
            tool: invocation.tool,
            ...(invocation.outcome ? { outcome: invocation.outcome } : {}),
          })),
        ),
      )
    }
    if (decision.kind === "fresh" || decision.kind === "changed") blocks.push(...render(request.prompt))
    else blocks.push(...catchUp(request.prompt, decision.start))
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
    // Applied at a turn boundary only; writes land in the session's own home.
    if (live.model !== model) {
      await live.client.setConfigOption(live.acpSessionID, "model", model).catch((error) => {
        this.log("warn", "vibe.model.failed", { error: String(error) })
      })
      live.model = model
    }
    if (thinking && live.thinking !== thinking) {
      await live.client.setConfigOption(live.acpSessionID, "thinking", thinking).catch((error) => {
        this.log("warn", "vibe.thinking.failed", { error: String(error) })
      })
      live.thinking = thinking
    }
  }

  private update(
    entry: Entry,
    notification: { sessionId: string; update: Record<string, unknown> & { sessionUpdate?: string } },
  ): void {
    const live = entry.live
    if (!live || notification.sessionId !== live.acpSessionID) return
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
        const usage = readUsage(update)
        if (!usage) return
        live.usage = usage
        if (entry.usageBaseline) {
          entry.emit?.({ type: "usage", usage: delta(entry.usageBaseline, usage) })
        }
        return
      }
      case "tool_call":
      case "tool_call_update":
        // Bookkeeping only: announcements never decide execution (SPEC §7.3).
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

  private permission(entry: Entry, toolCall: PermissionToolCall): "allow_once" | "reject_once" {
    const toolName = toolCall._meta?.tool_name
    if (typeof toolName !== "string" || !toolName.startsWith(TOOL_ROUTE_PREFIX)) {
      this.log("info", "vibe.permission.rejected", { toolCallId: toolCall.toolCallId, toolName })
      return "reject_once"
    }
    const live = entry.live
    const known = live?.tools.some((tool) => routeOf(tool.remote) === toolName) ?? false
    return known ? "allow_once" : "reject_once"
  }

  // ---------------------------------------------------------------- utility

  private async runUtility(request: RunRequest): Promise<void> {
    const client = await this.utilityClient()
    const emit = (event: TurnEvent) => {
      try {
        request.emit(event)
      } catch {
        // The stream is gone.
      }
    }
    const signal = aborted(request.signal)
    try {
      const session = await client.newSession({ cwd: this.options.cwd, mcpServers: [] })
      await client.setConfigOption(session.sessionId, "model", request.model).catch(() => {})
      if (request.thinking) await client.setConfigOption(session.sessionId, "thinking", request.thinking).catch(() => {})
      let collected = ""
      const previous = this.utilityText
      this.utilityText = (text) => {
        collected += text
      }
      try {
        const response = await client.prompt(
          session.sessionId,
          utilityBlocks(request.prompt) as unknown as Array<Record<string, unknown>>,
        )
        if (request.signal.aborted) {
          emit({ type: "finish", reason: "other", raw: "cancelled" })
          return
        }
        if (collected) emit({ type: "text", text: collected })
        const stopReason = response.stopReason ?? "end_turn"
        emit({
          type: "finish",
          reason: stopReason === "max_tokens" ? "length" : stopReason === "end_turn" ? "stop" : "other",
          raw: stopReason,
        })
      } finally {
        this.utilityText = previous
      }
    } finally {
      signal.dispose()
    }
  }

  private utilityText?: (text: string) => void

  private async utilityClient(): Promise<AcpClient> {
    const home = join(this.options.homesRoot, "utility")
    if (this.utility && !this.utility.client.ended) return this.utility.client
    if (this.utility) {
      await this.utility.client.close().catch(() => {})
      this.utility = undefined
    }
    await prepare({ home, remotes: [], log: this.log })
    const client = await AcpClient.start({
      binary: this.options.binary ?? "",
      ...(this.options.args ? { args: this.options.args } : {}),
      cwd: this.options.cwd,
      env: childEnv(this.options.env, home),
      log: this.log,
      onUpdate: (notification) => {
        const update = notification.update as Record<string, unknown>
        if (update.sessionUpdate !== "agent_message_chunk") return
        const content = update.content as { type?: string; text?: string } | undefined
        if (content?.type === "text" && content.text) this.utilityText?.(content.text)
      },
      permission: () => "reject_once",
    })
    await client.initialize()
    this.utility = { client, home }
    return client
  }
}

function collect(prompt: LanguageModelV3Prompt): { results: Map<string, Outcome>; aborted: boolean } {
  const results = new Map<string, Outcome>()
  let aborted = false
  for (const message of prompt) {
    if (message.role === "system") continue
    for (const part of message.content) {
      if (part.type !== "tool-result") continue
      const flags = (part.providerOptions?.["vibe-agent"] ?? {}) as { toolError?: boolean; toolAborted?: boolean }
      if (flags.toolAborted === true) aborted = true
      if (results.has(part.toolCallId)) continue
      results.set(part.toolCallId, toOutcome(part.output, flags.toolError === true))
    }
  }
  return { results, aborted }
}

function usageOf(response: PromptResponse) {
  const usage = response.usage as
    | { inputTokens?: number; outputTokens?: number; totalTokens?: number; cachedReadTokens?: number }
    | undefined
  if (!usage) return undefined
  return {
    input: usage.inputTokens ?? 0,
    output: usage.outputTokens ?? 0,
    cached: usage.cachedReadTokens ?? 0,
    total: usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
  }
}

function utilityBlocks(prompt: LanguageModelV3Prompt): TextBlock[] {
  const system = systemText(prompt)
  const blocks: TextBlock[] = system ? [systemBlock(system)] : []
  blocks.push(...render(prompt))
  return blocks
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function aborted(signal: AbortSignal): { promise: Promise<void>; dispose(): void } {
  if (signal.aborted) return { promise: Promise.resolve(), dispose() {} }
  let listener: (() => void) | undefined
  const promise = new Promise<void>((resolve) => {
    listener = () => resolve()
    signal.addEventListener("abort", listener, { once: true })
  })
  return {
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
  recordClean = false
  emit?: (event: TurnEvent) => void
  usageBaseline?: { input: number; cached: number; output: number; total: number }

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
