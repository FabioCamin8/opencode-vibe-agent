// ACP turn events → AI SDK v3 stream parts (SPEC §9).
//
// Text and reasoning stream as they arrive; bridge invocations become tool-call
// parts with OpenCode's exact tool name and a JSON-string input; usage is
// reported per step as a delta against the snapshot at step start.

import type { LanguageModelV3StreamPart, LanguageModelV3Usage } from "@ai-sdk/provider"

export type FinishReason = "stop" | "length" | "tool-calls" | "other"

export type TurnEvent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "reasoning"; readonly text: string }
  | {
      readonly type: "tool-calls"
      readonly calls: ReadonlyArray<{ readonly id: string; readonly tool: string; readonly input: unknown }>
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
    if (finished && event.type !== "finish") return []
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
      case "tool-calls": {
        const parts = close()
        for (const call of event.calls) {
          parts.push({
            type: "tool-call",
            toolCallId: call.id,
            toolName: call.tool,
            input: JSON.stringify(call.input ?? {}),
          })
        }
        return parts
      }
      case "usage": {
        usage = event.usage
        return []
      }
      case "finish": {
        if (finished) return []
        finished = true
        const parts = close()
        parts.push({
          type: "finish",
          finishReason: { unified: event.reason, raw: event.raw },
          usage,
        })
        return parts
      }
    }
  }
}

export interface UsageSnapshot {
  /** Undefined means Vibe did not report the field; it never becomes zero. */
  readonly input?: number
  readonly cached?: number
  readonly output?: number
  readonly total?: number
}

export const ZERO: UsageSnapshot = {}

/** Vibe reports session-cumulative usage; a step reports the difference. */
export function delta(before: UsageSnapshot, after: UsageSnapshot): LanguageModelV3Usage {
  const diff = (from: number | undefined, to: number | undefined): number | undefined => {
    if (to === undefined) return undefined
    if (from === undefined) return to
    return Math.max(0, to - from)
  }
  const input = diff(before.input, after.input)
  const cached = diff(before.cached, after.cached)
  return {
    inputTokens: {
      total: input,
      noCache: input === undefined || cached === undefined ? undefined : Math.max(0, input - cached),
      cacheRead: cached,
      cacheWrite: undefined,
    },
    // Vibe reports one output count. Labelling all of it `text` would be a
    // claim about a split it never made, so only the total is reported.
    outputTokens: { total: diff(before.output, after.output), text: undefined, reasoning: undefined },
  }
}

/**
 * Reads `usage_update` (top level + `_meta`) and `PromptResponse.usage`.
 * Unknown fields stay undefined (Oracle review 4, Major 9).
 */
export function readUsage(update: Record<string, unknown>): UsageSnapshot | undefined {
  const meta = (update._meta ?? {}) as Record<string, unknown>
  const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined)
  const prompt = number(meta.promptTokens) ?? number(update.used)
  const completion = number(meta.completionTokens)
  if (prompt === undefined && completion === undefined) return undefined
  return {
    ...(prompt === undefined ? {} : { input: prompt }),
    ...(number(meta.cachedTokens) === undefined ? {} : { cached: number(meta.cachedTokens) }),
    ...(completion === undefined ? {} : { output: completion }),
    ...(number(meta.totalTokens) === undefined ? {} : { total: number(meta.totalTokens) }),
  }
}
