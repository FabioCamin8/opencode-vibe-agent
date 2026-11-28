// The ACP client: one `vibe-acp` child, one ACP connection (SPEC §3, §5).
//
// The honest client identity is `opencode-vibe-agent`, and the client advertises
// no fs, no terminal and no elicitation capability: Vibe can only reach the host
// through the bridge MCP server.
//
// Every `session/request_permission` is refused. Bridged tools are pre-approved
// by the generated config, so any request means the effective policy differs
// from the generated one and nothing may be authorized from here (SPEC §5,
// Paladin M1). OpenCode keeps the real authorization decision.

import type { ChildProcess } from "node:child_process"
import { client as acpClient, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk"
import { CLIENT_INFO, MCP_SERVER } from "../config.ts"
import { redact, type Log } from "../log.ts"
import { spawn, stop } from "../runtime/process.ts"

export interface HttpHeader {
  readonly name: string
  readonly value: string
}

export interface SessionUpdateNotification {
  readonly sessionId: string
  readonly update: Record<string, unknown> & { sessionUpdate?: string }
}

export interface AcpClientInput {
  readonly binary: string
  readonly args?: readonly string[]
  readonly cwd: string
  readonly env: Record<string, string>
  readonly log: Log
  /** The setup that owns the child; teardown is per setup. */
  readonly owner?: string
  readonly onUpdate: (notification: SessionUpdateNotification) => void
  /** Vibe's `_session/retrying` (quota/rate-limit evidence), surfaced verbatim. */
  readonly onRetry?: (params: unknown) => void
}

export class AuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AuthError"
  }
}

export class AcpClient {
  private closing = false
  /** Writes that reached the child's stdin; the honest "accepted" signal. */
  private writes = 0
  private readonly writeWaiters = new Set<() => void>()
  private readonly endWaiters = new Set<() => void>()

  private constructor(
    private readonly input: AcpClientInput,
    private readonly child: ChildProcess,
    private readonly connection: {
      readonly agent: {
        request<Response = unknown, Params = unknown>(method: string, params?: Params): Promise<Response>
        notify<Params = unknown>(method: string, params?: Params): Promise<void>
      }
      close(error?: unknown): void
      readonly closed: Promise<void>
    },
    readonly pid: number | undefined,
  ) {}

  /**
   * Starts the child and connects. Synchronous on purpose: the caller owns the
   * child handle before its first await, so a fence can stop a client that is
   * still handshaking instead of waiting for it (Oracle re-check 1 #6).
   */
  static start(input: AcpClientInput): AcpClient {
    const child = spawn({
      binary: input.binary,
      ...(input.args ? { args: input.args } : {}),
      cwd: input.cwd,
      env: input.env,
      ...(input.owner === undefined ? {} : { owner: input.owner }),
    })
    child.stdin?.on("error", () => {})
    // Child diagnostics are opaque text. They are capped and redacted so a
    // credential or context the child prints is not copied into plugin storage
    // (Paladin M4).
    child.stderr?.on("data", (chunk: Buffer) => {
      input.log("warn", "vibe.stderr", { text: redact(chunk.toString("utf8"), 2_000).trimEnd() })
    })

    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        child.stdout?.on("data", (chunk: Buffer) => {
          try {
            controller.enqueue(new Uint8Array(chunk))
          } catch {
            // The stream was already closed by a fence or an exit.
          }
        })
        child.stdout?.on("end", () => {
          try {
            controller.close()
          } catch {
            // Already closed.
          }
        })
        child.stdout?.on("error", (error) => {
          try {
            controller.error(error)
          } catch {
            // Already closed.
          }
        })
      },
    })
    let wrote = () => {}
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        wrote()
        child.stdin?.write(chunk)
      },
      close() {
        child.stdin?.end()
      },
    })

    const app = acpClient({ name: "opencode-vibe-agent" })
      .onRequest("session/request_permission", ({ params }) => {
        const toolCall = (params.toolCall ?? {}) as {
          toolCallId?: string
          title?: string
          _meta?: { tool_name?: unknown }
        }
        const options = params.options ?? []
        // Selection is by semantic kind only, and only when it is unambiguous:
        // an option id that merely contains "reject" is not a rejection option
        // (Oracle re-check 1 #9).
        const reject = options.filter((option) => option.kind === "reject_once")
        const chosen = reject.length === 1 ? reject[0] : undefined
        input.log("warn", "vibe.permission.rejected", {
          toolCallId: toolCall.toolCallId,
          toolName: toolCall._meta?.tool_name,
          title: toolCall.title,
          sessionId: params.sessionId,
          answered: chosen?.optionId,
          candidates: reject.length,
        })
        // Only the unique reject-once option, or a cancel. Nothing else is ever
        // selected for Vibe (SPEC §5).
        if (!chosen) return { outcome: { outcome: "cancelled" as const } }
        return { outcome: { outcome: "selected" as const, optionId: chosen.optionId } }
      })
      .onNotification("session/update", ({ params }) => {
        input.onUpdate(params as unknown as SessionUpdateNotification)
      })
      .onNotification("*", ({ method, params }) => {
        // ACP has no typed binding for Vibe's private notifications. They never
        // decide execution; they are recorded so quota/retry evidence survives.
        if (method === "session/update") return
        input.onRetry?.({ method, params })
      })

    const connection = app.connect(ndJsonStream(writable, readable))
    const client = new AcpClient(input, child, connection as AcpClient["connection"], child.pid)
    wrote = () => client.signalWrite()
    void connection.closed.then(() => {
      client.closing = true
      client.signalEnd()
    })
    child.once("exit", (code, signal) => {
      client.closing = true
      client.signalEnd()
      if (code !== 0 && code !== null) {
        input.log("warn", "vibe.exit", { code, signal })
      }
      connection.close(new Error(`vibe-acp exited with code ${code ?? "null"}`))
    })
    return client
  }

  private signalWrite() {
    this.writes++
    for (const waiter of [...this.writeWaiters]) waiter()
    this.writeWaiters.clear()
  }

  private signalEnd() {
    for (const waiter of [...this.endWaiters]) waiter()
    this.endWaiters.clear()
  }

  /**
   * Resolves `true` once a JSON-RPC message reaches the child's stdin, `false`
   * when the connection ends first. This is what "the request was accepted"
   * can honestly mean here: the host handed it over, not that Vibe answered.
   */
  nextWrite(): Promise<boolean> {
    if (this.ended) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      const done = (value: boolean) => {
        this.writeWaiters.delete(onWrite)
        this.endWaiters.delete(onEnd)
        resolve(value)
      }
      const onWrite = () => done(true)
      const onEnd = () => done(false)
      this.writeWaiters.add(onWrite)
      this.endWaiters.add(onEnd)
    })
  }

  get ended(): boolean {
    return this.closing || this.child.exitCode !== null
  }

  async initialize(): Promise<void> {
    await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      // No fs, no terminal, no elicitation: Vibe cannot touch the workspace
      // except through the bridge.
      clientCapabilities: {},
      clientInfo: CLIENT_INFO,
    })
  }

  async newSession(params: {
    cwd: string
    mcpServers: ReadonlyArray<{ type: "http"; name: string; url: string; headers: HttpHeader[] }>
  }): Promise<NewSessionResponse> {
    return this.request("session/new", { cwd: params.cwd, mcpServers: params.mcpServers })
  }

  async loadSession(params: {
    sessionId: string
    cwd: string
    mcpServers: ReadonlyArray<{ type: "http"; name: string; url: string; headers: HttpHeader[] }>
  }): Promise<LoadSessionResponse> {
    return this.request("session/load", params)
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<SetConfigResponse> {
    return this.request("session/set_config_option", { sessionId, configId, value })
  }

  async prompt(sessionId: string, content: ReadonlyArray<Record<string, unknown>>): Promise<PromptResponse> {
    return this.request("session/prompt", { sessionId, prompt: content })
  }

  async cancel(sessionId: string): Promise<void> {
    if (!sessionId) return
    try {
      await this.connection.agent.notify("session/cancel", { sessionId })
    } catch (error) {
      this.input.log("warn", "vibe.cancel.failed", { error: String(error) })
    }
  }

  /** Releases a throwaway session so a long plugin lifetime does not accumulate them. */
  async closeSession(sessionId: string): Promise<void> {
    if (!sessionId) return
    try {
      await this.connection.agent.request("session/close", { sessionId })
    } catch (error) {
      this.input.log("debug", "vibe.session.close.failed", { sessionId, error: String(error) })
    }
  }

  async close(): Promise<{ confirmed: boolean; note?: string }> {
    this.closing = true
    try {
      this.connection.close()
    } catch {
      // Already closed.
    }
    return stop(this.child)
  }

  private get agent() {
    return this.connection.agent
  }

  private async request<Response = unknown, Params = unknown>(method: string, params: Params): Promise<Response> {
    try {
      return await this.agent.request<Response, Params>(method, params)
    } catch (error) {
      throw translate(method, error)
    }
  }

  /** The bridge MCP server entry passed to `session/new`. */
  static mcpServer(url: string, headers: ReadonlyArray<HttpHeader>) {
    return { type: "http" as const, name: MCP_SERVER, url, headers: [...headers] }
  }
}

export interface NewSessionResponse {
  readonly sessionId: string
  readonly configOptions?: ReadonlyArray<ConfigOption> | null
  readonly _meta?: Record<string, unknown> | null
}

export interface LoadSessionResponse extends NewSessionResponse {}

export interface SetConfigResponse {
  readonly configOptions?: ReadonlyArray<ConfigOption> | null
}

export interface PromptResponse {
  readonly stopReason?: string
  readonly usage?: unknown
  readonly _meta?: Record<string, unknown> | null
}

export interface ConfigOption {
  readonly id?: string
  readonly type?: string
  readonly currentValue?: unknown
  readonly options?: ReadonlyArray<{ readonly value?: string; readonly name?: string }>
}

function translate(method: string, error: unknown): Error {
  const value = error as { code?: number; message?: string; data?: unknown }
  const text = value?.message ?? String(error)
  if (value?.code === -32000 && /missing api key/i.test(text)) {
    return new AuthError(
      `Mistral Vibe is not signed in (${text}). Run the official Vibe login once, then retry: ` +
        `\`vibe\` and use /login, or \`vibe-acp --setup\`.`,
    )
  }
  const wrapped = new Error(`vibe-acp ${method} failed: ${text}`)
  if (value?.code !== undefined) Object.assign(wrapped, { code: value.code, data: value.data })
  return wrapped
}
