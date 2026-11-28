// The invocation table: generations, fencing, delivery identities, frozen
// cohorts and quarantine (SPEC §7.2–§7.7).
//
// Identity is delivery-based: the bridge assigns the id when Vibe's HTTP
// `tools/call` arrives, and that id is the `toolCallId` OpenCode sees. ACP
// `tool_call` announcements are bookkeeping only and never decide execution.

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

/** SPEC §7.4 states, plus `rejected` and `unknown`. */
export type State =
  | "received"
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
  readonly input: unknown
  readonly intentAt: number
  state: State
  outcome?: Outcome
  /** An MCP response was written. */
  delivered: boolean
  /** Already named in a reconciliation block. */
  reported: boolean
}

/** Durable form of one invocation (SPEC §8 record line). */
export interface PersistedInvocation {
  readonly id: string
  readonly generation: string
  readonly toolName: string
  readonly input: unknown
  readonly state: State
  readonly intentAt: number
  readonly outcome?: Outcome
}

export interface Call {
  readonly id: string
  readonly result: Promise<McpResult>
  /** The HTTP request closed before a response was written. */
  lost(): void
}

export interface Notify {
  /** A new invocation arrived for a live generation. */
  readonly received: (generation: string) => void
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
  /** Resolves when an invocation is received (optionally for one generation). */
  whenReceived(generation?: string): Promise<void>
  /** Resolves on the next state change of any generation. */
  whenChanged(): Promise<void>
  hasReceived(generation?: string): boolean
  receive(input: { generation: string; tool: string; input: unknown }): Call
  /** Freeze the cohort: every `received` invocation becomes `emitted`. */
  freeze(generation: string): Invocation[]
  settle(id: string, outcome: Outcome): "delivered" | "recorded" | "ignored"
  cancelGeneration(generation: string, message: string): void
  /** Host-emitted invocations of a generation, for reconciliation (§7.6.4). */
  reconcileSet(generation: string): Invocation[]
  pendingReconciliation(): Invocation[]
  markReported(ids: readonly string[]): void
  live(): boolean
  snapshot(): Record<string, PersistedInvocation>
  all(): Iterable<Invocation>
}

const TERMINAL = new Set<State>(["delivered", "cancelled", "rejected"])

export function make(options: MakeOptions = {}): Interface {
  const now = options.now ?? Date.now
  const notify = options.notify ?? {}
  const generations = new Map<string, Generation>()
  const invocations = new Map<string, Invocation>()
  const waiters: Array<() => void> = []

  function wake() {
    for (const waiter of waiters.splice(0)) waiter()
  }

  for (const seed of options.seed ?? []) {
    // A seeded invocation belongs to a generation this process no longer owns:
    // it can never be executed again and only feeds reconciliation.
    invocations.set(seed.id, {
      id: seed.id,
      generation: seed.generation,
      tool: seed.toolName,
      input: seed.input,
      intentAt: seed.intentAt,
      state: seed.state === "emitted" ? "unknown" : seed.state,
      outcome: seed.outcome,
      delivered: false,
      reported: false,
    })
  }

  function perform(id: string) {
    return invocations.get(id)
  }

  function isLive(id: string) {
    return generations.get(id)?.status === "live"
  }

  function hasReceived(generation?: string) {
    for (const inv of invocations.values()) {
      if (inv.state !== "received") continue
      if (generation !== undefined && inv.generation !== generation) continue
      return true
    }
    return false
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
    whenReceived(generation) {
      if (hasReceived(generation)) return Promise.resolve()
      return new Promise<void>((resolve) => waiters.push(resolve))
    },
    whenChanged() {
      return new Promise<void>((resolve) => waiters.push(resolve))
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
        }
      }
      const invocation: Invocation = {
        id,
        generation,
        tool,
        input,
        intentAt: now(),
        state: "received",
        delivered: false,
        reported: false,
      }
      invocations.set(id, invocation)
      let respond: (result: McpResult) => void = () => {}
      const result = new Promise<McpResult>((resolve) => {
        respond = resolve
      })
      const pending = { respond, done: false }
      ;(invocation as Invocation & { pending?: typeof pending }).pending = pending
      notify.received?.(generation)
      wake()
      return {
        id,
        result,
        lost() {
          const current = perform(id)
          if (!current || current.delivered) return
          const slot = (current as Invocation & { pending?: typeof pending }).pending
          if (current.state === "received") {
            // Never emitted: OpenCode never ran it (SPEC §7.6.1).
            current.state = "rejected"
          } else if (current.state === "emitted") {
            // A lost request is never proof the operation did not run.
            current.state = "abandoned"
            notify.lost?.(current)
          }
          if (slot) {
            slot.done = true
            slot.respond({
              content: [{ type: "text", text: "The agent closed this tool call before the host answered." }],
              isError: true,
            })
          }
        },
      }
    },
    freeze(generation) {
      const cohort: Invocation[] = []
      for (const inv of invocations.values()) {
        if (inv.generation !== generation) continue
        if (inv.state !== "received") continue
        inv.state = "emitted"
        cohort.push(inv)
      }
      return cohort
    },
    settle(id, outcome) {
      const inv = perform(id)
      if (!inv) return "ignored"
      if (TERMINAL.has(inv.state) || inv.state === "committed") return "ignored"
      if (inv.state !== "emitted" && inv.state !== "abandoned" && inv.state !== "unknown") return "ignored"
      inv.outcome = outcome
      inv.state = "committed"
      const slot = (inv as Invocation & { pending?: { respond: (r: McpResult) => void; done: boolean } }).pending
      // Results for a quarantined or retired generation go only to
      // reconciliation, never into the old Vibe program (SPEC §7.7).
      if (!slot || slot.done || !isLive(inv.generation)) return "recorded"
      slot.done = true
      inv.state = "delivered"
      inv.delivered = true
      slot.respond({
        content: [{ type: "text", text: outcome.text }],
        isError: outcome.isError,
      })
      return "delivered"
    },
    cancelGeneration(generation, message) {
      for (const inv of invocations.values()) {
        if (inv.generation !== generation) continue
        if (inv.state !== "received" && inv.state !== "emitted") continue
        const slot = (inv as Invocation & { pending?: { respond: (r: McpResult) => void; done: boolean } }).pending
        inv.state = "cancelled"
        if (slot && !slot.done) {
          slot.done = true
          slot.respond({ content: [{ type: "text", text: message }], isError: true })
        }
      }
    },
    reconcileSet(generation) {
      const set: Invocation[] = []
      for (const inv of invocations.values()) {
        if (inv.generation !== generation) continue
        if (inv.state === "emitted" || inv.state === "committed" || inv.state === "delivered") set.push(inv)
        else if (inv.state === "abandoned" || inv.state === "unknown") set.push(inv)
      }
      return set
    },
    pendingReconciliation() {
      const pending: Invocation[] = []
      for (const inv of invocations.values()) {
        if (inv.reported) continue
        const generation = generations.get(inv.generation)
        if (generation?.status === "live") continue
        if (inv.state === "emitted" || inv.state === "committed" || inv.state === "abandoned" || inv.state === "unknown") {
          pending.push(inv)
        }
      }
      return pending
    },
    markReported(ids) {
      for (const id of ids) {
        const inv = perform(id)
        if (inv) inv.reported = true
      }
    },
    live() {
      return [...invocations.values()].some((inv) => inv.state === "received" || inv.state === "emitted")
    },
    snapshot() {
      const out: Record<string, PersistedInvocation> = {}
      for (const inv of invocations.values()) {
        // Only work OpenCode may have executed is durable; `received` never
        // reached the host and `cancelled`/`rejected` need no record.
        if (
          inv.state !== "emitted" &&
          inv.state !== "committed" &&
          inv.state !== "abandoned" &&
          inv.state !== "unknown"
        ) {
          continue
        }
        out[inv.id] = {
          id: inv.id,
          generation: inv.generation,
          toolName: inv.tool,
          input: inv.input,
          state: inv.state,
          intentAt: inv.intentAt,
          ...(inv.outcome ? { outcome: inv.outcome } : {}),
        }
      }
      return out
    },
    all() {
      return invocations.values()
    },
  }
}
