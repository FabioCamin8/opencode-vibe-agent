// Direct access to the bridge HTTP endpoint, the way a hostile or a real Vibe
// client would reach it (SPEC §7.2): a wrong token or route must never execute.

import { connect as netConnect } from "node:net"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"

export interface ToolOutcome {
  readonly isError: boolean
  readonly text: string
}

/** Calls one bridged tool over streamable HTTP and flattens its answer. */
export async function callTool(input: {
  url: string
  token: string
  name: string
  args?: Record<string, unknown>
}): Promise<ToolOutcome> {
  const client = new Client({ name: "test-host", version: "0.0.0" }, { capabilities: {} })
  const transport = new StreamableHTTPClientTransport(new URL(input.url), {
    requestInit: { headers: { Authorization: `Bearer ${input.token}` } },
  })
  try {
    await client.connect(transport)
    const result = (await client.callTool({
      name: input.name,
      arguments: input.args ?? {},
    })) as { isError?: boolean; content?: Array<{ text?: string }> }
    return {
      isError: result.isError === true,
      text: (result.content ?? []).map((item) => item.text ?? "").join(""),
    }
  } finally {
    await client.close().catch(() => {})
  }
}

/** Posts one JSON-RPC message and reports the HTTP status only. */
export async function status(input: { url: string; token?: string; body?: unknown }): Promise<number> {
  const response = await fetch(input.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(input.token === undefined ? {} : { authorization: `Bearer ${input.token}` }),
    },
    body: JSON.stringify(
      input.body ?? {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "test-host", version: "0.0.0" },
        },
      },
    ),
  })
  await response.text()
  return response.status
}

/**
 * One raw HTTP request with full control over `Host`, `Origin` and the
 * `Authorization` header. Bun's `fetch` cannot set some of those, and a real
 * hostile client is not limited to what `fetch` allows.
 */
export async function raw(input: {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
}): Promise<{ status: number; text: string }> {
  const url = new URL(input.url)
  const socket = await new Promise<import("node:net").Socket>((resolve, reject) => {
    const connection = netConnect(Number(url.port), url.hostname, () => resolve(connection))
    connection.once("error", reject)
  })
  const body = input.body ?? ""
  const headers = [
    `${input.method ?? "POST"} ${url.pathname} HTTP/1.1`,
    ...Object.entries(input.headers ?? { host: url.host }).map(([name, value]) => `${name}: ${value}`),
    "Accept: application/json, text/event-stream",
    "Content-Type: application/json",
    `Content-Length: ${Buffer.byteLength(body)}`,
    "Connection: close",
    "",
    body,
  ].join("\r\n")
  const answer = await new Promise<string>((resolve) => {
    let buffer = ""
    socket.on("data", (chunk) => {
      buffer += String(chunk)
    })
    socket.on("close", () => resolve(buffer))
    socket.on("error", () => resolve(buffer))
    socket.write(headers)
    const timer = setTimeout(() => {
      socket.destroy()
      resolve(buffer)
    }, 5_000)
    timer.unref?.()
  })
  const status = Number(answer.split("\r\n")[0]?.split(" ")[1] ?? 0)
  return { status, text: answer }
}
