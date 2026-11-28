// `LanguageModelV3` for vibe-agent (SPEC §3, §9.6).
//
// Streaming only, like claude-agent. Each `doStream` validates the request's
// ingress binding — session, kind, agent and the per-request correlation id, all
// carried as provider-scoped headers and all bound by the plugin's `model.request`
// hook — and runs one turn. The id is consumed: exactly one request reads one
// binding, so overlapping requests on a session cannot swap theirs. A request
// without a valid binding fails closed: no child is started.

import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
} from "@ai-sdk/provider"
import { AGENT_HEADER, KIND_HEADER, PROVIDER_ID, REQUEST_HEADER, SESSION_HEADER, parseKind } from "../config.ts"
import type { RunInput, TurnBinding, Turns } from "../acp/turn.ts"
import { make as converter } from "./convert.ts"

/**
 * What the plugin bound for a session, or why it refused to bind one. The binding
 * itself is a value: the model hands *this* object to the turn it starts, so a
 * later request for the same session cannot change an active turn's binding.
 */
export type Binding =
  | { readonly kind: "bound"; readonly binding: TurnBinding }
  | { readonly kind: "refused"; readonly reason: string }

/**
 * One recorded handoff, under the correlation id the hook generated for it. The
 * session is kept beside the binding so a deleted session can drop the handoffs
 * the model never consumed.
 */
export interface Pending {
  readonly sessionID: string
  readonly binding: Binding
}

export interface Dependencies {
  readonly turns: Turns
  /**
   * The handoff recorded for exactly this request id, deleted as it is read.
   * `undefined` means the id was never recorded or was already consumed.
   */
  readonly consume: (request: string) => Pending | undefined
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
    const request = this.admit(headers, readThinking(options.providerOptions?.[PROVIDER_ID]))

    const controller = new StreamController()
    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (start) => {
        if (request.kind === "refused") {
          start.enqueue({ type: "error", error: new Error(request.reason) })
          start.enqueue(finishQuietly())
          start.close()
          return
        }
        start.enqueue({ type: "stream-start", warnings: [] })
        const convert = converter()
        const input: RunInput = {
          binding: request.binding,
          model: this.modelId,
          ...(request.thinking === undefined ? {} : { thinking: request.thinking }),
          prompt: options.prompt,
          signal,
          emit: (event) => {
            if (controller.cancelled) return
            for (const part of convert(event)) start.enqueue(part)
          },
        }
        controller.task = this.dependencies.turns.run(input).then(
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

  /** Every header and the binding must agree, or the request is refused. */
  private admit(headers: Record<string, string | undefined>, thinking: string | undefined): Admitted | Refused {
    const sessionID = headers[SESSION_HEADER]
    if (!sessionID) return { kind: "refused", reason: "vibe-agent: the request carries no OpenCode session id" }
    const sessionKind = parseKind(headers[KIND_HEADER])
    if (!sessionKind) {
      return { kind: "refused", reason: "vibe-agent: the request carries no valid request kind, so it is refused" }
    }
    const agent = headers[AGENT_HEADER]
    if (!agent) {
      return { kind: "refused", reason: "vibe-agent: the request carries no agent binding, so it is refused" }
    }
    const request = headers[REQUEST_HEADER]
    if (!request) {
      return {
        kind: "refused",
        reason: "vibe-agent: the request carries no correlation id, so it is refused",
      }
    }
    const pending = this.dependencies.consume(request)
    if (!pending) {
      return {
        kind: "refused",
        reason:
          "vibe-agent: the request has no binding — its correlation id was never recorded or was already " +
          "consumed — so it is refused",
      }
    }
    if (pending.sessionID !== sessionID) {
      return {
        kind: "refused",
        reason: "vibe-agent: the bound request belongs to another OpenCode session, so it is refused",
      }
    }
    const binding = pending.binding
    if (binding.kind === "refused") return { kind: "refused", reason: binding.reason }
    const pinned = binding.binding
    if (pinned.sessionID !== sessionID || pinned.provider !== PROVIDER_ID) {
      return {
        kind: "refused",
        reason: "vibe-agent: the bound request does not belong to this session and provider, so it is refused",
      }
    }
    if (pinned.kind !== sessionKind) {
      return {
        kind: "refused",
        reason: `vibe-agent: the request is a ${sessionKind} request but the session is bound as ${pinned.kind}, so it is refused`,
      }
    }
    if (pinned.agent !== agent) {
      return {
        kind: "refused",
        reason: `vibe-agent: the request names agent ${agent} but the session is bound to ${pinned.agent}, so it is refused`,
      }
    }
    return { kind: "bound", binding: pinned, thinking }
  }
}

type Admitted = {
  readonly kind: "bound"
  readonly binding: TurnBinding
  readonly thinking: string | undefined
}
type Refused = { readonly kind: "refused"; readonly reason: string }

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

/** The thinking level is a model variant, passed as a provider option. */
export function readThinking(providerOptions: unknown): string | undefined {
  if (!providerOptions || typeof providerOptions !== "object") return undefined
  const value = (providerOptions as Record<string, unknown>).thinking
  return typeof value === "string" && value.length > 0 ? value : undefined
}
