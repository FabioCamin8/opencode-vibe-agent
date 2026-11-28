// The bridge: a streamable-HTTP MCP server on 127.0.0.1, one per generation,
// with a per-generation route and bearer token (SPEC §7.2).
//
// Names (SPEC §7.1):
//   OpenCode name  `read`
//   MCP remote     `read` (identifier-safe, published raw, unique per generation)
//   Vibe display   `opencode_read` (config `[tools.opencode_read]`)
//   Vibe route     `mcp_opencode.read` (`_meta.tool_name`)

import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js"
import { GONE_TOOL_MESSAGE, TOOL_PREFIX, TOOL_ROUTE_PREFIX, mcpToolName, toolDisplayName } from "../config.ts"
import type { Log } from "../log.ts"
import type { Call, Interface as Table } from "./invocations.ts"

export interface PublishedTool {
  readonly opencode: string
  readonly remote: string
  readonly display: string
  readonly description?: string
  readonly inputSchema: unknown
}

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
        fetch: (request: Request) => Promise<Response> | Response
      }): BunServer
    }
  | undefined

function authorized(request: Request, token: string): boolean {
  const header = request.headers.get("authorization")
  if (header === null) return false
  const [scheme, value] = header.split(" ")
  return scheme?.toLowerCase() === "bearer" && value === token
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

export async function start(options: BridgeOptions): Promise<Bridge> {
  const published = publish(options.tools)
  const byRemote = new Map(published.map((tool) => [tool.remote, tool]))
  const route = `/${options.generation}/mcp`
  let closing = false
  if (Bun === undefined) throw new Error("vibe-agent: the bridge needs the Bun runtime")

  async function handle(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname
    // The generation route and token are the fence: anything else is refused
    // before a tool name or argument is looked at (SPEC §7.2).
    if (path !== route) return json(404, { error: "no such bridge route" })
    if (!authorized(request, options.token)) return json(401, { error: "unauthorized" })
    if (closing || !options.table.isLive(options.generation)) {
      return json(401, { error: "this Vibe generation is no longer accepting tool calls" })
    }
    if (request.method !== "POST") return json(405, { error: "method not allowed" })

    let body: unknown
    try {
      body = await request.json()
    } catch {
      body = undefined
    }

    let call: Call | undefined
    let answered = false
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
      if (!call || answered) return
      options.log("warn", "bridge.request.lost", { generation: options.generation, id: call.id })
      call.lost()
    })
    await server.connect(transport)
    const response = await transport.handleRequest(request, { parsedBody: body })
    answered = true
    void transport.close().catch(() => {})
    void server.close().catch(() => {})
    return response
  }

  const http = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handle })
  const port = http.port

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

/** Vibe's display name for a remote tool, used for `[tools.<display>]`. */
export function displayOf(remote: string): string {
  return toolDisplayName(remote)
}

/** Vibe's route for a remote tool, seen in `_meta.tool_name`. */
export function routeOf(remote: string): string {
  return `${TOOL_ROUTE_PREFIX}${remote}`
}

export { TOOL_PREFIX }
