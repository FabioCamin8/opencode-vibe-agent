// A scripted fake ACP agent for the mocked tests (SPEC §12).
//
// It speaks ACP JSON-RPC over stdio for the parts this plugin uses, and it makes
// *real* MCP streamable-HTTP `tools/call` requests to the bridge URL it received
// in `session/new`, so the tests exercise the real bridge over 127.0.0.1.
// Nothing here talks to a model or leaves the loopback interface.
//
// Usage: bun test/fake/agent.ts <script.json> <log.jsonl> <stateDir>
//
// Script shape (all fields optional):
//   {
//     "models": [{ "id": "m1", "name": "Model 1", "thinking": ["low","high"] }],
//     "initialModels": ["m1"],        // advertised before the first model write
//     "defaultModel": "m1",
//     "turns": [[ step, ... ], ...],  // one program per session/prompt, in order
//     "onLoad": [ step, ... ],
//     "processes": [{ "turns": [...], "onLoad": [...] }]   // per spawned process
//   }

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { connect as netConnect } from "node:net"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"

interface ScriptModel {
  readonly id: string
  readonly name?: string
  readonly thinking?: string[]
}

interface Step {
  afterMs?: number
  text?: string
  thought?: string
  announce?: { id: string; tool: string; input?: unknown; status?: string; title?: string }
  settle?: { id: string; status?: string; text?: string; error?: string }
  usage?: Record<string, unknown>
  call?: { remote: string; args?: unknown; as?: string; loseAfterMs?: number }
  permission?: {
    id?: string
    tool?: string
    title?: string
    /** Overrides the advertised options, e.g. to omit every reject option. */
    options?: Array<{ optionId: string; name?: string; kind?: string }>
  }
  raw?: { method: string; params?: unknown; as?: string }
  parallel?: Step[]
  stop?: string
  exit?: number
}

interface Process {
  readonly turns?: Step[][]
  readonly onLoad?: Step[]
  /** Delay before the `initialize` answer, to hold a starting client. */
  readonly stallInitializeMs?: number
  /** Delay before the `session/load` answer, to hold a fallback. */
  readonly stallLoadMs?: number
  /** Answer `session/load` with an error instead of a session. */
  readonly failLoad?: boolean
}

interface Script extends Process {
  readonly models?: ScriptModel[]
  readonly initialModels?: string[]
  readonly defaultModel?: string
  readonly processes?: Process[]
}

const [scriptPath, logPath, stateDir] = process.argv.slice(2)
if (!scriptPath || !logPath || !stateDir) {
  process.stderr.write("usage: agent.ts <script.json> <log.jsonl> <stateDir>\n")
  process.exit(2)
}

const config = JSON.parse(readFileSync(scriptPath!, "utf8")) as Script
const statePath = join(stateDir, "state.json")
const state = existsSync(statePath) ? (JSON.parse(readFileSync(statePath!, "utf8")) as { processes?: number }) : {}
const processIndex = state.processes ?? 0
writeFileSync(statePath!, JSON.stringify({ processes: processIndex + 1 }))
const script: Process = config.processes?.[processIndex] ?? config

const models: ScriptModel[] = config.models?.length
  ? config.models
  : [{ id: "test-model", name: "Test Model", thinking: ["low", "high"] }]

let currentModel = config.defaultModel ?? models[0]!.id
let currentThinking = models[0]!.thinking?.[0]
let catalogLoaded = false

function log(entry: Record<string, unknown>) {
  appendFileSync(logPath!, JSON.stringify({ t: Date.now(), process: processIndex, ...entry }) + "\n")
}

// ---------------------------------------------------------------- ACP wire

let nextRequestId = 1
const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
const results: Record<string, unknown> = {}
let cancelled = false
let mcp: { url: string; headers: Array<{ name: string; value: string }> } | undefined
let prompts = 0

function send(message: Record<string, unknown>) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")
}

function notify(method: string, params: unknown) {
  send({ method, params })
}

const inflight = new Set<AbortController>()

function requestClient(method: string, params: unknown): Promise<unknown> {
  const id = nextRequestId++
  send({ id, method, params })
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id)
      reject(new Error(`${method} timed out`))
    }, 5000)
    timer.unref?.()
    waiting.set(id, {
      resolve: (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      reject: (error) => {
        clearTimeout(timer)
        reject(error)
      },
    })
  })
}

function update(payload: Record<string, unknown>, sessionId: string) {
  notify("session/update", { sessionId, update: payload })
}

function configOptions() {
  const model = models.find((candidate) => candidate.id === currentModel) ?? models[0]!
  const thinking = model.thinking ?? []
  const visible = catalogLoaded
    ? models
    : models.filter((candidate) => (config.initialModels ?? []).includes(candidate.id))
  const options: unknown[] = [
    {
      type: "select",
      id: "model",
      name: "Model",
      currentValue: currentModel,
      options: (visible.length > 0 ? visible : models).map((candidate) => ({
        value: candidate.id,
        name: candidate.name ?? candidate.id,
      })),
    },
  ]
  if (thinking.length > 0) {
    options.push({
      type: "select",
      id: "thinking",
      name: "Thinking",
      currentValue: currentThinking ?? thinking[0],
      options: thinking.map((level) => ({ value: level, name: level })),
    })
  }
  return options
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

// ---------------------------------------------------------------- MCP calls

async function call(step: NonNullable<Step["call"]>): Promise<void> {
  if (!mcp) {
    log({ ev: "call-without-server", step })
    return
  }
  if (step.loseAfterMs !== undefined) {
    await lose(step, step.loseAfterMs)
    return
  }
  const client = new Client({ name: "fake-vibe", version: "0.0.0" }, { capabilities: {} })
  const transport = new StreamableHTTPClientTransport(new URL(mcp.url), {
    requestInit: { headers: Object.fromEntries(mcp.headers.map((header) => [header.name, header.value])) },
  })
  const controller = new AbortController()
  inflight.add(controller)
  try {
    await client.connect(transport)
    log({ ev: "call", as: step.as, remote: step.remote, args: step.args ?? {} })
    const result = await client.callTool(
      { name: step.remote, arguments: (step.args ?? {}) as Record<string, unknown> },
      undefined,
      { signal: controller.signal },
    )
    if (step.as) results[step.as] = result
    log({ ev: "result", as: step.as, isError: (result as { isError?: boolean }).isError === true, result })
  } catch (error) {
    log({ ev: "lost", as: step.as, error: String(error) })
  } finally {
    inflight.delete(controller)
    await client.close().catch(() => {})
  }
}

// Abandonment the way a real client does it: the MCP request is written, then
// the connection is destroyed before any answer is read (Vibe's 60 s timeout).
function lose(step: NonNullable<Step["call"]>, afterMs: number): Promise<void> {
  const url = new URL(mcp!.url)
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: step.remote, arguments: step.args ?? {} },
  })
  const headers = [
    `POST ${url.pathname} HTTP/1.1`,
    `Host: ${url.host}`,
    "Content-Type: application/json",
    "Accept: application/json, text/event-stream",
    `Content-Length: ${Buffer.byteLength(body)}`,
    ...mcp!.headers.map((header) => `${header.name}: ${header.value}`),
    "Connection: keep-alive",
    "",
    body,
  ].join("\r\n")
  return new Promise<void>((resolve) => {
    const socket = netConnect(Number(url.port), url.hostname, () => {
      socket.write(headers)
      log({ ev: "call", as: step.as, remote: step.remote, args: step.args ?? {} })
      socket.on("data", (chunk) => log({ ev: "raw-answer", as: step.as, chunk: String(chunk).slice(0, 300) }))
      const timer = setTimeout(() => {
        log({ ev: "lost", as: step.as, reason: "connection closed before a result" })
        socket.destroy()
        resolve()
      }, afterMs)
      timer.unref?.()
      socket.on("error", () => {
        clearTimeout(timer)
        log({ ev: "lost", as: step.as, reason: "socket error" })
        resolve()
      })
    })
  })
}

// ------------------------------------------------------------- turn runner

async function runSteps(steps: readonly Step[], sessionId: string): Promise<string> {
  for (const step of steps) {
    if (cancelled) return "cancelled"
    if (step.afterMs !== undefined) await delay(step.afterMs)
    if (step.exit !== undefined) {
      log({ ev: "exit", code: step.exit })
      process.exit(step.exit)
    }
    if (step.parallel) {
      await Promise.all(step.parallel.map((inner) => runSteps([inner], sessionId)))
      continue
    }
    if (step.text !== undefined) {
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: step.text } }, sessionId)
      continue
    }
    if (step.thought !== undefined) {
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: step.thought } }, sessionId)
      continue
    }
    if (step.announce) {
      const announcement = step.announce
      update(
        {
          sessionUpdate: "tool_call",
          toolCallId: announcement.id,
          title: announcement.title ?? announcement.tool,
          kind: "other",
          status: announcement.status ?? "in_progress",
          rawInput: announcement.input ?? {},
          _meta: { tool_name: announcement.tool, effect_kind: "tool" },
        },
        sessionId,
      )
      continue
    }
    if (step.settle) {
      const settled = step.settle
      update(
        {
          sessionUpdate: "tool_call_update",
          toolCallId: settled.id,
          status: settled.status ?? "failed",
          content: settled.text ? [{ type: "content", content: { type: "text", text: settled.text } }] : [],
          ...(settled.error ? { error: { code: settled.error, message: settled.text ?? settled.error } } : {}),
        },
        sessionId,
      )
      continue
    }
    if (step.usage) {
      // `size` is required by the ACP schema; a real agent always sends it.
      update({ sessionUpdate: "usage_update", size: 200_000, ...step.usage }, sessionId)
      continue
    }
    if (step.call) {
      await call(step.call)
      continue
    }
    if (step.permission) {
      const params = {
        sessionId,
        toolCall: {
          toolCallId: step.permission.id ?? "effect-permission",
          title: step.permission.title ?? step.permission.tool ?? "unknown",
          _meta: { tool_name: step.permission.tool ?? "mcp_opencode.unknown" },
        },
        options: step.permission.options ?? [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "allow_always", name: "Allow for session", kind: "allow_always" },
          { optionId: "reject_once", name: "Deny", kind: "reject_once" },
        ],
      }
      try {
        const answer = await requestClient("session/request_permission", params)
        log({ ev: "permission-answer", tool: params.toolCall._meta.tool_name, answer })
      } catch (error) {
        log({ ev: "permission-error", tool: params.toolCall._meta.tool_name, error: String(error) })
      }
      continue
    }
    if (step.raw) {
      try {
        const answer = await requestClient(step.raw.method, step.raw.params ?? {})
        if (step.raw.as) results[step.raw.as] = answer
        log({ ev: "raw-answer", method: step.raw.method, answer })
      } catch (error) {
        log({ ev: "raw-error", method: step.raw.method, error: String(error) })
      }
      continue
    }
    if (step.stop !== undefined) return step.stop
  }
  return "end_turn"
}

const queue: Step[][] = [...(script.turns ?? [])]
function shiftTurn(): Step[] {
  return queue.shift() ?? []
}

// ------------------------------------------------------------------ main

async function handleLine(line: string) {
  let message: Record<string, unknown>
  try {
    message = JSON.parse(line) as Record<string, unknown>
  } catch {
    return
  }
  const method = message.method as string | undefined
  const id = message.id as number | undefined
  const params = (message.params ?? {}) as Record<string, unknown>

  if (method === undefined && id !== undefined) {
    const waiter = waiting.get(id)
    if (waiter) {
      waiting.delete(id)
      if (message.error) waiter.reject(new Error(JSON.stringify(message.error)))
      else waiter.resolve(message.result)
    }
    return
  }
  log({ ev: "recv", method, ...(method === "session/prompt" ? { prompt: params.prompt } : {}) })

  switch (method) {
    case "initialize":
      const stallInitialize = script.stallInitializeMs ?? config.stallInitializeMs
      if (stallInitialize) await delay(stallInitialize)
      send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true, audio: false, embeddedContext: true },
            sessionCapabilities: { list: {}, fork: {}, close: {} },
          },
          authMethods: [],
          agentInfo: { name: "fake-vibe", version: "0.0.0" },
        },
      })
      return
    case "session/new": {
      const servers = (params.mcpServers ?? []) as Array<{
        url: string
        headers: Array<{ name: string; value: string }>
      }>
      mcp = servers[0] ? { url: servers[0].url, headers: servers[0].headers ?? [] } : undefined
      const sessionId = `sess-${processIndex}-${++prompts}`
      log({ ev: "session-new", sessionId, mcp: mcp?.url, headers: mcp?.headers })
      send({ id, result: { sessionId, configOptions: configOptions() } })
      update({ sessionUpdate: "usage_update", used: 0, size: 200000 }, sessionId)
      return
    }
    case "session/load": {
      const sessionId = String(params.sessionId ?? "sess-loaded")
      log({ ev: "session-load", sessionId })
      const stallLoad = script.stallLoadMs ?? config.stallLoadMs
      if (stallLoad) await delay(stallLoad)
      if (script.failLoad ?? config.failLoad) {
        send({ id, error: { code: -32000, message: "load unsupported" } })
        return
      }
      send({ id, result: { sessionId, configOptions: configOptions() } })
      if (script.onLoad) await runSteps(script.onLoad, sessionId)
      return
    }
    case "session/set_config_option": {
      const configId = String(params.configId)
      const value = String(params.value)
      if (configId === "model") {
        catalogLoaded = true
        currentModel = value
        currentThinking = models.find((model) => model.id === value)?.thinking?.[0]
      }
      if (configId === "thinking") currentThinking = value
      log({ ev: "config", configId, value })
      send({ id, result: { configOptions: configOptions() } })
      return
    }
    case "session/prompt": {
      const sessionId = String(params.sessionId)
      cancelled = false
      const stopReason = await runSteps(shiftTurn(), sessionId)
      log({ ev: "prompt-done", stopReason })
      send({ id, result: { stopReason, usage: { inputTokens: 11, outputTokens: 3, totalTokens: 14 } } })
      return
    }
    case "session/close": {
      // ACP close of a throwaway utility session.
      log({ ev: "session-close", sessionId: String(params.sessionId) })
      send({ id, result: {} })
      return
    }
    case "session/cancel": {
      cancelled = true
      log({ ev: "cancel" })
      // A cancelled turn drops its pending tool calls: Vibe never reads the
      // bridge's late "Cancelled by user." answer.
      for (const controller of inflight) controller.abort()
      return
    }
    default:
      if (id !== undefined) {
        send({ id, error: { code: -32601, message: `fake agent does not implement ${method}` } })
      }
  }
}

async function main() {
  process.stdin.setEncoding("utf8")
  let buffer = ""
  for await (const chunk of process.stdin) {
    buffer += chunk as string
    let index = buffer.indexOf("\n")
    while (index >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line) void handleLine(line)
      index = buffer.indexOf("\n")
    }
  }
  log({ ev: "stdin-eof" })
  process.exit(0)
}

void main()
