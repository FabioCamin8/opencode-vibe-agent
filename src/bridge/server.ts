// The bridge: a streamable-HTTP MCP server on 127.0.0.1, one per generation,
// with a per-generation route and bearer token (SPEC §7.2).
//
// Names (SPEC §7.1):
//   OpenCode name  `read`
//   MCP remote     `read` (identifier-safe, published raw, unique per generation)
//   Vibe display   `opencode_read` (config `[tools.opencode_read]`)
//   Vibe route     `mcp_opencode.read` (`_meta.tool_name`)
//
// Admission is checked before the body is read: route, exactly one bearer
// credential (constant-time), loopback `Host`, no browser `Origin`, then the
// generation's own state. A request with no bytes out yet must not be cut by a
// server-side deadline, so Bun's idle timeout is disabled explicitly and the
// real disconnect signal is the fence (Oracle review 4, Blocker 1; Paladin L1).
//
// The body ceiling is enforced on the streamed bytes, not on a declared length:
// a chunked upload cannot grow the buffer past the ceiling (Oracle re-check 1
// #10). A response is `prepared` when it is returned to the runtime and `handed`
// when its body has been fully read out; neither claims delivery (#8).

import { timingSafeEqual } from "node:crypto"
import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js"
import { GONE_TOOL_MESSAGE, mcpToolName, toolDisplayName } from "../config.ts"
import type { Log } from "../log.ts"
import type { Call, Interface as Table } from "./invocations.ts"

export interface PublishedTool {
  readonly opencode: string
  readonly remote: string
  readonly display: string
  readonly description?: string
  readonly inputSchema: unknown
}

/** Largest accepted JSON-RPC body. A security ceiling, not a concurrency cap. */
export const MAX_BODY_BYTES = 16 * 1024 * 1024

/**
 * Allocates one collision-free remote name per OpenCode tool. A sanitized form
 * of the OpenCode name is used when it is unique; otherwise `t<N>`.
 */
export function publish(tools: readonly LanguageModelV3FunctionTool[]): PublishedTool[] {
  const published: PublishedTool[] = []
  const used = new Set<string>()
  for (const tool of tools) {
    let remote = mcpToolName(tool.name)
    if (used.has(remote)) {
      let index = published.length + 1
      while (used.has(`t${index}`)) index++
      remote = `t${index}`
    }
    used.add(remote)
    published.push({
      opencode: tool.name,
      remote,
      display: toolDisplayName(remote),
      ...(tool.description === undefined ? {} : { description: tool.description }),
      inputSchema: tool.inputSchema,
    })
  }
  return published
}

export interface BridgeOptions {
  readonly generation: string
  readonly token: string
  readonly tools: readonly LanguageModelV3FunctionTool[]
  readonly table: Table
  readonly log: Log
}

export interface Bridge {
  readonly url: string
  readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>
  readonly tools: readonly PublishedTool[]
  readonly port: number
  close(): Promise<void>
}

/** The slice of `Bun.serve` this bridge needs; the runtime is Bun (SPEC §3). */
interface BunServer {
  readonly port: number
  stop(closeActiveConnections?: boolean): void
}
declare const Bun:
  | {
      serve(options: {
        port: number
        hostname: string
        idleTimeout?: number
        fetch: (request: Request) => Promise<Response> | Response
      }): BunServer
    }
  | undefined

/** Exactly one `Bearer <credential>`, compared in constant time. */
function authorized(request: Request, token: string): boolean {
  const header = request.headers.get("authorization")
  if (header === null) return false
  const parts = header.split(" ")
  if (parts.length !== 2) return false
  const [scheme, value] = parts as [string, string]
  if (scheme.toLowerCase() !== "bearer") return false
  const presented = Buffer.from(value, "utf8")
  const expected = Buffer.from(token, "utf8")
  if (presented.length !== expected.length) return false
  return timingSafeEqual(presented, expected)
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

/**
 * Reads the body as a stream, counting real bytes. A declared `content-length`
 * is a hint, never the measurement.
 */
async function readBody(
  request: Request,
): Promise<{ ok: true; text: string } | { ok: false }> {
  const body = request.body
  if (body === null) return { ok: true, text: "" }
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let total = 0
  let text = ""
  for (;;) {
    let chunk: { done: boolean; value?: Uint8Array }
    try {
      chunk = await reader.read()
    } catch {
      return { ok: false }
    }
    if (chunk.done || !chunk.value) break
    total += chunk.value.byteLength
    if (total > MAX_BODY_BYTES) {
      // Refuse at the ceiling instead of buffering the rest.
      await reader.cancel().catch(() => {})
      return { ok: false }
    }
    text += decoder.decode(chunk.value, { stream: true })
  }
  return { ok: true, text: text + decoder.decode() }
}

/**
 * Wraps a response so the table learns when its body was fully handed to the
 * runtime. A cancelled body means the peer never read the whole answer.
 */
function handoff(response: Response, on: { handed: () => void; lost: () => void }): Response {
  const body = response.body
  if (body === null) {
    on.handed()
    return response
  }
  const reader = body.getReader()
  let done = false
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let next: { done: boolean; value?: Uint8Array }
      try {
        next = await reader.read()
      } catch (error) {
        controller.error(error)
        on.lost()
        return
      }
      if (next.done || !next.value) {
        done = true
        controller.close()
        on.handed()
        return
      }
      controller.enqueue(next.value)
    },
    cancel(reason) {
      if (!done) on.lost()
      return reader.cancel(reason)
    },
  })
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}

export async function start(options: BridgeOptions): Promise<Bridge> {
  const published = publish(options.tools)
  const byRemote = new Map(published.map((tool) => [tool.remote, tool]))
  const route = `/${options.generation}/mcp`
  let closing = false
  let authority = ""
  if (Bun === undefined) throw new Error("vibe-agent: the bridge needs the Bun runtime")

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    // The generation route and token are the fence: anything else is refused
    // before a tool name or argument is looked at (SPEC §7.2).
    if (url.pathname !== route) return json(404, { error: "no such bridge route" })
    // A rebound hostname can reach a loopback listener; only the authority this
    // listener was started for is accepted (Paladin L1).
    if (authority !== "" && request.headers.get("host") !== authority) {
      return json(421, { error: "unexpected Host" })
    }
    // A browser origin is never a Vibe client, and CORS is not authentication.
    if (request.headers.get("origin") !== null) return json(403, { error: "origin not allowed" })
    if (!authorized(request, options.token)) return json(401, { error: "unauthorized" })
    if (closing || !options.table.isLive(options.generation)) {
      return json(401, { error: "this Vibe generation is no longer accepting tool calls" })
    }
    if (request.method !== "POST") return json(405, { error: "method not allowed" })

    const declared = Number(request.headers.get("content-length") ?? "0")
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      // Discard the rest of an oversized body so the peer receives the refusal
      // instead of a reset connection.
      await request.body?.cancel().catch(() => {})
      return json(413, { error: "request body too large" })
    }
    const read = await readBody(request)
    if (!read.ok) return json(413, { error: "request body too large" })
    const text = read.text
    let body: unknown
    try {
      body = JSON.parse(text) as unknown
    } catch {
      body = undefined
    }
    // A batch would need per-call loss tracking the transport does not give us,
    // so it is refused rather than half-accounted for (Paladin M2).
    if (Array.isArray(body)) return json(400, { error: "JSON-RPC batches are not supported" })

    // A signal that was already aborted before this handler ran is a loss with
    // no request to answer: nothing may be executed for it.
    let aborted = request.signal.aborted
    let call: Call | undefined
    let handed = false

    const server = new Server({ name: "opencode", version: "1.0.0" }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: published.map((tool) => ({
        name: tool.remote,
        ...(tool.description === undefined ? {} : { description: tool.description }),
        inputSchema: (tool.inputSchema ?? { type: "object", properties: {} }) as {
          type: "object"
          properties?: Record<string, object>
        },
      })),
    }))
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const name = request.params.name
      const tool = byRemote.get(name)
      if (!tool) {
        options.log("warn", "bridge.tool.unknown", { generation: options.generation, name })
        return { content: [{ type: "text", text: GONE_TOOL_MESSAGE }], isError: true }
      }
      if (aborted) {
        options.log("warn", "bridge.call.refused", { generation: options.generation, tool: tool.opencode })
        return { content: [{ type: "text", text: "The agent closed this tool call before the host ran it." }], isError: true }
      }
      const received = options.table.receive({
        generation: options.generation,
        tool: tool.opencode,
        input: request.params.arguments ?? {},
      })
      call = received
      options.log("debug", "bridge.call", {
        generation: options.generation,
        id: received.id,
        tool: tool.opencode,
      })
      return received.result as unknown as CallToolResult
    })

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    // A client that abandons the request aborts its signal; that is the only
    // reliable disconnect signal in the Bun runtime (SPEC §7.6).
    request.signal.addEventListener("abort", () => {
      aborted = true
      if (!call || handed) return
      options.log("warn", "bridge.request.lost", { generation: options.generation, id: call.id })
      call.lost()
    })
    await server.connect(transport)
    try {
      const response = await transport.handleRequest(request, { parsedBody: body })
      call?.prepared()
      if (!call) return response
      const current = call
      return handoff(response, {
        handed: () => {
          handed = true
          current.handed()
        },
        lost: () => {
          if (handed) return
          options.log("warn", "bridge.request.lost", { generation: options.generation, id: current.id })
          current.lost()
        },
      })
    } catch (error) {
      // The response never reached the peer: the same rule as a disconnect.
      if (!handed) call?.lost()
      throw error
    } finally {
      void transport.close().catch(() => {})
      void server.close().catch(() => {})
    }
  }

  const http = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: handle })
  const port = http.port
  authority = `127.0.0.1:${port}`

  return {
    url: `http://127.0.0.1:${port}${route}`,
    headers: [{ name: "Authorization", value: `Bearer ${options.token}` }],
    tools: published,
    port,
    async close() {
      closing = true
      http.stop(true)
    },
  }
}
