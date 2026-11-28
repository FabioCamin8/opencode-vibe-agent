// The ACP client: one `vibe-acp` child, one ACP connection (SPEC §3, §9.8).
//
// Thin on purpose. It knows how to start a contained child, speak the four ACP
// methods this worker uses plus Vibe's `identity/read` and `account/read`
// extensions, and answer `session/request_permission` through a callback the turn
// owns. It decides nothing: no tool is enabled here, no permission is granted
// here, and no capability is advertised that would let Vibe act through the
// client (no fs, no terminal, no elicitation).
//
// The client identity is honest: Vibe reports it upstream, so it is never spoofed.

import type { ChildProcess } from "node:child_process"
import { client as acpClient, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk"
import { CLIENT_INFO } from "../config.ts"
import { Tail, sanitize } from "../redact.ts"
import { spawn, stop, type SpawnSeam } from "../runtime/process.ts"

export interface SessionUpdateNotification {
  readonly sessionId: string
  readonly update: Record<string, unknown> & { sessionUpdate?: string }
}

/** What the client tells Vibe about one permission request. */
export type PermissionAnswer = { readonly optionId: string } | "cancelled"

export interface AcpClientInput {
  readonly binary: string
  readonly args?: readonly string[]
  readonly cwd: string
  readonly env: Record<string, string>
  readonly onUpdate: (notification: SessionUpdateNotification) => void
  /** Every `session/request_permission`; the answer is an option id or a cancel. */
  readonly onPermission: (params: PermissionRequest) => Promise<PermissionAnswer>
  readonly seam?: SpawnSeam
}

/** The parts of `session/request_permission` this worker reads. */
export interface PermissionRequest {
  readonly sessionId: string
  readonly toolCall: {
    readonly toolCallId?: string
    readonly title?: string
    readonly kind?: string
    readonly rawInput?: unknown
    readonly _meta?: Record<string, unknown>
  }
  readonly options: ReadonlyArray<{ readonly optionId?: string; readonly kind?: string; readonly name?: string }>
}

export class AuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AuthError"
  }
}

interface Connection {
  readonly agent: {
    request<Response = unknown, Params = unknown>(method: string, params?: Params): Promise<Response>
    notify<Params = unknown>(method: string, params?: Params): Promise<void>
  }
  close(error?: unknown): void
  readonly closed: Promise<void>
}

export class AcpClient {
  private ending = false
  private readonly errors = new Tail()
  /** Set synchronously by `start`, before the first request can be awaited. */
  private connection!: Connection

  private constructor(private readonly child: ChildProcess) {}

  /**
   * Starts the child and connects. The child is already contained when this
   * returns, so the caller can await a handshake without owning the fence: a
   * fence closes this client, which ends the child.
   */
  static start(input: AcpClientInput): AcpClient {
    const spawned = spawn(
      {
        binary: input.binary,
        ...(input.args ? { args: input.args } : {}),
        cwd: input.cwd,
        env: input.env,
      },
      input.seam ?? {},
    )
    const child = spawned.child
    const client = new AcpClient(child)
    child.stdin?.on("error", () => {})
    child.stderr?.on("data", (chunk: Buffer) => client.errors.push(chunk.toString("utf8")))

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
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        child.stdin?.write(chunk)
      },
      close() {
        child.stdin?.end()
      },
    })

    const app = acpClient({ name: CLIENT_INFO.name })
      .onRequest("session/request_permission", async ({ params }) => {
        const answer = await input.onPermission(params as unknown as PermissionRequest)
        if (answer === "cancelled") return { outcome: { outcome: "cancelled" as const } }
        return { outcome: { outcome: "selected" as const, optionId: answer.optionId } }
      })
      .onNotification("session/update", ({ params }) => {
        input.onUpdate(params as unknown as SessionUpdateNotification)
      })

    client.connection = app.connect(ndJsonStream(writable, readable)) as unknown as Connection
    void client.connection.closed.then(() => {
      client.ending = true
    })
    child.once("exit", () => {
      client.ending = true
      client.connection.close(new Error("vibe-acp exited"))
    })
    return client
  }

  get ended(): boolean {
    return this.ending || this.child.exitCode !== null
  }

  get pid(): number | undefined {
    return this.child.pid
  }

  /** The retained stderr tail, sanitised; part of every user-facing error. */
  stderr(cap = 400): string {
    return this.errors.read(cap)
  }

  async initialize(): Promise<void> {
    await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      // No fs, no terminal, no elicitation: Vibe reaches the workspace only
      // through its own contained tools, each approved by OpenCode.
      clientCapabilities: {},
      clientInfo: CLIENT_INFO,
    })
  }

  async newSession(cwd: string): Promise<NewSessionResponse> {
    // No MCP servers: Vibe MCP is unsupported in v0.1.0, and an MCP server is a
    // process Vibe starts before any approval exists.
    return this.request("session/new", { cwd, mcpServers: [] })
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<SetConfigResponse> {
    return this.request("session/set_config_option", { sessionId, configId, value })
  }

  async prompt(sessionId: string, content: ReadonlyArray<Record<string, unknown>>): Promise<PromptResponse> {
    return this.request("session/prompt", { sessionId, prompt: content })
  }

  /** `identity/read`: the official extension, called before the first prompt. */
  async readIdentity(sessionId: string): Promise<Record<string, unknown>> {
    return this.request("identity/read", { sessionId })
  }

  /** `account/read`: the official extension, called before the first prompt. */
  async readAccount(sessionId: string): Promise<Record<string, unknown>> {
    return this.request("account/read", { sessionId })
  }

  async cancel(sessionId: string): Promise<void> {
    if (!sessionId) return
    try {
      await this.connection.agent.notify("session/cancel", { sessionId })
    } catch {
      // A cancelled turn is already being torn down; a failed notice changes
      // nothing about the teardown that follows.
    }
  }

  /** Closes the connection and the child's whole tree. Bounded by `stop`. */
  async close(): Promise<{ confirmed: boolean; note?: string }> {
    this.ending = true
    try {
      this.connection.close()
    } catch {
      // Already closed.
    }
    return stop(this.child)
  }

  private async request<Response = unknown, Params = unknown>(method: string, params: Params): Promise<Response> {
    try {
      return await this.connection.agent.request<Response, Params>(method, params)
    } catch (error) {
      throw translate(method, error, this.stderr())
    }
  }
}

export interface NewSessionResponse {
  readonly sessionId: string
  readonly configOptions?: ReadonlyArray<ConfigOption> | null
  readonly _meta?: Record<string, unknown> | null
}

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

/**
 * Every failure that reaches the user carries the method, a sanitised message and
 * (for setup problems) the one action that fixes it. Raw child output stays in the
 * bounded tail and never becomes the message itself.
 */
export function translate(method: string, error: unknown, stderr = ""): Error {
  const value = error as { code?: number; message?: string; data?: unknown }
  const text = sanitize(value?.message ?? error, 600)
  if (/missing api key|not signed in|unauthorized|credential/i.test(text)) {
    return new AuthError(
      `Mistral Vibe is not signed in (${text}). Run the official setup once, then retry: ` +
        "`vibe --setup` (or `vibe` and /login). The worker never reads or copies credentials.",
    )
  }
  const suffix = text.length === 0 ? "" : `: ${text}`
  const detail = stderr.length === 0 ? "" : ` [stderr: ${stderr}]`
  const wrapped = new Error(sanitize(`vibe-acp ${method} failed${suffix}${detail}`, 1_200))
  if (value?.code !== undefined) Object.assign(wrapped, { code: value.code, data: value.data })
  return wrapped
}
