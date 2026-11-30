// The private host-tool bridge: a short-lived stdio MCP server that Vibe spawns
// because the plugin declares it in `session/new` / `session/load` `mcpServers`.
//
// It exposes exactly the opt-in `hostTools` allowlist under the tools' real
// native names and schemas (transcribed verbatim from OpenCode 2.4.3
// `packages/core/src/tool/plugin/subagent.ts`), so Vibe's model calls them like
// any other tool. A `tools/call` is NEVER answered here: it is parked and sent
// to the plugin over a local pipe (argv `--socket`, authenticated by the
// generation token in argv `--token`, never in env), which makes OpenCode
// execute the real native tool canonically and sends the correlated result
// back. Denials and refusals come back as an MCP *result* with `isError: true`
// — never a JSON-RPC error, which Vibe would flatten into an indistinguishable
// `mcp_transport_failed` and drop the text.
//
// Frames on the plugin pipe are newline-delimited JSON:
//   bridge -> plugin: { kind: "hello", token, session, pid }
//                     { kind: "call", rpcId, tool, input }
//                     { kind: "cancel", rpcId }        (Vibe's notifications/cancelled)
//   plugin -> bridge: { kind: "result", rpcId, ok, isError?, content: [{ type: "text", text }] }
//                     (only an explicit `ok: true` is a success: a frame that omits
//                      `ok`, or carries it as a non-boolean, is answered as a refusal)
//
// Usage: node bridge.mjs --socket=<pipe> --token=<generation> --session=<opencodeSessionID>

import net from "node:net"
import process from "node:process"

function arg(name) {
  const prefix = `--${name}=`
  for (const entry of process.argv.slice(2)) {
    if (entry.startsWith(prefix)) return entry.slice(prefix.length)
  }
  return undefined
}

const SOCKET = arg("socket")
const TOKEN = arg("token")
const SESSION = arg("session")

// ---- The exposed tools: OpenCode's real native definitions --------------------

// Verbatim from subagent.ts: `export const description = [...]` joined with "\n".
const SUBAGENT_DESCRIPTION = [
  "Spawns an agent in a child session to work on the specified task.",
  'Subagents always run in the background: the call returns immediately with a sessionID, and you receive a `<background-result kind="subagent">` message each time the child goes idle, including after later work.',
  "Keep working on non-overlapping tasks, or briefly tell the user what you launched and end your response. Do not sleep, poll, or proactively check on the child's progress.",
  "New child sessions start with fresh context, so include all relevant context and instructions when you don't pass a sessionID.",
  "Pass the returned sessionID to continue that specific child conversation. A follow-up to a running child joins its current run.",
].join("\n")

// Verbatim from `export const Input = Schema.Struct({...})`; each description is
// the field's `annotate({ description })`, and `required` the three non-optional
// keys. A Struct drops unknown keys, hence additionalProperties: false.
const SUBAGENT_TOOL = {
  name: "subagent",
  description: SUBAGENT_DESCRIPTION,
  inputSchema: {
    type: "object",
    properties: {
      agent: {
        type: "string",
        description:
          "The type of specialized agent to use for this task. If the user asks for a subagent by a name that is not one of the available subagents, they most likely mean a model: pick a suitable agent and pass the name through the model parameter instead.",
      },
      description: { type: "string", description: "A short 3-5 word label for the task, displayed to the user" },
      prompt: { type: "string", description: "The task for the subagent to perform" },
      model: {
        type: "string",
        description:
          'NEVER set this unless the user explicitly asks for a particular model or variant. It must be a chat model; image and decision models can\'t run subagents. The value is written as "providerID/modelID", or "providerID/modelID#variant" to include a variant. Do not guess the ID: look the model up with the models tool, filtering to your own provider first.',
      },
      sessionID: {
        type: "string",
        description: "Send a follow-up to an existing subagent, running or finished. Omit to start a new one.",
      },
    },
    required: ["agent", "description", "prompt"],
    additionalProperties: false,
  },
}

// The allowlist this build bridges. The plugin validates `hostTools` against
// the same closed set, so the two never drift: an unknown name is refused at
// activation, not here.
const TOOLS = new Map([[SUBAGENT_TOOL.name, SUBAGENT_TOOL]])

// ---- The plugin pipe -----------------------------------------------------------

let socket
let connected = false
const parked = new Map() // string rpcId -> true

const sendToPlugin = (frame) => {
  if (socket && connected) {
    try {
      socket.write(JSON.stringify(frame) + "\n")
    } catch {
      // The plugin is gone; the close handler answers every park.
    }
  }
}

const answerPark = (rpcId, result) => {
  const id = parked.get(rpcId)
  parked.delete(rpcId)
  if (id === undefined) return
  // Only an explicit `ok: true` is a success: a frame that omits `ok`, or carries
  // it as a non-boolean, is a refusal even when the peer also forgets `isError`, so
  // no non-conforming result can surface as a success-shaped MCP result.
  write({
    jsonrpc: "2.0",
    id,
    result: {
      content: result.content,
      ...(result.ok !== true || result.isError === true ? { isError: true } : {}),
    },
  })
}

if (SOCKET) {
  socket = net.connect(SOCKET)
  socket.setEncoding("utf8")
  let buffer = ""
  socket.on("connect", () => {
    connected = true
    sendToPlugin({ kind: "hello", token: TOKEN, session: SESSION, pid: process.pid })
  })
  socket.on("data", (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line.length === 0) continue
      let frame
      try {
        frame = JSON.parse(line)
      } catch {
        continue
      }
      if (frame?.kind === "result" && frame.rpcId !== undefined) answerPark(String(frame.rpcId), frame)
    }
  })
  const lost = () => {
    if (!connected) return
    connected = false
    // The plugin is gone: every parked call dies with it, and no caller is left
    // to receive a result, so each one is answered as a failed MCP result.
    for (const rpcId of [...parked.keys()]) {
      answerPark(rpcId, {
        content: [
          {
            type: "text",
            text: "vibe-agent: the plugin connection closed before the bridged call was answered, so it was abandoned and nothing may have run.",
          },
        ],
        isError: true,
      })
    }
  }
  socket.on("close", lost)
  socket.on("error", () => {})
} else {
  process.stderr.write("bridge: --socket is required\n")
}

// ---- stdio MCP (newline-delimited JSON-RPC 2.0) --------------------------------

const write = (body) => {
  process.stdout.write(JSON.stringify(body) + "\n")
}

async function handle(message) {
  if (message.id === undefined) {
    // A notification. Vibe's courtesy cancel for an abandoned call is forwarded
    // so the plugin can fail the park instead of waiting for a result.
    if (message.method === "notifications/cancelled") {
      const requestId = message.params?.requestId
      if (requestId !== undefined && parked.has(String(requestId))) sendToPlugin({ kind: "cancel", rpcId: String(requestId) })
    }
    return
  }
  const id = message.id
  switch (message.method) {
    case "initialize":
      return write({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: typeof message.params?.protocolVersion === "string" ? message.params.protocolVersion : "2025-06-18",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "opencode-host-bridge", version: "0.1.1" },
        },
      })
    case "ping":
      return write({ jsonrpc: "2.0", id, result: {} })
    case "tools/list":
      return write({ jsonrpc: "2.0", id, result: { tools: [...TOOLS.values()] } })
    case "tools/call": {
      const name = String(message.params?.name ?? "")
      const tool = TOOLS.get(name)
      if (tool === undefined) {
        // An unknown tool is a protocol error, not a refusal: it never carried a call.
        return write({ jsonrpc: "2.0", id, error: { code: -32602, message: `unknown tool: ${name}` } })
      }
      if (!connected) {
        // Fail closed: without the plugin there is nobody to execute the native
        // tool, so the call is refused as an MCP result, never a JSON-RPC error.
        return write({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: "vibe-agent: the bridge is not connected to the plugin, so the bridged call was refused and nothing ran." }],
            isError: true,
          },
        })
      }
      const rpcId = String(id)
      parked.set(rpcId, id)
      sendToPlugin({ kind: "call", rpcId, tool: name, input: message.params?.arguments ?? {} })
      return
    }
    default:
      return write({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${String(message.method)}` } })
  }
}

let stdinBuffer = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  stdinBuffer += chunk
  let index
  while ((index = stdinBuffer.indexOf("\n")) >= 0) {
    const line = stdinBuffer.slice(0, index).trim()
    stdinBuffer = stdinBuffer.slice(index + 1)
    if (line.length === 0) continue
    let message
    try {
      message = JSON.parse(line)
    } catch {
      continue
    }
    void handle(message)
  }
})

// EOF means Vibe closed the MCP connection: the plugin sees the pipe close and
// abandons every park, so nothing whose caller is gone can ever run.
process.stdin.on("end", () => {
  process.exit(0)
})
process.stdin.on("error", () => {})
