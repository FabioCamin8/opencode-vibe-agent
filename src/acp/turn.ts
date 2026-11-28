// One admitted turn: one fresh child, one fresh Vibe session (SPEC §3.1, §9).
//
// A turn is the unit of ownership. It starts a contained `vibe-acp`, opens one
// ACP session in the location its binding pinned, selects model, thinking and
// approval mode, establishes the managed-policy answer and the allowance, records
// the crash-safe admission marker, and prompts. Everything a turn starts is fenced
// and killed by the same object: abort, stream close, `session.deleted`, dispose
// and every other terminal path funnel into `joinFibers()` — which interrupts and
// joins the turn's outstanding assertion fibers, so their finalizers run — and
// then into `fence()`/`teardown()`, which cancel and always kill the job.
//
// Authorization is OpenCode's own (SPEC §9.5): `ctx.permission.assert` evaluates
// the host's effective policy and may publish OpenCode's own approval prompt. The
// plugin neither evaluates rules nor suppresses a prompt; the packaged-host proof
// that the prompt and its finalizer survive interruption is the W6 gate, not yet
// run.
//
// Utility turns (title, compaction, generate) run in their own child, in a
// generated home that refuses every route, in an empty scratch directory, with a
// permission callback that rejects every request without asserting anything, so
// they cannot execute anything (SPEC §9.3). They have live records too, so a fence
// reaches them.

import { createHash, randomUUID } from "node:crypto"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { Effect, Fiber } from "effect"
import { APPROVAL_MODE, STORAGE_ADMISSION, isPrimary, type SessionKind } from "../config.ts"
import { sanitize } from "../redact.ts"
import { withCleanup } from "../runtime/cleanup.ts"
import { childEnv, credentialMode, homePath, prepare } from "../runtime/home.ts"
import { stopAll, type SpawnSeam, type Teardown } from "../runtime/process.ts"
import {
  AcpClient,
  type ConfigOption,
  type PermissionAnswer,
  type PermissionRequest,
  type PromptResponse,
} from "./client.ts"
import { answer, decide, map, type Assert, type AssertRequest } from "./permission.ts"
import { content, transcript, utility, USER_ROLE, type Rendered } from "../model/prompt.ts"
import {
  EMPTY_USAGE,
  finishReason,
  usageFromResponse,
  usageFromUpdate,
  type TurnEvent,
} from "../model/convert.ts"

/**
 * What one model request is bound to (SPEC §9.6): the session, the provider, the
 * request kind, the agent and the canonical local location. It is built once per
 * request at ingress, validated there, and carried unchanged into the turn and
 * every permission request that turn makes — a later request for the same session
 * replaces the map entry, never an active turn's binding.
 */
export interface TurnBinding {
  readonly sessionID: string
  readonly provider: string
  readonly kind: SessionKind
  readonly agent: string
  /** The canonical, absolute, existing session directory. */
  readonly location: string
  /**
   * The host's canonical project root (worktree) for that location, when it reports
   * one. Native OpenCode treats a path inside the cwd *or* inside that root as
   * internal, so the classification needs both; absent, the location is the boundary.
   */
  readonly root?: string
}

/** One request the plugin admits and runs; the binding is already validated. */
export interface RunInput {
  readonly binding: TurnBinding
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

/**
 * The durable in-flight marker (§9.7): the number of blocks of the admitted
 * transcript and the hash of exactly those blocks. No user text is stored — the
 * hash is over the structured prefix, so the marker can compare an appended turn
 * without ever keeping what the user wrote.
 */
interface Marker {
  readonly turnID: string
  readonly count: number
  readonly hash: string
}

interface Call {
  readonly id: string
  readonly tool: string | undefined
  readonly rawInput: unknown
}

interface Live {
  readonly binding: TurnBinding
  readonly turnID: string
  readonly emit: (event: TurnEvent) => void
  readonly fenced: { value: boolean }
  readonly finished: { value: boolean }
  /** Permission admission: open only once the marker and the policy checks are in place. */
  readonly admitting: { value: boolean }
  /** Set when the turn starts closing: every later ask is cancelled, never asserted. */
  readonly closing: { value: boolean }
  readonly calls: Map<string, Call>
  readonly announced: Set<string>
  readonly settled: Set<string>
  readonly open: Map<string, Call>
  readonly fibers: Set<Fiber.Fiber<void, unknown>>
  /** The turn's one join: every terminal path awaits this exact promise. */
  join?: Promise<void>
  /** The turn's one stop: a second fence awaits it instead of returning early. */
  stop?: Promise<void>
  client?: AcpClient
  acp: string
  usage?: ReturnType<typeof usageFromResponse>
  done: Promise<void>
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

/** The hash of a structured block prefix: the admitted history, as data. */
function hashBlocks(blocks: ReadonlyArray<string>): string {
  return hash(JSON.stringify(blocks))
}

function markerOf(turnID: string, rendered: Rendered): Marker {
  return { turnID, count: rendered.blocks.length, hash: hashBlocks(rendered.blocks) }
}

function isMarker(value: unknown): value is Marker {
  if (!value || typeof value !== "object") return false
  const marker = value as Record<string, unknown>
  return (
    typeof marker.turnID === "string" &&
    typeof marker.count === "number" &&
    Number.isInteger(marker.count) &&
    marker.count >= 0 &&
    typeof marker.hash === "string"
  )
}

/**
 * The admission rule of §9.7 as data: a marker admits the next request only when
 * that request's blocks begin with exactly the marked ones and then append a new
 * user turn. Nothing else is admitted — a retry of the same request, an appended
 * assistant message with no new user turn, and a history the host rewrote all
 * look the same from here, and "may have acted" is never assumed away. The
 * comparison is over the structured blocks and their hash, so appending a user
 * message whose text matches the previous one is still an appended turn.
 */
export type Admission = "admit" | "refuse"

export function admission(marked: unknown, rendered: Rendered): Admission {
  if (!isMarker(marked)) return "refuse"
  if (rendered.blocks.length <= marked.count) return "refuse"
  if (hashBlocks(rendered.blocks.slice(0, marked.count)) !== marked.hash) return "refuse"
  const appended = rendered.blocks.slice(marked.count)
  return appended.some((block) => block.startsWith(`<${USER_ROLE}>`)) ? "admit" : "refuse"
}

/** Why a turn was refused before it could act; every one is a fail-closed path. */
export class TurnRefused extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TurnRefused"
  }
}

/**
 * The plan kinds Vibe reports for a credential. Only the chat plan is a
 * subscription allowance: `_account.py` reads billing only for
 * `AccountPlanKind.CHAT` ("Only a Vibe key's chat plan is the one billing
 * describes"), and maps the other two to *key* scopes — `API` → "workspace",
 * `MISTRAL_CODE` → "codestral" (`_KEY_SCOPES`). Mistral Code is therefore an API
 * key for another product line, not a Vibe subscription, and is refused with the
 * API plan.
 */
const SUBSCRIPTION_PLAN = "chat"

/**
 * The key scope a subscription login carries: `_KEY_SCOPES` maps
 * `AccountPlanKind.CHAT` to "vibe", and Vibe's own sign-in persists exactly that
 * key (see `allowance`).
 */
const VIBE_KEY_SCOPE = "vibe"

/**
 * The only ACP stop reason that ends a turn on its own terms. `max_tokens` is a
 * truncated answer, `refusal` is a refusal, `cancelled` was cancelled and
 * `max_turn_requests` hit a limit: each can leave work unaccounted, so none of
 * them may clear the admission marker.
 */
const CLEAN_STOPS: ReadonlySet<string> = new Set(["end_turn"])

export class Turns {
  private readonly live = new Map<string, Live>()
  /** Utility turns, per session, so a fence and dispose can reach them too. */
  private readonly utilityLive = new Map<string, Set<Live>>()
  private readonly queues = new Map<string, Promise<void>>()
  private readonly pending = new Set<Promise<void>>()
  /** Sessions that were deleted: nothing may spawn for them again. */
  private readonly closed = new Set<string>()
  private disposed = false
  private utilityCwd?: string

  constructor(private readonly options: TurnOptions) {}

  private note(event: string, data?: Record<string, unknown>): void {
    this.options.note?.(event, data)
  }

  /** Runs one request; a utility kind takes the effects-disabled path. */
  async run(input: RunInput): Promise<void> {
    if (!isPrimary(input.binding.kind)) return this.utilityTurn(input)
    return this.serialised(input.binding.sessionID, () => this.primary(input))
  }

  /** `session.deleted` and every other external stop. Idempotent. */
  async stop(sessionID: string, reason: string): Promise<void> {
    // Queued and starting turns must not spawn either: the session is gone.
    this.closed.add(sessionID)
    const turns = [...(this.utilityLive.get(sessionID) ?? [])]
    const live = this.live.get(sessionID)
    if (live) turns.push(live)
    await Promise.all(turns.map((candidate) => this.fence(candidate, reason)))
    await Promise.all(turns.map((candidate) => candidate.done.catch(() => {})))
  }

  /** Fences every live turn and joins their teardown. */
  async dispose(): Promise<void> {
    this.disposed = true
    const turns = [...this.live.values(), ...[...this.utilityLive.values()].flatMap((set) => [...set])]
    await Promise.all(turns.map((live) => this.fence(live, "dispose")))
    await Promise.allSettled([...this.pending, ...turns.map((live) => live.done)])
    const results = await stopAll().catch(() => undefined)
    for (const result of results?.values() ?? []) {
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

  /** Whether this plugin instance may still start a child for a session. */
  private launchable(sessionID: string): void {
    if (this.disposed) throw new TurnRefused("vibe-agent: the plugin is shutting down")
    if (this.closed.has(sessionID)) throw new TurnRefused("vibe-agent: the session was deleted, so this request is refused")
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
   * extends the marked transcript with a new user turn. The marker is never
   * dropped on a refusal — dropping it is what would let a replay of the same
   * request run again — and only a confirmed clean completion clears it.
   */
  private async admit(sessionID: string, rendered: Rendered): Promise<void> {
    const key = STORAGE_ADMISSION + sessionID
    const stored = await this.options.admission.get(key)
    if (stored === undefined || stored === null) return
    if (admission(stored, rendered) === "admit") return
    throw new TurnRefused(
      "vibe-agent: the previous turn was interrupted after an effect may have run, so this request cannot " +
        "be continued implicitly. Send a new message to continue; if the conversation was compacted, start a " +
        "new session.",
    )
  }

  // ------------------------------------------------------------------ primary

  private async primary(input: RunInput): Promise<void> {
    const sessionID = input.binding.sessionID
    this.launchable(sessionID)
    const rendered = transcript(input.prompt)
    await this.admit(sessionID, rendered)
    if (input.signal.aborted) {
      input.emit({ type: "finish", reason: "other", raw: "aborted before start" })
      return
    }

    const live = liveFor(input)
    this.live.set(sessionID, live)
    const started = this.start(live, input, rendered)
    live.done = started.catch(() => {})
    try {
      await started
    } finally {
      if (this.live.get(sessionID) === live) this.live.delete(sessionID)
    }
  }

  private async start(live: Live, input: RunInput, rendered: Rendered): Promise<void> {
    const sessionID = live.binding.sessionID
    const onAbort = () => {
      void this.fence(live, "aborted")
    }
    input.signal.addEventListener("abort", onAbort, { once: true })
    let client: AcpClient | undefined
    let failure: unknown
    let response: PromptResponse | undefined
    let clean = false
    try {
      client = await this.open(live, { utility: false, cwd: live.binding.location })
      const session = await client.newSession(live.binding.location)
      live.acp = session.sessionId
      // The final model, thinking level and approval mode are selected *first*:
      // Vibe's account answer describes the session's active model, so a read
      // before the selection describes the previous model (§9.9).
      await this.controls(client, session.sessionId, session.configOptions ?? [], input, live.fenced)
      await this.identity(client, live.acp, live.fenced)
      const account = await this.account(client, live.acp, live.fenced)
      this.allowance(account)
      if (live.fenced.value) return
      // The marker goes down before the first byte that can cause an effect.
      await this.options.admission.set(STORAGE_ADMISSION + sessionID, markerOf(live.turnID, rendered))
      if (live.fenced.value) return
      // Admission opens only now: the policy checks passed and the durable marker is
      // in place, so an approval the host grants belongs to a turn that owns it.
      live.admitting.value = true
      response = await client.prompt(live.acp, content(rendered) as unknown as Array<Record<string, unknown>>)
      clean = this.cleanResponse(live, response)
    } catch (error) {
      failure = error
    } finally {
      input.signal.removeEventListener("abort", onAbort)
      // Every terminal path joins the outstanding assertions before the tree goes.
      await this.joinFibers(live)
      if (live.fenced.value) clean = false
      const teardown = await this.teardown(live, client)
      // Kill-on-close is the last-resort guarantee, so an unconfirmed teardown is
      // reported and the turn fails rather than pretending the tree is gone. It
      // also keeps the marker: the effects of this turn are still unaccounted.
      if (teardown && !teardown.confirmed) {
        this.note("teardown.unconfirmed", { sessionID, note: teardown.note })
        clean = false
        // A failure of the turn is kept as it is and carries the cleanup as its
        // cause: the host acts on the turn's own error, and nothing is dropped.
        failure = withCleanup(
          failure,
          new TurnRefused(
            `vibe-agent: the Vibe process tree could not be confirmed gone (${teardown.note ?? "unknown reason"}), ` +
              "so the turn did not complete cleanly. The Job Object's kill-on-close remains in effect.",
          ),
        )
      }
      if (failure !== undefined) {
        // The error is this turn's terminal event; a fence also reports why the
        // stream was cut, so the host sees a well-formed finish.
        if (live.fenced.value) this.stopped(live, "cancelled")
      } else if (live.fenced.value) {
        this.stopped(live, "cancelled")
      } else if (response !== undefined) {
        // The terminal success is emitted only now, with the tree confirmed gone.
        this.finish(live, response)
        // Cleared only after a confirmed clean completion, never earlier.
        if (clean) await this.options.admission.remove(STORAGE_ADMISSION + sessionID).catch(() => {})
      }
    }
    // A fenced turn was cancelled by the host: the stream already reported that,
    // and the cancellation is not a failure of the turn.
    if (live.fenced.value) return
    if (failure !== undefined) throw failure
  }

  /**
   * Whether a resolved prompt is a clean completion (§9.7): Vibe reported
   * `end_turn`, every announced call settled, and the turn was not fenced. A
   * cancellation, a refusal, a truncated answer and an unfinished call all keep
   * the marker, because each can leave an effect unaccounted.
   */
  private cleanResponse(live: Live, response: PromptResponse): boolean {
    if (live.fenced.value) return false
    if (live.open.size > 0) return false
    return CLEAN_STOPS.has(String(response.stopReason))
  }

  /** The utility profile: own home, empty cwd, a callback that rejects every ask. */
  private async utilityTurn(input: RunInput): Promise<void> {
    const sessionID = input.binding.sessionID
    this.launchable(sessionID)
    const live = liveFor(input)
    const rendered = transcript(input.prompt)
    const started = (async () => {
      const onAbort = () => {
        void this.fence(live, "aborted")
      }
      input.signal.addEventListener("abort", onAbort, { once: true })
      let client: AcpClient | undefined
      let failure: unknown
      let response: PromptResponse | undefined
      try {
        client = await this.open(live, { utility: true, cwd: this.utilityDirectory() })
        const session = await client.newSession(this.utilityDirectory())
        live.acp = session.sessionId
        // Same order as a primary turn: the selection first, then the allowance,
        // which is decided for the model that will actually run.
        await this.controls(client, session.sessionId, session.configOptions ?? [], input, live.fenced)
        await this.identity(client, live.acp, live.fenced)
        const account = await this.account(client, live.acp, live.fenced)
        this.allowance(account)
        if (live.fenced.value) return
        response = await client.prompt(live.acp, utility(rendered) as unknown as Array<Record<string, unknown>>)
      } catch (error) {
        failure = error
      } finally {
        input.signal.removeEventListener("abort", onAbort)
        await this.joinFibers(live)
        const teardown = await this.teardown(live, client)
        // A utility child that cannot be proven gone is a failure of the request,
        // never a note: no result leaves without a positive teardown, and a failure
        // the request already had keeps its identity and carries this one as a cause.
        if (teardown && !teardown.confirmed) {
          this.note("teardown.unconfirmed", { sessionID, note: teardown.note })
          failure = withCleanup(
            failure,
            new TurnRefused(
              `vibe-agent: the Vibe process tree for this ${live.binding.kind} request could not be confirmed gone ` +
                `(${teardown.note ?? "unknown reason"}). The Job Object's kill-on-close remains in effect.`,
            ),
          )
        }
        if (failure !== undefined) {
          if (live.fenced.value) this.stopped(live, "cancelled")
        } else if (live.fenced.value) {
          this.stopped(live, "cancelled")
        } else if (response !== undefined) {
          // Emitted only after the teardown above was confirmed.
          this.finish(live, response)
        }
      }
      if (failure !== undefined) throw failure
    })()
    live.done = started.catch(() => {})
    // Registered so a fence and dispose can reach this child too.
    const existing = this.utilityLive.get(sessionID) ?? new Set<Live>()
    existing.add(live)
    this.utilityLive.set(sessionID, existing)
    this.pending.add(live.done)
    void live.done
      .finally(() => {
        this.pending.delete(live.done)
        const set = this.utilityLive.get(sessionID)
        if (!set) return
        set.delete(live)
        if (set.size === 0) this.utilityLive.delete(sessionID)
      })
      .catch(() => {})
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
    options: { readonly utility: boolean; readonly cwd: string },
  ): Promise<AcpClient> {
    const launcher = this.options.launcher
    this.launchable(live.binding.sessionID)
    if (live.fenced.value) throw new TurnRefused("vibe-agent: the turn was fenced")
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
    // Checked again immediately before the spawn: a fence during `prepare` must
    // not leave a child behind.
    if (live.fenced.value || this.disposed) throw new TurnRefused("vibe-agent: the turn was fenced")
    const client = AcpClient.start({
      binary: launcher.binary,
      ...(launcher.args ? { args: launcher.args } : {}),
      cwd: options.cwd,
      env,
      ...(launcher.seam ? { seam: launcher.seam } : {}),
      onUpdate: (notification) => this.update(live, notification.sessionId, notification.update),
      // A utility session may never ask: its callback rejects every request at
      // entry, with no assertion and no child-side effect (§9.3).
      onPermission: options.utility ? rejectPermission : (request) => this.permission(live, request),
    })
    live.client = client
    await client.initialize()
    if (live.fenced.value) throw new TurnRefused("vibe-agent: the turn was fenced")
    return client
  }

  /**
   * The managed-policy gate (§9.9): `identity/read` must answer, and it may not
   * report an organisation or a workspace. A failure is a refusal, not a default.
   * It is read after the model selection, in the same pass as the account, so both
   * answers describe the session the turn will actually use.
   */
  private async identity(client: AcpClient, acp: string, fenced: { readonly value: boolean }): Promise<void> {
    let identity: Record<string, unknown>
    try {
      identity = await client.readIdentity(acp)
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
  }

  /**
   * The account answer for the model that has just been selected (§9.9). Vibe
   * builds it from the session's *active* model: `AccountView.status` is `ready`
   * only when that model's provider backend is Vibe's Mistral inference backend
   * (`.upstream/mistral-vibe/vibe/app_server/_account.py:402-404`, which returns an
   * `UNAVAILABLE` view when `is_active_model_mistral()` is false, and `:414-421`,
   * the only place a `READY` view is built). Reading it before the selection would
   * describe the model the session started on, so the order is part of the gate.
   */
  private async account(
    client: AcpClient,
    acp: string,
    fenced: { readonly value: boolean },
  ): Promise<Record<string, unknown>> {
    let account: Record<string, unknown>
    try {
      account = await client.readAccount(acp)
    } catch (error) {
      if (fenced.value) throw new TurnRefused("vibe-agent: the turn was fenced")
      throw new TurnRefused(
        `vibe-agent: the managed-policy check failed, so the turn is refused (${sanitize(error, 400)})`,
      )
    }
    if (account.status !== "ready") {
      throw new TurnRefused(
        `vibe-agent: Vibe reports the account status ` +
          `${typeof account.status === "string" ? `\`${account.status}\`` : "unknown"} for the selected model, so the ` +
          "turn is refused before any inference. Vibe answers `unavailable` when the selected model's provider is " +
          "not its Mistral inference backend, when no Mistral provider is configured, or when the account read " +
          "failed; `unauthorized` and `missing_key` mean the credential was rejected or absent.",
      )
    }
    return account
  }

  /**
   * The allowance gate (§9.9): only a Vibe subscription credential may reach
   * inference, and only while no paid overage is armed. The gate needs three
   * answers from `account/read`, after the final model is selected and before any
   * prompt, and refuses on anything else:
   *
   * - `plan.kind` must be `chat`, which covers every Vibe subscription tier, the
   *   free tier included (`_CHAT_PLAN_TITLES`). `api` and `mistral_code` are key
   *   scopes for other product lines (`_KEY_SCOPES`), so they are other
   *   allowances.
   * - A credential the view names must be a Vibe key. Vibe 3.1.4's subscription
   *   login *is* such a key: `vibe/setup/auth/api_key_persistence.py` persists the
   *   key minted by the browser sign-in through `set_api_key_in_keyring`
   *   (`vibe/utils/keyring.py:374-380`, service `ai.mistral.vibe`), and
   *   `_account.py` maps `AccountPlanKind.CHAT` to the `vibe` scope. So an
   *   `apiKey` with scope `vibe` is the documented subscription credential, and
   *   any other scope — a workspace key, a Mistral Code key, or one Vibe reports
   *   without a scope — is refused.
   * - An *absent* `apiKey` is a user token: `_api_key` returns `None` unless the
   *   resolved snapshot's kind is `api_key` with a `Bearer` header, and
   *   `_credentials_port.py:10` lists the three kinds. A user token reads the same
   *   chat plan, so it is admitted.
   * - `budget.paygEnabled` must not be `true`. With pay-as-you-go armed, usage
   *   past the allowance is billed instead of paused (`_budget_view`,
   *   `models.py:121-127`), and this worker never bills. A budget Vibe did not
   *   send — its billing read is bounded by `_BILLING_GRACE_SECONDS` and the view
   *   is then built without one — is no evidence of PAYG, so the turn proceeds.
   *
   * What is *not* checked is the remaining allowance: Vibe enforces it, and the
   * README says so next to the rest of this gate's exact scope.
   */
  private allowance(account: Record<string, unknown>): void {
    const plan = account.plan
    const kind = plan && typeof plan === "object" ? (plan as Record<string, unknown>).kind : undefined
    if (kind !== SUBSCRIPTION_PLAN) {
      throw new TurnRefused(
        `vibe-agent: Vibe reports the plan kind ${typeof kind === "string" ? `\`${kind}\`` : "as missing"}, ` +
          "but only the subscription chat plan (plan kind `chat`) on Vibe's official sign-in may run here. " +
          "An API plan, Mistral Code or an unknown plan is billed to an allowance this worker never uses. " +
          "Sign in with `vibe --setup` on a Vibe subscription account and retry.",
      )
    }
    const apiKey = account.apiKey
    if (apiKey !== undefined && apiKey !== null) {
      const scope = typeof apiKey === "object" ? (apiKey as Record<string, unknown>).scope : undefined
      if (scope !== VIBE_KEY_SCOPE) {
        throw new TurnRefused(
          `vibe-agent: Vibe reports an API key with the scope ` +
            `${typeof scope === "string" ? `\`${scope}\`` : "missing"}, so the turn is refused. ` +
            "Only a Vibe-scoped key (scope `vibe`) — what the official `vibe --setup` sign-in stores — or Vibe's " +
            "own user token may run here; a workspace key or a Mistral Code key draws on another allowance.",
        )
      }
    }
    const budget = account.budget
    const payg = budget && typeof budget === "object" ? (budget as Record<string, unknown>).paygEnabled : undefined
    if (payg === true) {
      throw new TurnRefused(
        "vibe-agent: pay-as-you-go is enabled on this Mistral account; v0.1.0 refuses to run so usage can never " +
          "spill into paid billing. Turn pay-as-you-go off for Vibe in the Mistral console and retry.",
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
   * public Effect entry, against the binding the turn was admitted with. Anything
   * unmapped, ambiguous or mismatched is answered cancelled; a granted request is
   * `allow_once`; a denied one is `reject_once`; a plain rejection also stops the
   * turn.
   */
  private async permission(live: Live, request: PermissionRequest): Promise<PermissionAnswer> {
    // Closed before the turn has admitted the request (policy checks and the durable
    // marker) and from the instant it starts closing: a request the host would judge
    // while nothing is waiting for it is cancelled instead of asserted.
    if (!live.admitting.value || live.closing.value || live.fenced.value) return "cancelled"
    const binding = live.binding
    const mapping = map({
      request,
      acpSessionId: live.acp,
      calls: live.calls,
      location: binding.location,
      ...(binding.root === undefined ? {} : { root: binding.root }),
    })
    const id = request.toolCall.toolCallId
    if (id !== undefined) {
      // A request consumes its announcement: a second ask for the same call can
      // never be mapped again.
      live.calls.delete(id)
    }
    if (mapping.kind === "refuse") {
      this.note("permission.refused", { sessionID: binding.sessionID, reason: mapping.reason })
      return "cancelled"
    }
    // No `source` is sent with these assertions: the host uses it to attribute a
    // rejection to the OpenCode tool call that asked, and no such id reaches a
    // provider — `LanguageModelV3CallOptions` carries the prompt and the sampling
    // options, not message or tool-call ids, and `model.request` carries the session,
    // agent, model and kind. Vibe's own `toolCallId` is not an OpenCode call, so
    // naming it would be a false record. The README states the limit.
    const asserts: AssertRequest[] = mapping.checks.map((check) => ({
      sessionID: binding.sessionID,
      agent: binding.agent,
      action: check.action,
      resources: [...check.resources],
      metadata: { provider: binding.provider, tool: mapping.tool, target: mapping.target },
    }))
    const outcome = await decide(this.options.assert, asserts, live.fibers)
    if (outcome === "interrupted" || live.fenced.value) return "cancelled"
    if (outcome === "rejected") {
      // A plain rejection ends the step: fence the turn before answering, so the
      // rejection reaches a Vibe that is already being cancelled.
      void this.fence(live, `rejected ${mapping.tool}`)
    }
    this.note("permission.answered", { sessionID: binding.sessionID, tool: mapping.tool, outcome })
    return answer(request.options, outcome)
  }

  // ------------------------------------------------------------------- fencing

  /**
   * Interrupts and *joins* every outstanding assertion fiber of this turn — their
   * finalizers are what remove a pending approval from the host's UI. It is the
   * one fence every terminal path runs: a clean finish, a prompt failure, abort,
   * `session.deleted`, dispose, and an ACP close that surfaces as a failed prompt.
   *
   * Two invariants make that hold under overlapping terminal paths. Admission
   * closes first, in the same tick as the call, so no new request can be asserted
   * while the drain runs; and the drain itself is one promise per turn, created
   * once and awaited by every caller — a second path can neither start a second
   * drain nor return before the first one's finalizers have run. Only the fiber
   * that completes deregisters itself (`decide`), so an overlapping assertion stays
   * reachable here.
   */
  private joinFibers(live: Live): Promise<void> {
    live.closing.value = true
    live.join ??= this.drain(live)
    return live.join
  }

  /** The one drain: interrupts the fibers registered at this instant and awaits them. */
  private async drain(live: Live): Promise<void> {
    const fibers = [...live.fibers]
    live.fibers.clear()
    await Promise.all(fibers.map((fiber) => Effect.runPromise(Fiber.interrupt(fiber)).catch(() => undefined)))
  }

  /**
   * Stops admission, joins the turn's assertion fibers, sends `session/cancel`, and
   * kills the child's tree. Idempotent by memoisation: every path that fences the
   * same turn awaits the same stop, so none of them can return before the join and
   * the close have completed — an overlapping abort and a prompt that fails on the
   * closed connection are one stop, not two.
   */
  private fence(live: Live, reason: string): Promise<void> {
    live.stop ??= this.stopping(live, reason)
    return live.stop
  }

  /** The one stop of a turn; `fence` is its only caller. */
  private async stopping(live: Live, reason: string): Promise<void> {
    live.fenced.value = true
    this.note("turn.fenced", { sessionID: live.binding.sessionID, reason })
    await this.joinFibers(live)
    const client = live.client
    if (!client) return
    if (live.acp !== "") void client.cancel(live.acp)
    await client.close().catch(() => undefined)
  }

  private async teardown(live: Live, client: AcpClient | undefined): Promise<Teardown | undefined> {
    const target = live.client ?? client
    if (!target) return undefined
    return target.close().catch(() => ({ confirmed: false, note: "the close call threw" }) as Teardown)
  }
}

/** The live record for one request; the emit sink is the caller's stream. */
function liveFor(input: RunInput): Live {
  return {
    binding: input.binding,
    turnID: randomUUID(),
    emit: input.emit,
    fenced: { value: false },
    finished: { value: false },
    admitting: { value: false },
    closing: { value: false },
    calls: new Map(),
    announced: new Set(),
    settled: new Set(),
    open: new Map(),
    fibers: new Set(),
    acp: "",
    done: Promise.resolve(),
  }
}

/**
 * The permission callback of a utility session: every request is cancelled at
 * entry — not mapped, not asserted, and never reaching the host (§9.3).
 */
async function rejectPermission(): Promise<PermissionAnswer> {
  return "cancelled"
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
