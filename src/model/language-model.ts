// `LanguageModelV3` for vibe-agent (SPEC §8–§10).
//
// Streaming only, like claude-agent: each `doStream` routes by request kind,
// drives one Vibe step through the session manager, and maps ACP events to AI
// SDK stream parts.

import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FunctionTool,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
} from "@ai-sdk/provider"
import { KIND_HEADER, PROVIDER_ID, SESSION_HEADER, parseKind } from "../config.ts"
import type { RunRequest, Sessions } from "../acp/sessions.ts"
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
    throw new Error("vibe-agent models only support streaming")
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    const abort = new AbortController()
    const signal = options.abortSignal ? AbortSignal.any([abort.signal, options.abortSignal]) : abort.signal
    const headers = options.headers ?? {}
    const kind = parseKind(headers[KIND_HEADER]) ?? "primary"
    const sessionID = headers[SESSION_HEADER]
    const thinking = readThinking(options.providerOptions?.[PROVIDER_ID])
    const tools =
      kind !== "primary" || options.toolChoice?.type === "none"
        ? []
        : (options.tools ?? []).filter((tool): tool is LanguageModelV3FunctionTool => tool.type === "function")
    const prompt = options.prompt as LanguageModelV3Prompt

    const controller = new StreamController()
    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (start) => {
        start.enqueue({ type: "stream-start", warnings: [] })
        const convert = converter()
        const request: RunRequest = {
          ...(sessionID === undefined ? {} : { sessionID }),
          kind,
          model: this.modelId,
          ...(thinking === undefined ? {} : { thinking }),
          prompt,
          tools,
          signal,
          emit: (event) => {
            if (controller.cancelled) return
            for (const part of convert(event)) start.enqueue(part)
          },
        }
        controller.task = this.dependencies.sessions.run(request).then(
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

class StreamController {
  cancelled = false
  task: Promise<void> = Promise.resolve()
}

function readThinking(providerOptions: unknown): string | undefined {
  if (!providerOptions || typeof providerOptions !== "object") return undefined
  const value = (providerOptions as Record<string, unknown>).thinking
  return typeof value === "string" && value.length > 0 ? value : undefined
}
