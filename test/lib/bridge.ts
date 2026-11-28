// Direct access to the bridge HTTP endpoint, the way a hostile or a real Vibe
// client would reach it (SPEC §7.2): a wrong token or route must never execute.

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
