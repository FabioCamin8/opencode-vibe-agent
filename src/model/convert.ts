// Turn events → AI SDK v3 stream parts (SPEC §3.2, §9).
//
// Text and reasoning stream as they arrive. A Vibe tool call becomes one
// provider-executed `tool-call` part the first time its id and input are known,
// and one `tool-result` or error when it reaches a terminal state; the call
// tracker in `acp/turn.ts` owns that bookkeeping. Usage is Vibe's own, passed
// through, and a missing usage stays missing rather than becoming zero.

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
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

interface Counts {
  readonly input?: number
  readonly cached?: number
  readonly output?: number
}

function toUsage(counts: Counts): LanguageModelV3Usage {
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

/**
 * `PromptResponse.usage` (P2: `{inputTokens, outputTokens, totalTokens}`, with
 * `cachedReadTokens` absent when zero). `undefined` when nothing was reported.
 */
export function usageFromResponse(value: unknown): LanguageModelV3Usage | undefined {
  if (!value || typeof value !== "object") return undefined
  const usage = value as Record<string, unknown>
  const counts: Counts = {
    ...(number(usage.inputTokens) === undefined ? {} : { input: number(usage.inputTokens) }),
    ...(number(usage.cachedReadTokens) === undefined ? {} : { cached: number(usage.cachedReadTokens) }),
    ...(number(usage.outputTokens) === undefined ? {} : { output: number(usage.outputTokens) }),
  }
  return counts.input === undefined && counts.output === undefined && counts.cached === undefined
    ? undefined
    : toUsage(counts)
}

/**
 * A `usage_update` notification, whose `_meta` carries the token counts (P2).
 * Only used as a fallback when the prompt response reported nothing.
 */
export function usageFromUpdate(update: Record<string, unknown>): LanguageModelV3Usage | undefined {
  const meta = (update._meta ?? {}) as Record<string, unknown>
  const counts: Counts = {
    ...(number(meta.promptTokens) === undefined ? {} : { input: number(meta.promptTokens) }),
    ...(number(meta.cachedTokens) === undefined ? {} : { cached: number(meta.cachedTokens) }),
    ...(number(meta.completionTokens) === undefined ? {} : { output: number(meta.completionTokens) }),
  }
  if (counts.input === undefined && counts.output === undefined) return undefined
  return toUsage(counts)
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
