// One admitted turn: one fresh child, one fresh Vibe session (SPEC §3.1, §9).
//
// A turn is the unit of ownership. It starts a contained `vibe-acp`, opens one
// ACP session in the bound location, establishes the managed-policy answer, sets
// model, thinking and mode, records the crash-safe admission marker, and prompts.
// Everything a turn starts is fenced and killed by the same object: abort, stream
// close, `session.deleted` and dispose all funnel into `fence()`, which stops
// admission, interrupts every pending assertion of this turn, sends
// `session/cancel`, and then always kills the job.
//
// Utility turns (title, compaction, generate) run in their own child, in a
// generated home that refuses every route, in an empty scratch directory, with a
// permission callback that answers nothing, so they cannot execute anything
// (SPEC §9.3).

import { createHash, randomUUID } from "node:crypto"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { Effect, Fiber } from "effect"
import { APPROVAL_MODE, STORAGE_ADMISSION, isPrimary, type SessionKind } from "../config.ts"
import { sanitize } from "../redact.ts"
import { childEnv, credentialMode, homePath, prepare } from "../runtime/home.ts"
import { stopAll, type SpawnSeam } from "../runtime/process.ts"
import {
  AcpClient,
  type ConfigOption,
  type PermissionAnswer,
  type PermissionRequest,
  type PromptResponse,
} from "./client.ts"
import { answer, decide, map, type Assert, type AssertRequest } from "./permission.ts"
import { content, transcript, utility, type Rendered } from "../model/prompt.ts"
import {
  EMPTY_USAGE,
  finishReason,
  usageFromResponse,
  usageFromUpdate,
  type TurnEvent,
} from "../model/convert.ts"

/** A request the plugin admits and runs; the binding is already validated. */
export interface RunInput {
  readonly sessionID: string
  readonly kind: SessionKind
  readonly agent: string
  /** The bound, canonical session location a child runs in. */
  readonly location: string
  readonly model: string
  readonly thinking?: string
  readonly prompt: LanguageModelV3Prompt
  readonly signal: AbortSignal
  readonly emit: (event: TurnEvent) => void
}

/** Public plugin storage, as the host exposes it. */
export interface AdmissionStore {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
}

export interface Launcher {
  readonly binary: string | undefined
  readonly args?: readonly string[]
  readonly env: NodeJS.ProcessEnv
  /** The plugin's data root; the generated homes live strictly inside it. */
  readonly root: string
  /** Test seam for the containment refusal path. */
  readonly seam?: SpawnSeam
}

export interface TurnOptions {
  readonly launcher: Launcher
  readonly admission: AdmissionStore
  /** The public Effect assertion, `ctx.permission.assert`. */
  readonly assert: Assert
  /** Decision trace: used by tests and by the packaged gates, never for secrets. */
  readonly note?: (event: string, data?: Record<string, unknown>) => void
}

/** What an admitted prompt looks like, for the crash-safe marker (§9.7). */
interface Marker {
  readonly turnID: string
  readonly length: number
  readonly hash: string
  readonly request: string
}

interface Call {
  readonly id: string
  readonly tool: string | undefined
  readonly rawInput: unknown
}

interface Live {
  readonly sessionID: string
  readonly turnID: string
  readonly emit: (event: TurnEvent) => void
  readonly fenced: { value: boolean }
  readonly finished: { value: boolean }
  readonly calls: Map<string, Call>
  readonly announced: Set<string>
  readonly settled: Set<string>
  readonly open: Map<string, Call>
  readonly fibers: Set<Fiber.Fiber<void, unknown>>
  client?: AcpClient
  acp: string
  usage?: ReturnType<typeof usageFromResponse>
  done: Promise<void>
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

function markerOf(turnID: string, rendered: Rendered): Marker {
  return {
    turnID,
    length: rendered.base.length,
    hash: hash(rendered.base),
    request: rendered.request,
  }
}

function isMarker(value: unknown): value is Marker {
  if (!value || typeof value !== "object") return false
  const marker = value as Record<string, unknown>
  return (
    typeof marker.turnID === "string" &&
    typeof marker.length === "number" &&
    typeof marker.hash === "string" &&
    typeof marker.request === "string"
  )
}

/**
 * The admission rule of §9.7 as data: a marker admits the next request only when
 * that request's transcript extends the marked one (same prefix) and ends with a
 * different user message. A rewritten history is `stale` — refused once, and the
 * marker is dropped so the user is never locked out after a compaction the worker
 * cannot see. An identical prompt is `refuse`, and its marker stays.
 */
export type Admission = "admit" | "refuse" | "stale"

export function admission(marked: unknown, rendered: Rendered): Admission {
  if (!isMarker(marked)) return "stale"
  const extendsMarked =
    rendered.base.length > marked.length && hash(rendered.base.slice(0, marked.length)) === marked.hash
  const newRequest = rendered.request !== marked.request
  if (extendsMarked && newRequest) return "admit"
  return newRequest ? "stale" : "refuse"
}

/** Why a turn was refused before it could act; every one is a fail-closed path. */
export class TurnRefused extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TurnRefused"
  }
}

export class Turns {
  private readonly live = new Map<string, Live>()
  private readonly queues = new Map<string, Promise<void>>()
  private readonly pending = new Set<Promise<void>>()
  private readonly locations = new Map<string, string>()
  private readonly agents = new Map<string, string>()
  private disposed = false
  private utilityCwd?: string

  constructor(private readonly options: TurnOptions) {}

  private note(event: string, data?: Record<string, unknown>): void {
    this.options.note?.(event, data)
  }

  /** Runs one request; a utility kind takes the effects-disabled path. */
  async run(input: RunInput): Promise<void> {
    if (!isPrimary(input.kind)) return this.utilityTurn(input)
    return this.serialised(input.sessionID, () => this.primary(input))
  }

  /** `session.deleted` and every other external stop. Idempotent. */
  async stop(sessionID: string, reason: string): Promise<void> {
    const live = this.live.get(sessionID)
    this.unbind(sessionID)
    if (!live) return
    await this.fence(live, reason)
    await live.done.catch(() => {})
  }

  /** Fences every live turn and joins their teardown. */
  async dispose(): Promise<void> {
    this.disposed = true
    const turns = [...this.live.values()]
    await Promise.all(turns.map((live) => this.fence(live, "dispose")))
    await Promise.allSettled([...this.pending, ...turns.map((live) => live.done)])
    for (const result of (await stopAll().catch(() => new Map())).values()) {
      if (!result.confirmed) this.note("teardown.unconfirmed", { note: result.note })
    }
    if (this.utilityCwd) {
      try {
        rmSync(this.utilityCwd, { recursive: true, force: true })
      } catch {
        // Best effort: a leftover temp directory holds nothing of the user's.
      }
      this.utilityCwd = undefined
    }
  }

  /** Records the ingress binding the plugin validated for a session. */
  bind(sessionID: string, binding: { readonly location: string; readonly agent: string }): void {
    this.locations.set(sessionID, binding.location)
    this.agents.set(sessionID, binding.agent)
  }

  /** Forgets a binding when the session is deleted. */
  unbind(sessionID: string): void {
    this.locations.delete(sessionID)
    this.agents.delete(sessionID)
  }

  /** A per-session queue, so a stop never interleaves a starting turn. */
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

  // ---------------------------------------------------------------- admission

  /**
   * The crash-safe admission rule (§9.7): a marker means the previous turn may
   * have acted without a clean end, so the next request is admitted only when it
   * extends the marked transcript with a new user message. An identical retry is
   * refused and the marker stays; a history the host rewrote cannot be continued
   * either, and its stale marker is dropped so a user is never locked out after a
   * compaction the worker cannot see.
   */
  private async admit(sessionID: string, rendered: Rendered): Promise<void> {
    const key = STORAGE_ADMISSION + sessionID
    const stored = await this.options.admission.get(key)
    if (stored === undefined || stored === null) return
    const verdict = admission(stored, rendered)
    if (verdict === "admit") return
    // A refused request keeps its marker, so a host retry of the very same prompt
    // is refused again; a history the host rewrote cannot be continued, and its
    // stale marker is dropped after this single refusal.
    if (verdict === "stale") await this.options.admission.remove(key)
    throw new TurnRefused(
      "vibe-agent: the previous turn was interrupted after an effect may have run, so this request cannot " +
        "be continued implicitly. Send a new message to continue.",
    )
  }

  // ------------------------------------------------------------------ primary

  private async primary(input: RunInput): Promise<void> {
    if (this.disposed) throw new TurnRefused("vibe-agent: the plugin is shutting down")
    const rendered = transcript(input.prompt)
    await this.admit(input.sessionID, rendered)
    if (input.signal.aborted) {
      input.emit({ type: "finish", reason: "other", raw: "aborted before start" })
      return
    }

    const live = liveFor(input)
    this.live.set(input.sessionID, live)
    const started = this.start(live, input, rendered)
    live.done = started.catch(() => {})
    try {
      await started
    } finally {
      if (this.live.get(input.sessionID) === live) this.live.delete(input.sessionID)
    }
  }

  private async start(live: Live, input: RunInput, rendered: Rendered): Promise<void> {
    const onAbort = () => {
      void this.fence(live, "aborted")
    }
    input.signal.addEventListener("abort", onAbort, { once: true })
    let client: AcpClient | undefined
    try {
      client = await this.open(live, input, { utility: false, cwd: input.location })
      const session = await client.newSession(input.location)
      live.acp = session.sessionId
      await this.policy(client, live.acp, live.fenced)
      await this.controls(client, session.sessionId, session.configOptions ?? [], input, live.fenced)
      if (live.fenced.value) return this.stopped(live, "cancelled")
      // The marker goes down before the first byte that can cause an effect.
      await this.options.admission.set(STORAGE_ADMISSION + input.sessionID, markerOf(live.turnID, rendered))
      if (live.fenced.value) return this.stopped(live, "cancelled")
      const response = await client.prompt(live.acp, content(rendered) as unknown as Array<Record<string, unknown>>)
      this.finish(live, response)
      if (!live.fenced.value) await this.options.admission.remove(STORAGE_ADMISSION + input.sessionID)
    } catch (error) {
      if (live.fenced.value) {
        this.stopped(live, "cancelled")
        return
      }
      throw error
    } finally {
      input.signal.removeEventListener("abort", onAbort)
      await this.teardown(live, client)
    }
  }

  /** The utility profile: own home, empty cwd, a callback that answers nothing. */
  private async utilityTurn(input: RunInput): Promise<void> {
    if (this.disposed) throw new TurnRefused("vibe-agent: the plugin is shutting down")
    const live = liveFor(input)
    const rendered = transcript(input.prompt)
    const started = (async () => {
      const onAbort = () => {
        void this.fence(live, "aborted")
      }
      input.signal.addEventListener("abort", onAbort, { once: true })
      let client: AcpClient | undefined
      try {
        client = await this.open(live, input, { utility: true, cwd: this.utilityDirectory() })
        const session = await client.newSession(this.utilityDirectory())
        live.acp = session.sessionId
        await this.policy(client, live.acp, live.fenced)
        await this.controls(client, session.sessionId, session.configOptions ?? [], input, live.fenced)
        if (live.fenced.value) return this.stopped(live, "cancelled")
        const response = await client.prompt(live.acp, utility(rendered) as unknown as Array<Record<string, unknown>>)
        this.finish(live, response)
      } finally {
        input.signal.removeEventListener("abort", onAbort)
        await this.teardown(live, client)
      }
    })()
    live.done = started.catch(() => {})
    this.pending.add(live.done)
    void live.done.finally(() => this.pending.delete(live.done)).catch(() => {})
    return started
  }

  private utilityDirectory(): string {
    if (!this.utilityCwd) this.utilityCwd = mkdtempSync(join(tmpdir(), "vibe-agent-utility-"))
    return this.utilityCwd
  }

  /**
   * The launcher controls shared by turns, utility turns and discovery (§9.8):
   * the generated home, the credential-origin scrub, the pinned credential mode,
   * the environment policy and a contained child.
   */
  private async open(
    live: Live,
    input: RunInput,
    options: { readonly utility: boolean; readonly cwd: string },
  ): Promise<AcpClient> {
    const launcher = this.options.launcher
    if (!launcher.binary) {
      throw new TurnRefused(
        "vibe-agent: no `vibe-acp` was found. Set the plugin option `binary` to its absolute path, or " +
          "install the official Vibe runtime so it is on PATH.",
      )
    }
    const home = homePath(launcher.root, options.utility ? "discovery" : "turn")
    await prepare({ root: launcher.root, home, utility: options.utility })
    const env = childEnv({ base: launcher.env, home, utility: options.utility })
    const credential = credentialMode(env)
    if ("refused" in credential) throw new TurnRefused(credential.refused)
    const client = AcpClient.start({
      binary: launcher.binary,
      ...(launcher.args ? { args: launcher.args } : {}),
      cwd: options.cwd,
      env,
      ...(launcher.seam ? { seam: launcher.seam } : {}),
      onUpdate: (notification) => this.update(live, notification.sessionId, notification.update),
      onPermission: (request) => this.permission(live, request),
    })
    live.client = client
    await client.initialize()
    if (live.fenced.value) throw new TurnRefused("vibe-agent: the turn was fenced")
    return client
  }

  /**
   * The managed-policy gate (§9.9): both official extensions must answer, and
   * neither may report an organisation, a workspace or a status Vibe documents as
   * managed. A failure of either call is a refusal, not a default.
   */
  private async policy(client: AcpClient, acp: string, fenced: { readonly value: boolean }): Promise<void> {
    let identity: Record<string, unknown>
    let account: Record<string, unknown>
    try {
      identity = await client.readIdentity(acp)
      account = await client.readAccount(acp)
    } catch (error) {
      if (fenced.value) throw new TurnRefused("vibe-agent: the turn was fenced")
      throw new TurnRefused(
        `vibe-agent: the managed-policy check failed, so the turn is refused (${sanitize(error, 400)})`,
      )
    }
    for (const field of ["organization", "workspace"] as const) {
      if (identity[field] !== undefined && identity[field] !== null) {
        throw new TurnRefused(
          `vibe-agent: this Vibe account reports a ${field}, so a managed deployment is in effect. ` +
            "The worker supports local, non-managed deployments only; an organisation policy applied " +
            "silently by Vibe is outside that scope.",
        )
      }
    }
    if (typeof identity.id !== "string" || identity.id.length === 0) {
      throw new TurnRefused("vibe-agent: Vibe's identity/read answer carries no identity, so the turn is refused")
    }
    if (account.status !== "ready") {
      throw new TurnRefused(
        `vibe-agent: Vibe reports the account status ` +
          `${typeof account.status === "string" ? account.status : "unknown"}, so the turn is refused ` +
          "before any inference.",
      )
    }
  }

  /** model, thinking, then the approval mode; a rejection is fatal. */
  private async controls(
    client: AcpClient,
    sessionId: string,
    options: ReadonlyArray<ConfigOption>,
    input: RunInput,
    fenced: { readonly value: boolean },
  ): Promise<void> {
    const current = option(options, "model")?.currentValue
    if (current !== input.model) await this.select(client, sessionId, "model", input.model, fenced)
    if (input.thinking) {
      const level = option(options, "thinking")?.currentValue
      if (level !== input.thinking) await this.select(client, sessionId, "thinking", input.thinking, fenced)
    }
    // Always explicit: the session must ask, whatever the profile defaulted to.
    await this.select(client, sessionId, "mode", APPROVAL_MODE, fenced)
  }

  private async select(
    client: AcpClient,
    sessionId: string,
    configId: string,
    value: string,
    fenced: { readonly value: boolean },
  ): Promise<void> {
    try {
      await client.setConfigOption(sessionId, configId, value)
    } catch (error) {
      if (fenced.value) throw new TurnRefused("vibe-agent: the turn was fenced")
      throw new TurnRefused(
        `vibe-agent: Vibe rejected the ${configId} option "${value}", so the turn is refused ` +
          `(${sanitize(error, 300)})`,
      )
    }
  }

  // ------------------------------------------------------------------- stream

  private update(live: Live, sessionId: string, update: Record<string, unknown> & { sessionUpdate?: string }): void {
    if (live.fenced.value) return
    if (live.acp !== "" && sessionId !== live.acp) return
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
      case "usage_update": {
        const usage = usageFromUpdate(update)
        if (usage) live.usage = usage
        return
      }
      case "tool_call": {
        this.announce(live, update)
        this.settle(live, update)
        return
      }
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
    live.emit({
      type: "tool-result",
      id,
      tool: call.tool ?? "unknown",
      text: resultText(update, failure),
      isError: failure,
    })
  }

  /** The finish of one turn: settle open calls as errors, then report usage. */
  private finish(live: Live, response: PromptResponse): void {
    if (live.fenced.value) return this.stopped(live, "cancelled")
    if (live.finished.value) return
    live.finished.value = true
    for (const call of [...live.open.values()]) {
      live.settled.add(call.id)
      live.open.delete(call.id)
      live.emit({
        type: "tool-result",
        id: call.id,
        tool: call.tool ?? "unknown",
        text: "The call ended without a result before the turn finished.",
        isError: true,
      })
    }
    live.emit({ type: "usage", usage: usageFromResponse(response.usage) ?? live.usage ?? EMPTY_USAGE })
    live.emit({ type: "finish", reason: finishReason(response.stopReason), raw: response.stopReason })
  }

  private stopped(live: Live, reason: string): void {
    if (live.finished.value) return
    live.finished.value = true
    live.emit({ type: "finish", reason: "other", raw: reason })
  }

  // -------------------------------------------------------------- permissions

  /**
   * One ask, mapped to OpenCode's own resource forms and asserted through the
   * public Effect entry. Anything unmapped, ambiguous or mismatched is answered
   * cancelled; a granted request is `allow_once`; a denied one is `reject_once`;
   * a plain rejection also stops the turn.
   */
  private async permission(live: Live, request: PermissionRequest): Promise<PermissionAnswer> {
    if (live.fenced.value) return "cancelled"
    const location = this.locations.get(live.sessionID)
    const agent = this.agents.get(live.sessionID)
    if (location === undefined || agent === undefined) {
      this.note("permission.refused", { sessionID: live.sessionID, reason: "no bound session binding" })
      return "cancelled"
    }
    const mapping = map({ request, acpSessionId: live.acp, calls: live.calls, location })
    const id = request.toolCall.toolCallId
    if (id !== undefined) {
      // A request consumes its announcement: a second ask for the same call can
      // never be mapped again.
      live.calls.delete(id)
    }
    if (mapping.kind === "refuse") {
      this.note("permission.refused", { sessionID: live.sessionID, reason: mapping.reason })
      return "cancelled"
    }
    const asserts: AssertRequest[] = mapping.checks.map((check) => ({
      sessionID: live.sessionID,
      agent,
      action: check.action,
      resources: [...check.resources],
      metadata: { provider: "vibe-agent", tool: mapping.tool, target: mapping.target },
    }))
    const outcome = await decide(this.options.assert, asserts, (fiber) => live.fibers.add(fiber))
    if (outcome === "interrupted" || live.fenced.value) return "cancelled"
    if (outcome === "rejected") {
      // A plain rejection ends the step: fence the turn before answering, so the
      // rejection reaches a Vibe that is already being cancelled.
      void this.fence(live, `rejected ${mapping.tool}`)
    }
    this.note("permission.answered", { sessionID: live.sessionID, tool: mapping.tool, outcome })
    return answer(request.options, outcome)
  }

  // ------------------------------------------------------------------- fencing

  /**
   * Stops admission, interrupts every pending assertion, sends `session/cancel`
   * and kills the child's tree. Idempotent, and the only stop a turn has.
   */
  private async fence(live: Live, reason: string): Promise<void> {
    if (live.fenced.value) return
    live.fenced.value = true
    this.note("turn.fenced", { sessionID: live.sessionID, reason })
    const fibers = [...live.fibers]
    live.fibers.clear()
    // The interrupt runs the assertion's own finalizer, which removes the pending
    // approval from the host's UI (SPEC §9.5).
    for (const fiber of fibers) {
      void Effect.runPromise(Fiber.interrupt(fiber)).catch(() => {})
    }
    const client = live.client
    if (!client) return
    if (live.acp !== "") void client.cancel(live.acp)
    await client.close().catch(() => ({ confirmed: false }))
  }

  private async teardown(live: Live, client: AcpClient | undefined): Promise<void> {
    const target = live.client ?? client
    if (target) await target.close().catch(() => ({ confirmed: false }))
  }
}

/** The live record for one request; the emit sink is the caller's stream. */
function liveFor(input: RunInput): Live {
  return {
    sessionID: input.sessionID,
    turnID: randomUUID(),
    emit: input.emit,
    fenced: { value: false },
    finished: { value: false },
    calls: new Map(),
    announced: new Set(),
    settled: new Set(),
    open: new Map(),
    fibers: new Set(),
    acp: "",
    done: Promise.resolve(),
  }
}

function option(options: ReadonlyArray<ConfigOption>, id: string): ConfigOption | undefined {
  return options.find((candidate) => candidate.id === id)
}

function contentOf(update: Record<string, unknown>): string | undefined {
  const content = update.content as { type?: string; text?: string } | undefined
  return content?.type === "text" && content.text ? content.text : undefined
}

/** ACP carries the name as `name`; Vibe 3.1.4 also sends `_meta.tool_name`. */
function toolName(update: Record<string, unknown>): string | undefined {
  if (typeof update.name === "string" && update.name.length > 0) return update.name
  const meta = update._meta as { tool_name?: unknown } | undefined
  if (typeof meta?.tool_name === "string" && meta.tool_name.length > 0) return meta.tool_name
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

/** Whether a path is an existing directory, used by the plugin's binding check. */
export function isDirectory(path: string): boolean {
  try {
    return isAbsolute(path) && statSync(path).isDirectory()
  } catch {
    return false
  }
}
