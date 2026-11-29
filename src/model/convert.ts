// Turn events → AI SDK v3 stream parts, and Vibe's cumulative usage → one turn's
// usage (SPEC §3.6, §9.9).
//
// Text and reasoning stream as they arrive. A Vibe tool call becomes one
// provider-executed `tool-call` part the first time its id and input are known,
// and one `tool-result` or error when it reaches a terminal state; the call
// tracker in `acp/sessions.ts` owns that bookkeeping.
//
// `PromptResponse.usage` and the `usage_update` `_meta` counters are **cumulative
// for the session** (P2: `used: 28237` for a 3-token reply), so a turn reports
// the difference from the baseline taken at `session/new` or `session/load`.
// Counters that are absent stay absent rather than becoming zero, and a counter
// that went backwards is a reset, not a negative delta.
//
// Both ACP sources mean the same thing. `PromptResponse.usage` is Vibe's
// `runtime.stats.token_usage` (`usage.inputTokens = input_tokens`,
// `cachedReadTokens = cached_input_tokens`), and the `_meta` of a `usage_update`
// carries the same four counters per step; the recorded frames of one turn end at
// exactly the same numbers in both (`poc/logs/n1-acp.log`, `n2-acp.log`,
// `p3-acp.log`, e.g. response `inputTokens 172295 / outputTokens 300 /
// cachedReadTokens 107136` against `_meta promptTokens 172295 / completionTokens
// 300 / cachedTokens 107136`).
//
// A cache read is a **part of** the input on both sides: Vibe's per-reply counts
// say so ("the cached and cache-written input are part of the input",
// `vibe/completion_profile/formats.py:160-176`), its usage model refuses
// `cached_input_tokens > input_tokens` (`protocol.py:914-932`), and the Anthropic
// format even adds cache reads and cache writes into `input_tokens` through
// `extra_input` (`formats.py:105-114,196-216`). This is why a live row can show a
// cache read larger than the input OpenCode displays: OpenCode stores the
// **non-cached** part as `tokens.input` (`core/src/session/usage.ts:11-20`,
// `input: safe(usage?.nonCachedInputTokens)`) and the cached part as
// `tokens.cache.read`, so `input 69519 / cache.read 499712` in one turn means a
// prompt of 569231 tokens, not a counter that exceeds its own total.

import type { LanguageModelV3StreamPart, LanguageModelV3Usage } from "@ai-sdk/provider"

export type FinishReason = "stop" | "length" | "other"

export type TurnEvent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "reasoning"; readonly text: string }
  | { readonly type: "tool-call"; readonly id: string; readonly tool: string; readonly input: unknown }
  | {
      readonly type: "tool-result"
      readonly id: string
      readonly tool: string
      readonly text: string
      readonly isError: boolean
    }
  | { readonly type: "usage"; readonly usage: LanguageModelV3Usage }
  | { readonly type: "finish"; readonly reason: FinishReason; readonly raw: string | undefined }

export const EMPTY_USAGE: LanguageModelV3Usage = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
}

/** The counters Vibe reports, cumulative per session when unmodified. */
export interface Counts {
  readonly input?: number
  readonly cached?: number
  readonly output?: number
}

export function make(): (event: TurnEvent) => LanguageModelV3StreamPart[] {
  let block: { kind: "text" | "reasoning"; id: string } | undefined
  let counter = 0
  let usage: LanguageModelV3Usage = EMPTY_USAGE
  let finished = false

  function close(): LanguageModelV3StreamPart[] {
    if (!block) return []
    const closed: LanguageModelV3StreamPart = { type: `${block.kind}-end`, id: block.id }
    block = undefined
    return [closed]
  }

  function open(kind: "text" | "reasoning"): LanguageModelV3StreamPart[] {
    if (block?.kind === kind) return []
    const parts = close()
    block = { kind, id: `${kind}-${++counter}` }
    parts.push({ type: `${kind}-start`, id: block.id })
    return parts
  }

  return (event) => {
    if (finished) return []
    switch (event.type) {
      case "text": {
        if (event.text.length === 0) return []
        const parts = open("text")
        parts.push({ type: "text-delta", id: block!.id, delta: event.text })
        return parts
      }
      case "reasoning": {
        if (event.text.length === 0) return []
        const parts = open("reasoning")
        parts.push({ type: "reasoning-delta", id: block!.id, delta: event.text })
        return parts
      }
      case "tool-call": {
        // The host must not execute this: Vibe did, under OpenCode's approval.
        return [
          ...close(),
          {
            type: "tool-call",
            toolCallId: event.id,
            toolName: event.tool,
            input: JSON.stringify(event.input ?? {}),
            providerExecuted: true,
          },
        ]
      }
      case "tool-result": {
        return [
          ...close(),
          {
            type: "tool-result",
            toolCallId: event.id,
            toolName: event.tool,
            result: event.text,
            isError: event.isError,
          },
        ]
      }
      case "usage": {
        usage = event.usage
        return []
      }
      case "finish": {
        finished = true
        return [...close(), { type: "finish", finishReason: { unified: event.reason, raw: event.raw }, usage }]
      }
    }
  }
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function counted(...values: Array<readonly [keyof Counts, unknown]>): Counts {
  const counts: Record<string, number> = {}
  for (const [key, value] of values) {
    const parsed = number(value)
    if (parsed !== undefined) counts[key] = parsed
  }
  return counts as Counts
}

/**
 * `PromptResponse.usage` (P2: `{inputTokens, outputTokens, totalTokens}`, with
 * `cachedReadTokens` absent when zero). `undefined` when nothing was reported.
 */
export function countsFromResponse(value: unknown): Counts | undefined {
  if (!value || typeof value !== "object") return undefined
  const usage = value as Record<string, unknown>
  const counts = counted(
    ["input", usage.inputTokens],
    ["cached", usage.cachedReadTokens],
    ["output", usage.outputTokens],
  )
  return counts.input === undefined && counts.output === undefined && counts.cached === undefined
    ? undefined
    : counts
}

/** A `usage_update` notification, whose `_meta` carries the cumulative counters (P2). */
export function countsFromUpdate(update: Record<string, unknown>): Counts | undefined {
  const meta = (update._meta ?? {}) as Record<string, unknown>
  const counts = counted(
    ["input", meta.promptTokens],
    ["cached", meta.cachedTokens],
    ["output", meta.completionTokens],
  )
  return counts.input === undefined && counts.output === undefined ? undefined : counts
}

/** The AI SDK's shape for one set of counters. */
function usageOf(counts: Counts): LanguageModelV3Usage {
  return {
    inputTokens: {
      total: counts.input,
      // A cache read is part of the prompt. A `cached` above `input` would
      // contradict a counter Vibe itself refuses to produce, so the split stays
      // unknown instead of being clamped to a zero nobody reported.
      noCache:
        counts.input === undefined || counts.cached === undefined || counts.cached > counts.input
          ? undefined
          : counts.input - counts.cached,
      cacheRead: counts.cached,
      cacheWrite: undefined,
    },
    // Vibe reports one output count. Labelling all of it `text` would be a claim
    // about a split it never made, so only the total is reported.
    outputTokens: { total: counts.output, text: undefined, reasoning: undefined },
  }
}

/**
 * A fresh cumulative snapshot, with every counter it leaves out taken from the
 * previous one. A counter an update does not mention says nothing new about it —
 * `cachedReadTokens` is omitted when it is zero, so reading that omission as "the
 * session now has no cache reads" would drop the baseline for a counter that did
 * not move, and the next turn would report the whole session's cache reads as its
 * own. A counter that is genuinely reset shows up as a smaller number, which the
 * delta already treats as a reset.
 */
export function carryCounters(fresh: Counts | undefined, previous: Counts | undefined): Counts | undefined {
  if (fresh === undefined) return previous
  if (previous === undefined) return fresh
  const carried: Record<string, number> = {}
  for (const key of ["input", "cached", "output"] as const) {
    const value = fresh[key] ?? previous[key]
    if (value !== undefined) carried[key] = value
  }
  return carried as Counts
}

/** One counter's delta, or `undefined` when either side is unknown. */
function delta(cumulative: number | undefined, baseline: number | undefined): number | undefined {
  if (cumulative === undefined) return undefined
  if (baseline === undefined) return cumulative
  // A counter below its baseline is a reset, so the whole count is this turn's.
  return cumulative >= baseline ? cumulative - baseline : cumulative
}

/**
 * The usage of one turn from its cumulative counters and the session's baseline.
 * A baseline of `undefined` means the session just started, so the cumulative
 * count already is the turn's. `undefined` when nothing was reported at all.
 */
export function turnUsage(cumulative: Counts | undefined, baseline: Counts | undefined): LanguageModelV3Usage | undefined {
  if (cumulative === undefined) return undefined
  const counts: Counts = {
    ...(cumulative.input === undefined ? {} : { input: delta(cumulative.input, baseline?.input) }),
    ...(cumulative.cached === undefined ? {} : { cached: delta(cumulative.cached, baseline?.cached) }),
    ...(cumulative.output === undefined ? {} : { output: delta(cumulative.output, baseline?.output) }),
  }
  return usageOf(counts)
}

/** Vibe's `stopReason` in the AI SDK's vocabulary. */
export function finishReason(stopReason: string | undefined): FinishReason {
  switch (stopReason) {
    case "end_turn":
      return "stop"
    case "max_tokens":
      return "length"
    default:
      return "other"
  }
}
