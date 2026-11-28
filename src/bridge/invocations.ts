// The invocation table: generations, fencing, delivery identities, frozen
// cohorts and quarantine (SPEC §7.2–§7.7).
//
// Identity is delivery-based: the bridge assigns the id when Vibe's HTTP
// `tools/call` arrives, and that id is the `toolCallId` OpenCode sees. ACP
// `tool_call` announcements are bookkeeping only and never decide execution.
//
// Three facts are tracked separately, because none implies the next
// (Oracle review 4, Blocker 3):
//   dispatch  — what the host was told to run (`received` → `frozen` →
//               `emitted`; `rejected`/`cancelled` are side exits)
//   outcome   — what the host reported (`committed`)
//   transport — whether a response reached Vibe (`answered`/`delivered`)
// A response handed to the transport does not prove that Vibe read it, so the
// state never claims acknowledgement.

import { randomUUID } from "node:crypto"

export interface Outcome {
  readonly text: string
  readonly isError: boolean
}

export interface McpResult {
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
  readonly isError?: boolean
}

export type GenerationStatus = "live" | "quarantined" | "retired"

export interface Generation {
  readonly id: string
  readonly token: string
  status: GenerationStatus
}

/**
 * SPEC §7.4 states plus `rejected`, `unknown` and the internal `frozen`:
 * `frozen` is a durable dispatch intent whose `tool-call` part has not been
 * handed to the host yet. A crash there is indistinguishable from one after
 * emission, so it is restored as `unknown` and never reissued.
 */
export type State =
  | "received"
  | "frozen"
  | "emitted"
  | "committed"
  | "delivered"
  | "abandoned"
  | "cancelled"
  | "rejected"
  | "unknown"

export interface Invocation {
  readonly id: string
  readonly generation: string
  readonly tool: string
  /** In memory only: the durable journal never stores arguments (Paladin M4). */
  readonly input: unknown
  readonly intentAt: number
  state: State
  outcome?: Outcome
  /** The result promise was resolved, so the SDK may write a response. */
  responded: boolean
  /** The transport finished writing the response for this request. */
  answered: boolean
  /** Already named in host history or in a reconciliation block. */
  reported: boolean
}

/**
 * The durable form of one invocation. Identity, tool and state only: arguments
 * and outputs live in OpenCode's canonical history, never in plugin storage
 * (Paladin M4, Oracle review 4 §7.3).
 */
export interface PersistedInvocation {
  readonly id: string
  readonly generation: string
  readonly toolName: string
  readonly state: State
  readonly intentAt: number
}

export interface Call {
  readonly id: string
  readonly result: Promise<McpResult>
  /** The HTTP request closed before a response was written. */
  lost(): void
  /** The transport finished writing the response for this request. */
  answered(): void
}

export type Settlement = "responded" | "recorded" | "ignored"

/** A cancellable wake-up. One owner per wait (Oracle review 4, Minor 13). */
export interface Wait {
  readonly promise: Promise<void>
  cancel(): void
}

export interface Notify {
  /** An emitted invocation's HTTP request closed before delivery. */
  readonly lost: (invocation: Invocation) => void
}

export interface MakeOptions {
  readonly now?: () => number
  readonly notify?: Partial<Notify>
  readonly seed?: readonly PersistedInvocation[]
}

export interface Interface {
  addGeneration(id: string, token: string): Generation
  setStatus(id: string, status: GenerationStatus): void
  generation(id: string): Generation | undefined
  isLive(id: string): boolean
  /** Hydrates the durable journal; call once, before any host result is used. */
  seed(saved: readonly PersistedInvocation[]): void
  /** Resolves on the next receipt or generation status change. */
  startWait(): Wait
  hasReceived(generation?: string): boolean
  receive(input: { generation: string; tool: string; input: unknown }): Call
  /** Freeze the cohort: every `received` invocation becomes a durable intent. */
  freeze(generation: string): Invocation[]
  /** The cohort's `tool-call` parts were handed to the host. */
  dispatch(ids: readonly string[]): void
  /** A frozen cohort never reached the host. */
  reject(ids: readonly string[]): void
  settle(id: string, outcome: Outcome): Settlement
  /** A user stop: every unresolved request becomes terminal. */
  cancelGeneration(generation: string, message: string): void
  /**
   * A generation ended for another reason (quarantine, replacement, dispose):
   * parked requests are answered so the transport can finish, but the host
   * outcome is still unknown and stays eligible for reconciliation.
   */
  releaseGeneration(generation: string, message: string): void
  pendingReconciliation(): Invocation[]
  markReported(ids: readonly string[]): void
  /** Work whose host outcome is not final. */
  unsettled(): boolean
  /** Durable unresolved state, for the record. */
  snapshot(): Record<string, PersistedInvocation>
  /** Drops fully accounted records after a durable clean boundary. */
  prune(): void
  all(): Iterable<Invocation>
  get(id: string): Invocation | undefined
}

const TERMINAL = new Set<State>(["delivered", "cancelled", "rejected"])
/** States a host result may still resolve. */
const RESOLVABLE = new Set<State>(["emitted", "abandoned", "unknown", "committed"])
/** States worth keeping for reconciliation after a restart. */
const DURABLE = new Set<State>(["frozen", "emitted", "committed", "abandoned", "unknown"])

export function make(options: MakeOptions = {}): Interface {
  const now = options.now ?? Date.now
  const notify = options.notify ?? {}
  const generations = new Map<string, Generation>()
  const invocations = new Map<string, Invocation>()
  const waiters = new Set<() => void>()

  function wake() {
    for (const waiter of [...waiters]) waiter()
    waiters.clear()
  }

  function restore(seed: PersistedInvocation) {
    // A seeded invocation belongs to a generation this process no longer owns:
    // it can never be executed again and only feeds reconciliation. Any
    // non-terminal durable state is restored as `unknown` because the host
    // outcome was never durably recorded.
    invocations.set(seed.id, {
      id: seed.id,
      generation: seed.generation,
      tool: seed.toolName,
      input: undefined,
      intentAt: typeof seed.intentAt === "number" ? seed.intentAt : 0,
      state: TERMINAL.has(seed.state) ? seed.state : "unknown",
      responded: false,
      answered: false,
      reported: false,
    })
  }

  for (const seed of options.seed ?? []) restore(seed)

  function get(id: string) {
    return invocations.get(id)
  }

  function isLive(id: string) {
    return generations.get(id)?.status === "live"
  }

  function hasReceived(generation?: string) {
    for (const invocation of invocations.values()) {
      if (invocation.state !== "received") continue
      if (generation !== undefined && invocation.generation !== generation) continue
      return true
    }
    return false
  }

  /**
   * Hands one result to the transport. This is not delivery: Bun can still fail
   * to write the response, which is why `answered` is set separately.
   */
  function answer(invocation: Invocation, result: McpResult) {
    if (invocation.responded) return
    const slot = (invocation as Invocation & { slot?: { respond: (value: McpResult) => void } }).slot
    invocation.responded = true
    slot?.respond(result)
  }

  return {
    addGeneration(id, token) {
      const generation: Generation = { id, token, status: "live" }
      generations.set(id, generation)
      return generation
    },
    setStatus(id, status) {
      const generation = generations.get(id)
      if (generation) generation.status = status
      wake()
    },
    generation(id) {
      return generations.get(id)
    },
    isLive,
    seed(saved) {
      for (const seed of saved) {
        if (invocations.has(seed.id)) continue
        restore(seed)
      }
    },
    startWait() {
      let resolve: (() => void) | undefined
      const promise = new Promise<void>((done) => {
        resolve = done
        waiters.add(done)
      })
      return {
        promise,
        cancel() {
          if (resolve) waiters.delete(resolve)
        },
      }
    },
    hasReceived,
    receive({ generation, tool, input }) {
      const state = generations.get(generation)
      const id = `vibe:${generation}:${randomUUID()}`
      if (!state || state.status !== "live") {
        // Fenced: a request from a dead or quarantined generation is never
        // executed and never recorded as work.
        return {
          id,
          result: Promise.resolve({
            content: [{ type: "text" as const, text: "This Vibe generation is no longer accepting tool calls." }],
            isError: true,
          }),
          lost() {},
          answered() {},
        }
      }
      let respond: (result: McpResult) => void = () => {}
      const result = new Promise<McpResult>((resolve) => {
        respond = resolve
      })
      const invocation: Invocation = {
        id,
        generation,
        tool,
        input,
        intentAt: now(),
        state: "received",
        responded: false,
        answered: false,
        reported: false,
      }
      ;(invocation as Invocation & { slot?: { respond: (value: McpResult) => void } }).slot = { respond }
      invocations.set(id, invocation)
      wake()
      return {
        id,
        result,
        lost() {
          const current = get(id)
          // A written response is the only proof Vibe received anything.
          if (!current || current.answered) return
          if (current.state === "received" || current.state === "frozen") {
            // Never handed to the host: OpenCode never ran it (SPEC §7.6.1).
            current.state = "rejected"
            answer(current, {
              content: [{ type: "text", text: "The agent closed this tool call before the host ran it." }],
              isError: true,
            })
            return
          }
          if (current.state === "emitted") {
            // A lost request is never proof the operation did not run.
            current.state = "abandoned"
            notify.lost?.(current)
            return
          }
          if (current.state === "committed") {
            // The host finished it, but Vibe never saw the answer.
            notify.lost?.(current)
          }
        },
        answered() {
          const current = get(id)
          if (!current) return
          current.answered = true
          if (current.state === "committed") current.state = "delivered"
        },
      }
    },
    freeze(generation) {
      const cohort: Invocation[] = []
      for (const invocation of invocations.values()) {
        if (invocation.generation !== generation) continue
        if (invocation.state !== "received") continue
        invocation.state = "frozen"
        cohort.push(invocation)
      }
      return cohort
    },
    dispatch(ids) {
      for (const id of ids) {
        const invocation = get(id)
        if (invocation?.state === "frozen") invocation.state = "emitted"
      }
    },
    reject(ids) {
      for (const id of ids) {
        const invocation = get(id)
        if (invocation?.state !== "frozen") continue
        invocation.state = "rejected"
        answer(invocation, {
          content: [{ type: "text", text: "The agent closed this tool call before the host ran it." }],
          isError: true,
        })
      }
    },
    settle(id, outcome) {
      const invocation = get(id)
      if (!invocation) return "ignored"
      if (TERMINAL.has(invocation.state)) return "ignored"
      if (!RESOLVABLE.has(invocation.state)) return "ignored"
      if (invocation.state === "committed") return "ignored"
      invocation.outcome = outcome
      invocation.state = "committed"
      // Results for a quarantined or retired generation go only to
      // reconciliation, never into the old Vibe program (SPEC §7.7).
      if (!isLive(invocation.generation)) return "recorded"
      answer(invocation, {
        content: [{ type: "text", text: outcome.text }],
        isError: outcome.isError,
      })
      // `committed` until the transport confirms the write, so a disconnect in
      // that window keeps the invocation in the reconciliation set.
      return "responded"
    },
    cancelGeneration(generation, message) {
      for (const invocation of invocations.values()) {
        if (invocation.generation !== generation) continue
        if (TERMINAL.has(invocation.state)) continue
        invocation.state = "cancelled"
        answer(invocation, { content: [{ type: "text", text: message }], isError: true })
      }
    },
    releaseGeneration(generation, message) {
      for (const invocation of invocations.values()) {
        if (invocation.generation !== generation) continue
        if (invocation.state === "received" || invocation.state === "frozen") {
          // The host was never told to run it.
          invocation.state = "rejected"
        }
        answer(invocation, { content: [{ type: "text", text: message }], isError: true })
      }
    },
    pendingReconciliation() {
      const pending: Invocation[] = []
      for (const invocation of invocations.values()) {
        if (invocation.reported) continue
        if (generations.get(invocation.generation)?.status === "live") continue
        if (
          invocation.state === "emitted" ||
          invocation.state === "committed" ||
          invocation.state === "abandoned" ||
          invocation.state === "unknown"
        ) {
          pending.push(invocation)
        }
      }
      return pending
    },
    markReported(ids) {
      for (const id of ids) {
        const invocation = get(id)
        if (invocation) invocation.reported = true
      }
    },
    unsettled() {
      for (const invocation of invocations.values()) {
        if (TERMINAL.has(invocation.state)) continue
        return true
      }
      return false
    },
    snapshot() {
      const out: Record<string, PersistedInvocation> = {}
      for (const invocation of invocations.values()) {
        if (!DURABLE.has(invocation.state)) continue
        out[invocation.id] = {
          id: invocation.id,
          generation: invocation.generation,
          toolName: invocation.tool,
          state: invocation.state,
          intentAt: invocation.intentAt,
        }
      }
      return out
    },
    prune() {
      for (const [id, invocation] of [...invocations]) {
        if (invocation.state === "rejected" || invocation.state === "cancelled" || invocation.state === "delivered") {
          invocations.delete(id)
          continue
        }
        if (invocation.reported) invocations.delete(id)
      }
      // A generation that is no longer live and has no record left is bookkeeping
      // only: dropping it keeps the map bounded by unresolved work (Paladin M2).
      for (const [id, generation] of [...generations]) {
        if (generation.status === "live") continue
        let referenced = false
        for (const invocation of invocations.values()) {
          if (invocation.generation !== id) continue
          referenced = true
          break
        }
        if (!referenced) generations.delete(id)
      }
    },
    all() {
      return invocations.values()
    },
    get,
  }
}
