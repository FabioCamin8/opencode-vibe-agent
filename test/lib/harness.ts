// The worker test harness: a scripted fake Vibe, a real contained child, and
// helpers to drive one turn without OpenCode.
//
// Everything is deterministic: the fake agent answers from its script, the
// permission assertion is a fake Effect, and no model or network is involved.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { Effect } from "effect"
import { Turns, type AdmissionStore, type RunInput, type TurnBinding } from "../../src/acp/turn.ts"
import type { Assert, AssertRequest } from "../../src/acp/permission.ts"
import { make as converter, type TurnEvent } from "../../src/model/convert.ts"
import { PROVIDER_ID, type SessionKind } from "../../src/config.ts"
import type { SpawnSeam } from "../../src/runtime/process.ts"

export const AGENT = join(import.meta.dir, "..", "fake", "agent.ts")

export interface LogEntry {
  readonly t: number
  readonly ev: string
  readonly [key: string]: unknown
}

export class MemoryStorage implements AdmissionStore {
  readonly values = new Map<string, unknown>()
  async get(key: string): Promise<unknown> {
    return this.values.get(key)
  }
  async set(key: string, value: unknown): Promise<void> {
    this.values.set(key, value)
  }
  async remove(key: string): Promise<void> {
    this.values.delete(key)
  }
}

/** What one assertion saw, so a test can inspect the exact host request. */
export interface Assertion {
  readonly input: AssertRequest
}

/** An assertion that allows, denies (typed failure) or is a plain rejection. */
export function allowing(seen: Assertion[] = []): Assert {
  return (input) =>
    Effect.sync(() => {
      seen.push({ input })
    })
}

export const denying: Assert = () => Effect.fail(new Error("denied by a rule"))
export const rejecting: Assert = () => Effect.die(new Error("the user rejected the request"))
export const hanging: Assert = () => Effect.never

export interface HarnessOptions {
  /** The assertion the turn runs; defaults to allow. */
  readonly assert?: Assert
  readonly env?: NodeJS.ProcessEnv
  /** A root other than the temporary one, for containment tests. */
  readonly root?: string
  readonly cwd?: string
  readonly storage?: MemoryStorage
  /** A containment factory, for the teardown cases. */
  readonly contain?: SpawnSeam["contain"]
}

export interface Harness {
  readonly dir: string
  readonly root: string
  readonly cwd: string
  readonly storage: MemoryStorage
  readonly turns: Turns
  readonly assertions: Assertion[]
  /** Turn decisions, as the plugin's diagnostic sink would record them. */
  readonly events: Array<{ event: string; data?: Record<string, unknown> }>
  log(): LogEntry[]
  entries(event: string): LogEntry[]
  /** The ACP prompt text of every `session/prompt` the fake received. */
  prompts(): string[]
  /** The environment the last child process actually received. */
  childEnv(): Record<string, string>
  drive(options: DriveOptions): Promise<LanguageModelV3StreamPart[]>
  /** Runs one turn and returns the parts it emitted, even when the turn throws. */
  settle(options: DriveOptions): Promise<Settled>
  dispose(): Promise<void>
}

export interface DriveOptions {
  readonly prompt: LanguageModelV3Prompt
  readonly sessionID?: string
  readonly kind?: SessionKind
  readonly agent?: string
  readonly location?: string
  readonly model?: string
  readonly thinking?: string
  readonly signal?: AbortSignal
}

export function harness(script: unknown, options: HarnessOptions = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), "vibe-worker-"))
  const scriptPath = join(dir, "script.json")
  const logPath = join(dir, "fake.jsonl")
  writeFileSync(scriptPath, JSON.stringify(script), "utf8")
  writeFileSync(logPath, "", "utf8")
  const root = options.root ?? join(dir, "data")
  const cwd = options.cwd ?? join(dir, "cwd")
  mkdirSync(root, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  const storage = options.storage ?? new MemoryStorage()
  const assertions: Assertion[] = []
  const events: Array<{ event: string; data?: Record<string, unknown> }> = []
  // A hostile inherited environment: the policy and the credential scrub must
  // survive it (G5, §9.8).
  const env: NodeJS.ProcessEnv = options.env ?? {
    ...process.env,
    VIBE_HOME: join(dir, "hostile-home"),
    VIBE_ENABLED_TOOLS: '["*"]',
    VIBE_TOOLS: '{"bash":{"permission":"always"}}',
    VIBE_BYPASS_TOOL_PERMISSIONS: "true",
    MISTRAL_API_KEY: "synthetic-not-a-real-key",
  }
  const turns = new Turns({
    launcher: {
      binary: process.execPath,
      args: [AGENT, scriptPath, logPath, dir],
      env,
      root,
      ...(options.contain === undefined ? {} : { seam: { contain: options.contain } }),
    },
    admission: storage,
    assert: options.assert ?? allowing(assertions),
    note: (event, data) => events.push(data === undefined ? { event } : { event, data }),
  })

  const log = (): LogEntry[] =>
    readFileSync(logPath, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as LogEntry)

  return {
    dir,
    root,
    cwd,
    storage,
    turns,
    assertions,
    events,
    log,
    entries: (event) => log().filter((entry) => entry.ev === event),
    prompts: () =>
      log()
        .filter((entry) => entry.ev === "recv" && entry.method === "session/prompt")
        .map((entry) => promptText(entry.prompt)),
    childEnv: () => {
      const path = join(dir, "child-env.json")
      return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, string>) : {}
    },
    drive: async (drive) => driveTurn(turns, { ...drive, location: drive.location ?? cwd }),
    settle: (drive) => settleTurn(turns, { ...drive, location: drive.location ?? cwd }),
    dispose: () => turns.dispose(),
  }
}

/** What one turn settled with: its stream parts and the error, if any. */
export interface Settled {
  readonly parts: LanguageModelV3StreamPart[]
  readonly error: unknown
}

/** Runs one turn and returns the stream parts the converter produced. */
export async function driveTurn(turns: Turns, options: DriveOptions): Promise<LanguageModelV3StreamPart[]> {
  const { parts, error } = await settleTurn(turns, options)
  if (error !== undefined) throw error
  return parts
}

/** Runs one turn without throwing, so a failed turn's stream can be inspected. */
export async function settleTurn(turns: Turns, options: DriveOptions): Promise<Settled> {
  const parts: LanguageModelV3StreamPart[] = []
  const convert = converter()
  const binding: TurnBinding = {
    sessionID: options.sessionID ?? "session-1",
    provider: PROVIDER_ID,
    kind: options.kind ?? "primary",
    agent: options.agent ?? "build",
    location: options.location ?? process.cwd(),
  }
  const input: RunInput = {
    binding,
    model: options.model ?? "test-model",
    ...(options.thinking === undefined ? {} : { thinking: options.thinking }),
    prompt: options.prompt,
    signal: options.signal ?? new AbortController().signal,
    emit: (event: TurnEvent) => {
      for (const part of convert(event)) parts.push(part)
    },
  }
  let error: unknown
  try {
    await turns.run(input)
  } catch (cause) {
    error = cause
  }
  return { parts, error }
}

function promptText(prompt: unknown): string {
  if (!Array.isArray(prompt)) return ""
  return prompt.map((block) => (block as { text?: string }).text ?? "").join("\n")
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

export function parts<T extends string>(list: readonly LanguageModelV3StreamPart[], type: T) {
  return list.filter((part) => part.type === type) as Array<Extract<LanguageModelV3StreamPart, { type: T }>>
}

export function text(list: readonly LanguageModelV3StreamPart[]): string {
  return parts(list, "text-delta")
    .map((part) => part.delta)
    .join("")
}

export function toolCalls(list: readonly LanguageModelV3StreamPart[]) {
  return parts(list, "tool-call")
}

export function toolResults(list: readonly LanguageModelV3StreamPart[]) {
  return parts(list, "tool-result")
}

export function finish(list: readonly LanguageModelV3StreamPart[]) {
  return parts(list, "finish")[0]
}

export function errors(list: readonly LanguageModelV3StreamPart[]) {
  return parts(list, "error")
}

/** Waits for a condition the fake's file log can prove, or fails the test. */
export async function waitFor<T>(probe: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const value = probe()
    if (value !== undefined) return value
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out")
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
