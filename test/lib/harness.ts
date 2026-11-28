// Shared test harness: a scripted fake Vibe, a real bridge, and helpers to
// drive `doStream` without OpenCode.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type {
  LanguageModelV3FunctionTool,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import { Sessions } from "../../src/acp/sessions.ts"
import { VibeLanguageModel } from "../../src/model/language-model.ts"
import { make as makeRecords, type Storage } from "../../src/sync/record.ts"

import { KIND_HEADER, SESSION_HEADER } from "../../src/config.ts"

export const AGENT = join(import.meta.dir, "..", "fake", "agent.ts")

export interface LogEntry {
  readonly t: number
  readonly process: number
  readonly ev: string
  readonly [key: string]: unknown
}

export class MemoryStorage implements Storage {
  readonly values = new Map<string, unknown>()
  async get(key: string) {
    return this.values.get(key)
  }
  async set(key: string, value: unknown) {
    this.values.set(key, value)
  }
  async remove(key: string) {
    this.values.delete(key)
  }
  async scan(options: { prefix: string }) {
    return {
      entries: [...this.values.entries()]
        .filter(([key]) => key.startsWith(options.prefix))
        .map(([key, value]) => ({ key, value })),
    }
  }
}

export interface HarnessOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly drainTimeoutMs?: number
  readonly binary?: string
  /** Shared storage, so a second instance can see a previous one's record. */
  readonly storage?: MemoryStorage
  /**
   * Reuse an existing fake environment (script, log and per-process counter) so
   * a second plugin instance spawns the *next* scripted process.
   */
  readonly dir?: string
}

export interface Harness {
  readonly dir: string
  readonly homes: string
  readonly cwd: string
  readonly home: string
  readonly storage: MemoryStorage
  readonly sessions: Sessions
  /** Plugin log events, for asserting internal decisions. */
  events: Array<{ level: string; event: string; data?: Record<string, unknown> }>
  model(modelID?: string): VibeLanguageModel
  log(): LogEntry[]
  entries(event?: string): LogEntry[]
  prompts(): string[]
  /** Values currently registered for redaction: the live generations' bearers. */
  bearers(): string[]
  waitFor<T>(probe: () => T | undefined, timeoutMs?: number): Promise<T>
  /** The MCP endpoint the fake Vibe was told about in `session/new`. */
  bridge(): { url: string; token: string; generation: string } | undefined
  restart(): Promise<void>
  dispose(): Promise<void>
}

export function harness(script: unknown, options: HarnessOptions = {}): Harness {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "vibe-agent-test-"))
  const scriptPath = join(dir, "script.json")
  const logPath = join(dir, "fake.jsonl")
  if (options.dir === undefined) {
    writeFileSync(scriptPath, JSON.stringify(script), "utf8")
    writeFileSync(logPath, "", "utf8")
  }
  const homes = join(dir, "homes")
  const cwd = join(dir, "cwd")
  mkdirSync(cwd, { recursive: true })
  mkdirSync(join(dir, "user"), { recursive: true })
  const storage = options.storage ?? new MemoryStorage()
  const events: Array<{ level: string; event: string; data?: Record<string, unknown> }> = []
  const registered = new Set<string>()
  const pluginLog = Object.assign(
    (level: string, event: string, data?: Record<string, unknown>) => {
      events.push({ level, event, ...(data ? { data } : {}) })
    },
    {
      register: (secret: string) => {
        registered.add(secret)
      },
      unregister: (secret: string) => {
        registered.delete(secret)
      },
    },
  )
  const env: NodeJS.ProcessEnv = {
    ...(options.env ?? process.env),
    HOME: join(dir, "user"),
    USERPROFILE: join(dir, "user"),
    LOCALAPPDATA: join(dir, "user", "AppData", "Local"),
    VIBE_HOME: join(dir, "must-be-replaced"),
    VIBE_ENABLED_TOOLS: '["*"]',
    VIBE_BYPASS_TOOL_PERMISSIONS: "true",
  }
  const makeSessions = () =>
    new Sessions({
      binary: options.binary ?? process.execPath,
      args: [AGENT, scriptPath, logPath, dir],
      env,
      cwd,
      homesRoot: homes,
      records: makeRecords(storage),
      log: pluginLog,
      ...(options.drainTimeoutMs === undefined ? {} : { drainTimeoutMs: options.drainTimeoutMs }),
    })
  let sessions = makeSessions()

  const log = (): LogEntry[] => {
    const text = readFileSync(logPath, "utf8")
    return text
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as LogEntry)
  }

  return {
    dir,
    homes,
    cwd,
    home: join(homes, "never"),
    events,
    storage,
    get sessions() {
      return sessions
    },
    model: (modelID = "test-model") => new VibeLanguageModel(modelID, { sessions }),
    log,
    entries: (event?: string) => (event ? log().filter((entry) => entry.ev === event) : log()),
    prompts: () =>
      log()
        .filter((entry) => entry.ev === "recv" && entry.method === "session/prompt")
        .map((entry) => promptText(entry.prompt)),
    bearers: () => [...registered],
    bridge: () => {
      const entries = log().filter((entry) => entry.ev === "session-new")
      const last = entries[entries.length - 1]
      if (!last) return undefined
      const url = String(last.mcp ?? "")
      const headers = (last.headers ?? []) as Array<{ name: string; value: string }>
      const authorization = headers.find((header) => header.name.toLowerCase() === "authorization")
      return {
        url,
        token: String(authorization?.value ?? "").replace(/^Bearer /, ""),
        generation: url.split("/")[3] ?? "",
      }
    },
    waitFor: async <T,>(probe: () => T | undefined, timeoutMs = 5_000): Promise<T> => {
      const start = Date.now()
      for (;;) {
        const value = probe()
        if (value !== undefined) return value
        if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out")
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    },
    /** Simulates a plugin restart: a new plugin instance over the same storage. */
    restart: async () => {
      await sessions.dispose()
      sessions = makeSessions()
    },
    dispose: async () => {
      await sessions.dispose()
    },
  }
}

function promptText(prompt: unknown): string {
  if (!Array.isArray(prompt)) return ""
  return prompt
    .map((block) => (block as { text?: string }).text ?? "")
    .join("\n")
}

export function userPrompt(text: string): LanguageModelV3Prompt {
  return [{ role: "user", content: [{ type: "text", text }] }]
}

export function systemPrompt(system: string, text: string): LanguageModelV3Prompt {
  return [
    { role: "system", content: system },
    { role: "user", content: [{ type: "text", text }] },
  ]
}

export interface DriveOptions {
  readonly sessionID: string
  readonly prompt: LanguageModelV3Prompt
  readonly tools?: readonly LanguageModelV3FunctionTool[]
  readonly kind?: "primary" | "title" | "generate" | "compaction"
  readonly thinking?: string
  readonly signal?: AbortSignal
  readonly modelID?: string
}

/** Runs one `doStream` to completion and returns every part. */
export async function drive(harness: Harness, options: DriveOptions): Promise<LanguageModelV3StreamPart[]> {
  const model = harness.model(options.modelID ?? "test-model")
  const request = {
    prompt: options.prompt,
    ...(options.tools ? { tools: [...options.tools] } : {}),
    headers: {
      [KIND_HEADER]: options.kind ?? "primary",
      [SESSION_HEADER]: options.sessionID,
    },
    ...(options.thinking ? { providerOptions: { "vibe-agent": { thinking: options.thinking } } } : {}),
    ...(options.signal ? { abortSignal: options.signal } : {}),
  }
  const result = await model.doStream(request as unknown as Parameters<typeof model.doStream>[0])
  const parts: LanguageModelV3StreamPart[] = []
  const reader = result.stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) parts.push(value)
  }
  return parts
}

export interface LoopResult {
  /** Every step's parts, in order. */
  readonly steps: LanguageModelV3StreamPart[][]
  /** The prompt as OpenCode would have extended it. */
  readonly prompt: LanguageModelV3Prompt
}

/**
 * Drives steps like OpenCode does: while a step finishes with `tool-calls`,
 * answer each tool call and stream again. A frozen cohort may hold only the
 * invocations received at that instant, so a "parallel" round can span steps.
 */
export async function driveLoop(
  harness: Harness,
  options: DriveOptions,
  limit = 4,
): Promise<LoopResult> {
  const steps: LanguageModelV3StreamPart[][] = []
  let prompt = options.prompt
  for (let step = 0; step < limit; step++) {
    const parts = await drive(harness, { ...options, prompt })
    steps.push(parts)
    const done = finish(parts)
    if (done?.finishReason.unified !== "tool-calls") return { steps, prompt }
    for (const call of toolCalls(parts)) {
      prompt = withToolResult(prompt, { toolCallId: call.toolCallId, toolName: call.toolName, text: "ok" })
    }
  }
  throw new Error(`driveLoop exceeded ${limit} steps`)
}

export function tool(name: string, description = `${name} tool`): LanguageModelV3FunctionTool {
  return {
    type: "function",
    name,
    description,
    inputSchema: { type: "object", properties: { value: { type: "string" } }, additionalProperties: true },
  } as LanguageModelV3FunctionTool
}

export function parts<T extends string>(list: readonly LanguageModelV3StreamPart[], type: T) {
  return list.filter((part) => part.type === type) as Array<
    Extract<LanguageModelV3StreamPart, { type: T }>
  >
}

export function text(list: readonly LanguageModelV3StreamPart[]): string {
  return parts(list, "text-delta")
    .map((part) => part.delta)
    .join("")
}

export function toolCalls(list: readonly LanguageModelV3StreamPart[]) {
  return parts(list, "tool-call")
}

export function finish(list: readonly LanguageModelV3StreamPart[]) {
  return parts(list, "finish")[0]
}

/** Adds a tool result to an existing prompt, as OpenCode does between steps. */
export function withToolResult(
  prompt: LanguageModelV3Prompt,
  input: {
    toolCallId: string
    toolName: string
    text: string
    isError?: boolean
    aborted?: boolean
  },
): LanguageModelV3Prompt {
  return [
    ...prompt,
    {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: input.toolCallId, toolName: input.toolName, input: "{}" }],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: input.toolCallId,
          toolName: input.toolName,
          output: input.isError ? { type: "error-text", value: input.text } : { type: "text", value: input.text },
          providerOptions: {
            "vibe-agent": { toolError: input.isError === true, toolAborted: input.aborted === true },
          },
        },
      ],
    },
  ] as LanguageModelV3Prompt
}
