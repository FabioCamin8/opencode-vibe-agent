// The plugin side of the private host-tool bridge (ARCHITECTURE §4.6).
//
// One listener per plugin generation, on a local pipe whose name is random and
// carries no secret: a pipe name is listable, so anything it held would be
// public. Vibe spawns `bridge.mjs` for every session it opens with the
// descriptor `servers(sessionID)` builds, which passes the pipe path and the
// OpenCode session id in argv and the session's token in the environment of the
// entry. The token is an HMAC of that session id under this generation's own
// secret, so a connection can only speak for the session it was issued to; a
// connection that presents anything else is closed before it is bound. Every
// park remembers the transport it arrived on, so a closed transport fails
// exactly its own parks and nobody else's.
//
// The wire protocol is newline-delimited JSON (see `bridge.mjs`); this module
// owns only the transport and the descriptor, all decisions belong to
// `Sessions`. The handshake is what starts a session's tool list: once a
// connection has bound a session, the plugin writes the tools it advertises for
// that session back over the same pipe.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { createServer, type Server, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { BRIDGE_SERVER } from "../config.ts"

/**
 * The environment variable one session's bridge token travels in, inside the
 * `mcpServers` entry. Not argv: a process listing is public, and a local
 * process could read a token that identifies a session it does not own.
 */
export const BRIDGE_TOKEN_ENV = "VIBE_AGENT_BRIDGE_TOKEN"

/** How the bridge is run: a real JS runtime plus the shipped script. */
export interface BridgeOptions {
  /** `node` (or the test runtime) — the command Vibe spawns. */
  readonly binary: string
  /** Absolute path of `bridge.mjs`. */
  readonly script: string
}

/** One `tools/call` the bridge parked. */
export interface BridgeCall {
  readonly rpcId: string
  readonly tool: string
  readonly input: unknown
}

/** One tool a session advertises to Vibe: what the host passes, nothing more. */
export interface BridgeTool {
  readonly name: string
  readonly description?: string
  readonly inputSchema?: unknown
}

/** One content block of an MCP result: text, or an image Vibe can take. */
export type BridgeBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }

export type BridgeContent = ReadonlyArray<BridgeBlock>

/**
 * What the plugin answers a parked call with: an MCP result, never a JSON-RPC
 * error. `ok: false` must carry `isError: true` — the union makes a refusal that
 * omits it a compile error, so no reply site can write one as a success.
 */
export type BridgeResult =
  | { readonly ok: true; readonly content: BridgeContent }
  | { readonly ok: false; readonly isError: true; readonly content: BridgeContent }

/** The connection one bridge process holds to this plugin. */
export interface BridgeTransport {
  /** Answers one parked `tools/call` this transport carried. */
  readonly reply: (rpcId: string, result: BridgeResult) => void
  /** The tools this session advertises, sent once the connection has said hello. */
  readonly tools: (list: ReadonlyArray<BridgeTool>) => void
  /** Opaque identity, so a close fails only this transport's parks. */
  readonly id: object
}

export interface BridgeHandlers {
  /** The handshake bound a session: this is what it advertises to that bridge. */
  onHello(sessionID: string, transport: BridgeTransport): void
  onCall(sessionID: string, call: BridgeCall, transport: BridgeTransport): void
  onCancel(sessionID: string, rpcId: string): void
  onClose(transport: BridgeTransport): void
}

/** The `mcpServers` entry shape ACP carries on `session/new` and `session/load`. */
export interface McpServerEntry {
  readonly name: string
  readonly command: string
  readonly args: string[]
  readonly env: ReadonlyArray<{ readonly name: string; readonly value: string }>
}

export class Bridge {
  private server?: Server
  private readonly sockets = new Set<Socket>()
  private listening?: Promise<void>
  /**
   * This generation's key for the per-session tokens. It never leaves the
   * process: what a bridge child receives is an HMAC of one session id under it.
   */
  private readonly secret = randomBytes(32)
  /** The endpoint's own name, random per generation and independent of the secret. */
  private readonly name = randomBytes(8).toString("hex")

  constructor(
    readonly options: BridgeOptions,
    private readonly handlers: BridgeHandlers,
  ) {}

  /** The pipe path: a named pipe on Windows, a unix socket elsewhere. */
  get path(): string {
    return process.platform === "win32"
      ? `\\\\.\\pipe\\vibe-agent-bridge-${this.name}`
      : join(tmpdir(), `vibe-agent-bridge-${this.name}.sock`)
  }

  /**
   * The token one session's bridge presents: HMAC-SHA256 of its id under this
   * generation's secret. Two sessions never share one, and a connection that
   * names a session it has no token for cannot be bound to it.
   */
  tokenFor(sessionID: string): string {
    return createHmac("sha256", this.secret).update(sessionID).digest("hex")
  }

  /** Whether `presented` is the token issued to `sessionID`, compared in constant time. */
  private presents(presented: string, sessionID: string): boolean {
    const expected = this.tokenFor(sessionID)
    if (presented.length !== expected.length) return false
    return timingSafeEqual(Buffer.from(presented, "utf8"), Buffer.from(expected, "utf8"))
  }

  /**
   * The wire prefix Vibe gives this server's tools: `mcp_<sanitised name>.`.
   * Vibe sanitises the server name (non-alphanumerics become `_`), which the
   * permission relay matches against the announced tool name.
   */
  get prefix(): string {
    return `mcp_${BRIDGE_SERVER.replaceAll(/[^A-Za-z0-9_]/g, "_")}.`
  }

  /**
   * The descriptor Vibe spawns for one OpenCode session. The session id is in
   * argv, so every park that arrives over the spawned bridge binds to the
   * session that opened it — never to a "newest" one. The endpoint name is
   * random per generation and in argv as well, so a reloaded plugin always gets
   * a fresh spawn instead of a cached descriptor; the token is not in argv but
   * in the entry's environment, where a process listing cannot read it.
   */
  servers(sessionID: string): McpServerEntry[] {
    return [
      {
        name: BRIDGE_SERVER,
        command: this.options.binary,
        args: [this.options.script, `--socket=${this.path}`, `--session=${sessionID}`],
        env: [{ name: BRIDGE_TOKEN_ENV, value: this.tokenFor(sessionID) }],
      },
    ]
  }

  /** Binds the listener; a failure rejects and fails activation loudly. */
  start(): Promise<void> {
    this.listening ??= new Promise<void>((resolve, reject) => {
      const server = createServer((socket) => this.accept(socket))
      server.once("error", reject)
      server.listen(this.path, () => {
        server.removeListener("error", reject)
        resolve()
      })
      this.server = server
    })
    return this.listening
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket)
    const transport: BridgeTransport = {
      id: socket,
      tools: (list) => {
        try {
          socket.write(JSON.stringify({ kind: "tools", tools: list }) + "\n")
        } catch {
          // Already closed; the handshake answers an empty list and no park is involved.
        }
      },
      reply: (rpcId, result) => {
        try {
          socket.write(
            JSON.stringify({
              kind: "result",
              rpcId,
              ok: result.ok,
              // The union guarantees ok:false carries isError:true, so the wire
              // never holds a refusal a peer could read as a success.
              ...(result.ok ? {} : { isError: true }),
              content: result.content,
            }) + "\n",
          )
        } catch {
          // Already closed; the close handler fails the parks.
        }
      },
    }
    let sessionID: string | undefined
    let buffer = ""
    socket.setEncoding("utf8")
    socket.on("data", (chunk) => {
      buffer += chunk
      let index
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line.length === 0) continue
        let frame: Record<string, unknown>
        try {
          frame = JSON.parse(line) as Record<string, unknown>
        } catch {
          continue
        }
        if (frame.kind === "hello") {
          // The token is bound to the session it names: one issued for another
          // session, or for none, closes the connection before it binds. Both values
          // arrive as JSON, and only a string can carry an issued token, so the
          // comparison runs on their text form: anything else simply fails to match.
          const named = frame.session === undefined || frame.session === null ? "" : String(frame.session)
          const presented = frame.token === undefined || frame.token === null ? "" : String(frame.token)
          if (named.length === 0 || !this.presents(presented, named)) {
            socket.destroy()
            return
          }
          sessionID = named
          this.handlers.onHello(named, transport)
          continue
        }
        // A frame before `hello` has no session to bind a call to, so it is
        // dropped — fail-closed, never guessed onto another session.
        if (sessionID === undefined) continue
        if (frame.kind === "call" && frame.rpcId !== undefined) {
          this.handlers.onCall(
            sessionID,
            {
              rpcId: String(frame.rpcId),
              tool: typeof frame.tool === "string" ? frame.tool : "",
              input: frame.input,
            },
            transport,
          )
          continue
        }
        if (frame.kind === "cancel" && frame.rpcId !== undefined) {
          this.handlers.onCancel(sessionID, String(frame.rpcId))
        }
      }
    })
    const close = () => {
      if (!this.sockets.delete(socket)) return
      this.handlers.onClose(transport)
    }
    socket.on("close", close)
    socket.on("error", () => {})
  }

  /** Closes every connection and the listener. */
  async stop(): Promise<void> {
    const sockets = [...this.sockets]
    this.sockets.clear()
    for (const socket of sockets) {
      try {
        socket.destroy()
      } catch {
        // Already gone.
      }
    }
    const server = this.server
    this.server = undefined
    if (server === undefined) return
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}
