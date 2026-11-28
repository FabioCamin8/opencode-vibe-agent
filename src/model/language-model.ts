// `LanguageModelV3` for vibe-agent (SPEC §3.2, §3.3).
//
// Streaming only, like claude-agent. `doStream` reads the two provider-scoped
// headers the plugin's `model.request` hook wrote — the request kind and the
// effective agent — plus the session id core sets on every request itself, and
// runs one turn. A request without them, or with a kind this adapter does not
// serve, fails closed: no child is started.

import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
} from "@ai-sdk/provider"
import { AGENT_HEADER, KIND_HEADER, PROVIDER_ID, SESSION_HEADER, UTILITY_SETTING, parseKind, parseMode } from "../config.ts"
import type { RunInput, Sessions } from "../acp/sessions.ts"
import { make as converter } from "./convert.ts"

export interface Dependencies {
  readonly sessions: Sessions
}

export class VibeLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3"
  readonly provider = PROVIDER_ID
  readonly supportedUrls: Record<string, RegExp[]> = {}

  constructor(
    readonly modelId: string,
    private readonly dependencies: Dependencies,
  ) {}

  async doGenerate(_options: LanguageModelV3CallOptions): Promise<never> {
    throw new Error(
      "vibe-agent: this provider streams only, so a non-streaming request is refused. Vibe keeps its own " +
        `title and compaction, and OpenCode runs both on a model of its own: point ${UTILITY_SETTING.title} and ` +
        `${UTILITY_SETTING.compaction} in your OpenCode configuration. Nothing was sent to Vibe.`,
    )
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    const abort = new AbortController()
    const signal = options.abortSignal ? AbortSignal.any([abort.signal, options.abortSignal]) : abort.signal
    const headers = options.headers ?? {}
    const refusal = refuse(headers)
    const settings = providerOptions(options.providerOptions?.[PROVIDER_ID])

    const controller = new StreamController()
    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (start) => {
        if (refusal !== undefined) {
          start.enqueue({ type: "error", error: new Error(refusal) })
          start.enqueue(finishQuietly())
          start.close()
          return
        }
        start.enqueue({ type: "stream-start", warnings: [] })
        const convert = converter()
        const input: RunInput = {
          sessionID: headers[SESSION_HEADER]!,
          agent: headers[AGENT_HEADER]!,
          kind: parseKind(headers[KIND_HEADER])!,
          model: this.modelId,
          ...(settings.thinking === undefined ? {} : { thinking: settings.thinking }),
          mode: parseMode(settings.mode),
          prompt: options.prompt,
          signal,
          emit: (event) => {
            if (controller.cancelled) return
            for (const part of convert(event)) start.enqueue(part)
          },
        }
        controller.task = this.dependencies.sessions.run(input).then(
          () => {
            if (!controller.cancelled) start.close()
          },
          (error) => {
            if (controller.cancelled) return
            start.enqueue({ type: "error", error })
            start.close()
          },
        )
      },
      cancel: () => {
        controller.cancelled = true
        abort.abort()
        return controller.task
      },
    })
    return { stream }
  }
}

/** Why a request carries no usable ingress, or `undefined` when it does. */
function refuse(headers: Record<string, string | undefined>): string | undefined {
  if (!headers[SESSION_HEADER]) return "vibe-agent: the request carries no OpenCode session id, so it is refused"
  if (!parseKind(headers[KIND_HEADER])) {
    return "vibe-agent: the request carries no valid request kind, so it is refused"
  }
  if (!headers[AGENT_HEADER]) return "vibe-agent: the request carries no agent binding, so it is refused"
  return undefined
}

/**
 * The model options this provider reads, out of `providerOptions["vibe-agent"]`:
 * `thinking` is the model variant OpenCode selected (`Model.VariantID` with
 * `settings: { thinking }`) and `mode` is the approval policy of §4.4, so both
 * are settable per OMO agent through OpenCode's model options.
 */
export function providerOptions(value: unknown): { thinking?: string; mode?: string } {
  if (!value || typeof value !== "object") return {}
  const record = value as Record<string, unknown>
  return {
    ...(typeof record.thinking === "string" && record.thinking.length > 0 ? { thinking: record.thinking } : {}),
    ...(typeof record.mode === "string" && record.mode.length > 0 ? { mode: record.mode } : {}),
  }
}

class StreamController {
  cancelled = false
  task: Promise<void> = Promise.resolve()
}

function finishQuietly(): LanguageModelV3StreamPart {
  return {
    type: "finish",
    finishReason: { unified: "error", raw: "refused" },
    usage: {
      inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: undefined, text: undefined, reasoning: undefined },
    },
  }
}
