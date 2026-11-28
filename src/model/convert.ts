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
      // A cache read is a subset of the prompt; without both numbers the split
      // is unknown and stays unknown.
      noCache: counts.input === undefined || counts.cached === undefined ? undefined : Math.max(0, counts.input - counts.cached),
      cacheRead: counts.cached,
      cacheWrite: undefined,
    },
    // Vibe reports one output count. Labelling all of it `text` would be a claim
    // about a split it never made, so only the total is reported.
    outputTokens: { total: counts.output, text: undefined, reasoning: undefined },
  }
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
