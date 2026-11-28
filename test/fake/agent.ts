// A scripted fake ACP agent for the worker tests (SPEC §9).
//
// It speaks ACP JSON-RPC over stdio for the methods this plugin uses, and it is
// deterministic: no model, no network. Every received method is appended to the
// log, and the child's environment is dumped once so a test can assert the exact
// policy the launcher pinned.
//
// Usage: bun test/fake/agent.ts <script.json> <log.jsonl> <stateDir>
//
// Script shape (all fields optional):
//   {
//     "models": [{ "id": "m1", "name": "Model 1", "thinking": ["low","high"] }],
//     "initialModels": ["m1"],        // advertised before the first model write
//     "identity": { "id": "user-1" }, // identity/read answer
//     "account": { "status": "ready", "plan": { "kind": "chat", ... }, "apiKey": null },
//     "accountByModel": { "m1": { ... } },  // account/read answer for the *current* model
//     "failIdentity": true,           // identity/read answers an error
//     "failAccount": true,            // account/read answers an error
//     "onCancel": "hang" | "answer",  // what a running prompt does when cancelled
//     "stallInitializeMs": 50,        // delay the handshake (fence during startup)
//     "turns": [[ step, ... ], ...]   // one step list per session/prompt, in order
//   }
//
// Step shape:
//   { "text": "..." } | { "thought": "..." }
//   { "call": { "id": "c1", "tool": "read_file", "input": { "filePath": "a", "offset": null, "limit": 2000 } } }
//   { "update": { "id": "c1", "status": "completed", "text": "ok" } }
//   { "usage": { "promptTokens": 10, "completionTokens": 2 } }
//   { "permission": { "id": "c1", "tool": "write_file", "options": [...] } }
//   { "permissions": [{ "id": "c1" }, { "id": "c2" }] }   // concurrent asks
//   { "backgroundPermission": { "id": "c1" } }  // ask, without waiting for the answer
//   { "failPrompt": "message" }      // answer the in-flight prompt with an error
//   { "afterMs": 20 } | { "stop": "cancelled" }

import { appendFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/** One `session/request_permission` the script asks for. */
interface Ask {
  readonly id?: string
  readonly tool?: string
  readonly options?: ReadonlyArray<{ readonly optionId: string; readonly kind?: string; readonly name?: string }>
}

interface Step {
  readonly text?: string
  readonly thought?: string
  readonly call?: { readonly id: string; readonly tool: string; readonly input?: unknown; readonly status?: string }
  readonly update?: {
    readonly id: string
    readonly status?: string
    readonly text?: string
    readonly error?: string
    readonly withInput?: { readonly tool: string; readonly input: unknown }
  }
  readonly usage?: Record<string, unknown>
  readonly permission?: Ask
  /** Several asks in flight at once, which is how a real turn overlaps them. */
  readonly permissions?: ReadonlyArray<Ask>
  /**
   * An ask that is *not* awaited, so the script can end the prompt while the
   * approval is still outstanding - the overlap the join has to survive.
   */
  readonly backgroundPermission?: Ask
  /** Answer the in-flight `session/prompt` with an error, mid-script. */
  readonly failPrompt?: string
  readonly afterMs?: number
  readonly stop?: string
}

interface Script {
  readonly models?: ReadonlyArray<{ readonly id: string; readonly name?: string; readonly thinking?: string[] }>
  readonly initialModels?: readonly string[]
  readonly identity?: Record<string, unknown>
  readonly account?: Record<string, unknown>
  /** The answer for the model currently selected, as the real runtime builds it. */
  readonly accountByModel?: Readonly<Record<string, Record<string, unknown>>>
  readonly failIdentity?: boolean
  readonly failAccount?: boolean
  readonly onCancel?: "hang" | "answer"
  /** `null` reports no usage at all, which must stay missing rather than zero. */
  readonly usage?: Record<string, number> | null
  readonly stallInitializeMs?: number
  readonly turns?: ReadonlyArray<ReadonlyArray<Step>>
}

const [scriptPath, logPath, stateDir] = process.argv.slice(2)
if (!scriptPath || !logPath || !stateDir) {
  process.stderr.write("usage: agent.ts <script.json> <log.jsonl> <stateDir>\n")
  process.exit(2)
}

const script = (await Bun.file(scriptPath).json()) as Script
writeFileSync(join(stateDir, "child-env.json"), JSON.stringify(process.env), "utf8")

const models = script.models?.length
  ? [...script.models]
  : [{ id: "test-model", name: "Test Model", thinking: ["low", "high"] }]
let currentModel = models[0]!.id
let currentThinking = models[0]!.thinking?.[0]
let catalogLoaded = false
let cancelled = false
const turns: Step[][] = (script.turns ?? []).map((steps) => [...steps])

function log(entry: Record<string, unknown>): void {
  appendFileSync(logPath!, JSON.stringify({ t: Date.now(), ...entry }) + "\n")
}

let nextId = 1
const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()

function send(message: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")
}

function notify(method: string, params: unknown): void {
  send({ method, params })
}

function update(payload: Record<string, unknown>, sessionId: string): void {
  notify("session/update", { sessionId, update: payload })
}

function requestClient(method: string, params: unknown): Promise<unknown> {
  const id = nextId++
  send({ id, method, params })
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id)
      reject(new Error(`${method} timed out`))
    }, 10_000)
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function configOptions(): unknown[] {
  const model = models.find((candidate) => candidate.id === currentModel) ?? models[0]!
  const visible = catalogLoaded
    ? models
    : models.filter((candidate) => (script.initialModels ?? []).includes(candidate.id))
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
  const thinking = model.thinking ?? []
  if (thinking.length > 0) {
    options.push({
      type: "select",
      id: "thinking",
      name: "Thinking",
      currentValue: currentThinking ?? thinking[0],
      options: thinking.map((level) => ({ value: level, name: level })),
    })
  }
  options.push({
    type: "select",
    id: "mode",
    name: "Mode",
    currentValue: "accept-edits",
    options: [
      { value: "ask", name: "Ask" },
      { value: "accept-edits", name: "Accept edits" },
    ],
  })
  return options
}

/** A prompt that is cancelled either answers cancelled or is only ended by a kill. */
async function runSteps(steps: ReadonlyArray<Step>, sessionId: string, promptId: number | undefined): Promise<string> {
  for (const step of steps) {
    if (cancelled && script.onCancel !== "hang") return "cancelled"
    if (step.afterMs !== undefined) await delay(step.afterMs)
    if (step.text !== undefined) {
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: step.text } }, sessionId)
      continue
    }
    if (step.thought !== undefined) {
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: step.thought } }, sessionId)
      continue
    }
    if (step.call) {
      const call = step.call
      update(
        {
          sessionUpdate: "tool_call",
          toolCallId: call.id,
          title: call.tool,
          kind: "other",
          status: call.status ?? "in_progress",
          rawInput: call.input ?? {},
          _meta: { tool_name: call.tool },
        },
        sessionId,
      )
      continue
    }
    if (step.update) {
      const change = step.update
      update(
        {
          sessionUpdate: "tool_call_update",
          toolCallId: change.id,
          status: change.status ?? "in_progress",
          ...(change.withInput
            ? {
                toolCallId: change.id,
                rawInput: change.withInput.input,
                _meta: { tool_name: change.withInput.tool },
              }
            : {}),
          ...(change.text === undefined && change.error === undefined
            ? {}
            : {
                content: [
                  { type: "content", content: { type: "text", text: change.text ?? change.error ?? "" } },
                ],
              }),
          ...(change.error === undefined ? {} : { rawOutput: { error: change.error } }),
        },
        sessionId,
      )
      continue
    }
    if (step.usage) {
      update({ sessionUpdate: "usage_update", used: 0, size: 200_000, _meta: step.usage }, sessionId)
      continue
    }
    if (step.permission) {
      await ask(step.permission, sessionId)
      continue
    }
    if (step.backgroundPermission) {
      // Deliberately not awaited: the ask must still be outstanding when the next
      // step ends the prompt, which is the overlap under test.
      void ask(step.backgroundPermission, sessionId)
      continue
    }
    if (step.failPrompt !== undefined) {
      // The prompt fails while an approval is pending, so the turn reaches its
      // finally with a fiber the fence is already joining.
      send({ id: promptId, error: { code: -32000, message: step.failPrompt } })
      continue
    }
    if (step.permissions) {
      // Concurrent asks: the client's answers must not be serialised away.
      await Promise.all(step.permissions.map((permission) => ask(permission, sessionId)))
      continue
    }
    if (step.stop !== undefined) return step.stop
  }
  return "end_turn"
}

/** One `session/request_permission`, answered or logged as failed. */
async function ask(permission: Ask, sessionId: string): Promise<void> {
  // Vibe sends the call id and nothing else; the client must have seen the
  // announcement to know what the request means.
  const params = {
    sessionId,
    toolCall: { toolCallId: permission.id ?? "call-1" },
    options: permission.options ?? [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "allow_always", name: "Allow for remainder of this session", kind: "allow_always" },
      { optionId: "allow_always_permanent", name: "Always allow", kind: "allow_always" },
      { optionId: "reject_once", name: "Deny", kind: "reject_once" },
    ],
  }
  try {
    const answer = (await requestClient("session/request_permission", params)) as {
      outcome?: { outcome?: string; optionId?: string }
    }
    log({ ev: "permission-answer", id: permission.id, answer })
  } catch (error) {
    log({ ev: "permission-error", id: permission.id, error: String(error) })
  }
}

async function handle(line: string): Promise<void> {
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
    if (!waiter) return
    waiting.delete(id)
    if (message.error) waiter.reject(new Error(JSON.stringify(message.error)))
    else waiter.resolve(message.result)
    return
  }

  switch (method) {
    case "initialize": {
      log({ ev: "recv", method, clientInfo: params.clientInfo, capabilities: params.clientCapabilities })
      if (script.stallInitializeMs) await delay(script.stallInitializeMs)
      send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { promptCapabilities: { image: false, audio: false, embeddedContext: false } },
          authMethods: [],
          agentInfo: { name: "fake-vibe", version: "0.0.0" },
        },
      })
      return
    }
    case "session/new": {
      cancelled = false
      log({ ev: "recv", method, cwd: params.cwd, mcpServers: params.mcpServers })
      const sessionId = `sess-${nextId++}`
      send({ id, result: { sessionId, configOptions: configOptions() } })
      return
    }
    case "session/set_config_option": {
      const configId = String(params.configId)
      const value = String(params.value)
      log({ ev: "config", configId, value })
      if (configId === "model") {
        catalogLoaded = true
        currentModel = value
        currentThinking = models.find((model) => model.id === value)?.thinking?.[0]
      }
      if (configId === "thinking") currentThinking = value
      if (configId === "mode") {
        log({ ev: "mode", value })
      }
      send({ id, result: { configOptions: configOptions() } })
      return
    }
    case "session/prompt": {
      cancelled = false
      log({ ev: "recv", method, prompt: params.prompt })
      const stopReason = await runSteps(turns.shift() ?? [], String(params.sessionId), id)
      if (script.onCancel === "hang") {
        // The fixture Vibe never answers and never exits: only the job kill ends
        // it, which is what the cancel and abort tests measure.
        log({ ev: "hang" })
        await new Promise<void>(() => {})
      }
      const usage =
        script.usage === null ? undefined : (script.usage ?? { inputTokens: 11, outputTokens: 3, totalTokens: 14 })
      send({ id, result: { stopReason, ...(usage === undefined ? {} : { usage }) } })
      return
    }
    case "session/cancel": {
      cancelled = true
      log({ ev: "cancel" })
      return
    }
    case "identity/read": {
      log({ ev: "recv", method, sessionId: params.sessionId })
      if (script.failIdentity) {
        send({ id, error: { code: -32000, message: "identity unavailable" } })
        return
      }
      send({ id, result: script.identity ?? { id: "user-1", email: "user@example.invalid", workspace: null, organization: null } })
      return
    }
    case "account/read": {
      log({ ev: "recv", method, sessionId: params.sessionId, model: currentModel })
      if (script.failAccount) {
        send({ id, error: { code: -32000, message: "account unavailable" } })
        return
      }
      // Vibe builds the view from the session's *active* model, so a per-model
      // answer is what a stale lookup would read from the previous selection.
      const byModel = script.accountByModel?.[currentModel]
      send({
        id,
        result: byModel ??
          script.account ?? {
            status: "ready",
            plan: { kind: "chat", name: "PRO", title: "Pro" },
            apiKey: null,
          },
      })
      return
    }
    default: {
      if (id !== undefined) send({ id, error: { code: -32601, message: `fake agent does not implement ${method}` } })
    }
  }
}

log({ ev: "start" })
let buffer = ""
process.stdin.setEncoding("utf8")
for await (const chunk of process.stdin) {
  buffer += chunk as string
  let index = buffer.indexOf("\n")
  while (index >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line) void handle(line)
    index = buffer.indexOf("\n")
  }
}
log({ ev: "stdin-eof" })
process.exit(0)
