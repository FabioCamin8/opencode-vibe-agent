// The ACP client: one `vibe-acp` child, one ACP connection (SPEC §3, §5).
//
// The honest client identity is `opencode-vibe-agent`, and the client advertises
// no fs, no terminal and no elicitation capability: Vibe can only reach the host
// through the bridge MCP server.

import type { ChildProcess } from "node:child_process"
import { client as acpClient, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk"
import { CLIENT_INFO, MCP_SERVER } from "../config.ts"
import type { Log } from "../log.ts"
import { spawn, stop } from "../runtime/process.ts"

export interface HttpHeader {
  readonly name: string
  readonly value: string
}

export interface SessionUpdateNotification {
  readonly sessionId: string
  readonly update: Record<string, unknown> & { sessionUpdate?: string }
}

export interface PermissionToolCall {
  readonly toolCallId?: string
  readonly title?: string
  readonly _meta?: { tool_name?: unknown } & Record<string, unknown>
}

export type PermissionDecision = "allow_once" | "reject_once"

export interface AcpClientInput {
  readonly binary: string
  readonly args?: readonly string[]
  readonly cwd: string
  readonly env: Record<string, string>
  readonly log: Log
  readonly onUpdate: (notification: SessionUpdateNotification) => void
  /** Decides the answer for each `session/request_permission`. */
  readonly permission: (toolCall: PermissionToolCall) => PermissionDecision
}

export class AuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AuthError"
  }
}

export class AcpClient {
  private closing = false
  private readonly pending = new Set<string>()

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

  static async start(input: AcpClientInput): Promise<AcpClient> {
    const child = spawn({
      binary: input.binary,
      ...(input.args ? { args: input.args } : {}),
      cwd: input.cwd,
      env: input.env,
    })
    child.stdin?.on("error", () => {})
    child.stderr?.on("data", (chunk: Buffer) => {
      input.log("warn", "vibe.stderr", { text: chunk.toString("utf8").trimEnd() })
    })

    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        child.stdout?.on("data", (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)))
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
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        child.stdin?.write(chunk)
      },
      close() {
        child.stdin?.end()
      },
    })

    const app = acpClient({ name: "opencode-vibe-agent" })
      .onRequest("session/request_permission", ({ params }) => {
        const toolCall = (params.toolCall ?? {}) as PermissionToolCall
        const decision = input.permission(toolCall)
        const options = params.options ?? []
        const byId = (id: string) => options.find((option) => option.optionId === id)
        const byKind = (kind: string) => options.find((option) => option.kind === kind)
        const chosen = decision === "allow_once" ? (byId("allow_once") ?? byKind("allow_once")) : (byId("reject_once") ?? byKind("reject_once"))
        input.log("info", "vibe.permission", {
          toolCallId: toolCall.toolCallId,
          toolName: toolCall._meta?.tool_name,
          decision,
          answered: chosen?.optionId,
        })
        if (!chosen) return { outcome: { outcome: "cancelled" as const } }
        return { outcome: { outcome: "selected" as const, optionId: chosen.optionId } }
      })
      .onNotification("session/update", ({ params }) => {
        input.onUpdate(params as unknown as SessionUpdateNotification)
      })

    const connection = app.connect(ndJsonStream(writable, readable))
    const client = new AcpClient(input, child, connection as AcpClient["connection"], child.pid)
    void connection.closed.then(() => {
      client.closing = true
    })
    child.once("exit", (code, signal) => {
      client.closing = true
      if (code !== 0 && code !== null) {
        input.log("warn", "vibe.exit", { code, signal })
      }
      connection.close(new Error(`vibe-acp exited with code ${code ?? "null"}`))
    })
    return client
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
    try {
      await this.connection.agent.notify("session/cancel", { sessionId })
    } catch (error) {
      this.input.log("warn", "vibe.cancel.failed", { error: String(error) })
    }
  }

  async close(): Promise<void> {
    this.closing = true
    try {
      this.connection.close()
    } catch {
      // Already closed.
    }
    await stop(this.child)
  }

  private get agent() {
    return this.connection.agent
  }

  private async request<Response = unknown, Params = unknown>(method: string, params: Params): Promise<Response> {
    try {
      this.pending.add(method)
      return await this.agent.request<Response, Params>(method, params)
    } catch (error) {
      throw translate(method, error)
    } finally {
      this.pending.delete(method)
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
  const message = value?.message ?? String(error)
  if (value?.code === -32000 && /missing api key/i.test(message)) {
    return new AuthError(
      `Mistral Vibe is not signed in (${message}). Run the official Vibe login once, then retry: ` +
        `\`vibe\` and use /login, or \`vibe-acp --setup\`.`,
    )
  }
  const wrapped = new Error(`vibe-acp ${method} failed: ${message}`)
  if (value?.code !== undefined) Object.assign(wrapped, { code: value.code, data: value.data })
  return wrapped
}
