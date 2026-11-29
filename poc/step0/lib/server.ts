// Starting the packaged OpenCode host for one gate scenario, and talking to it.
//
// `opencode serve` is the packaged host itself (no source build, no TUI). It is
// driven only over its own HTTP API at `/api/*` with the password this run
// generated (`OPENCODE_PASSWORD`), so nothing here reaches into OpenCode's
// internals.
//
// The installed launcher (`$HOME/.bun/bin/opencode.exe` on Windows) is a 15 KB
// executable that spawns the real binary as its own child, so the harness tracks
// the launcher and
// the child it owns: a stop kills the whole tree, and a scenario that has to
// prove kill-on-close kills only the real server, leaving the job object as the
// only thing that can take the fake child with it.

import { spawn } from "node:child_process"
import { homedir } from "node:os"
import { join } from "node:path"

// Resolved from the user profile rather than hard-coded; override with
// `OPENCODE_BIN` / `BUN_BIN` when the tools live elsewhere.
const home = homedir()
const appData = process.env.APPDATA ?? join(home, "AppData", "Roaming")

export const OPENCODE = process.env.OPENCODE_BIN ?? join(home, ".bun", "bin", "opencode.exe")
export const BUN = process.env.BUN_BIN ?? join(appData, "npm", "node_modules", "bun", "bin", "bun.exe")

export interface ProcessInfo {
  readonly pid: number
  readonly parent: number
  readonly name: string
  readonly command: string
}

function powershell(script: string): string {
  const result = Bun.spawnSync(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], {
    stdout: "pipe",
    stderr: "pipe",
  })
  return result.stdout.toString("utf8")
}

/** Every process, in one query; the Windows process list is cheap enough. */
export function processes(): ProcessInfo[] {
  const json = powershell(
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress",
  ).trim()
  if (json.length === 0) return []
  const parsed = JSON.parse(json) as
    | { ProcessId: number; ParentProcessId: number; Name: string; CommandLine: string | null }
    | Array<{ ProcessId: number; ParentProcessId: number; Name: string; CommandLine: string | null }>
  const list = Array.isArray(parsed) ? parsed : [parsed]
  return list.map((entry) => ({
    pid: entry.ProcessId,
    parent: entry.ParentProcessId,
    name: entry.Name,
    command: entry.CommandLine ?? "",
  }))
}

/** `taskkill /T /F`: this run's own tree, root and descendants. */
export function killTree(pid: number): void {
  Bun.spawnSync(["taskkill", "/PID", String(pid), "/T", "/F"], { stdout: "pipe", stderr: "pipe" })
}

/** `taskkill /F`: one process, so its job object has to reap its own children. */
export function killOne(pid: number): void {
  Bun.spawnSync(["taskkill", "/PID", String(pid), "/F"], { stdout: "pipe", stderr: "pipe" })
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code === "EPERM"
  }
}

export async function gone(pid: number, ms = 15_000): Promise<boolean> {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (!alive(pid)) return true
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return !alive(pid)
}

export interface ServerLine {
  readonly t: number
  readonly stream: "stdout" | "stderr"
  readonly line: string
}

export interface Server {
  readonly url: string
  readonly password: string
  /** The installed launcher this run started. */
  readonly launcher: number
  readonly lines: ServerLine[]
  readonly exited: Promise<number | null>
  /** The real server process, the child of the launcher. */
  real(): number | undefined
  /** Ends the whole tree this run started. */
  stop(): Promise<void>
}

export interface ServerInput {
  readonly cwd: string
  readonly env: Record<string, string>
  readonly password: string
  readonly readyMs?: number
}

function listening(line: string): string | undefined {
  return /server listening on (http:\/\/\S+)/.exec(line)?.[1]
}

export async function serve(input: ServerInput): Promise<Server> {
  const child = spawn(OPENCODE, ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: input.cwd,
    env: input.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
  })
  const lines: ServerLine[] = []
  let bufferOut = ""
  let bufferErr = ""
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)))

  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          new Error(
            `opencode serve printed no listening line in ${input.readyMs ?? 90_000} ms: ${lines.map((entry) => entry.line).join(" | ")}`,
          ),
        ),
      input.readyMs ?? 90_000,
    )
    const drain = (stream: "stdout" | "stderr", chunk: string) => {
      const current = stream === "stdout" ? bufferOut + chunk : bufferErr + chunk
      const parts = current.split(/\r?\n/)
      const rest = parts.pop() ?? ""
      if (stream === "stdout") bufferOut = rest
      else bufferErr = rest
      for (const line of parts) {
        lines.push({ t: Date.now(), stream, line })
        const found = listening(line)
        if (found) {
          clearTimeout(timer)
          resolve(found)
        }
      }
    }
    child.stdout?.setEncoding("utf8")
    child.stderr?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => drain("stdout", chunk))
    child.stderr?.on("data", (chunk: string) => drain("stderr", chunk))
    child.once("exit", (code) => {
      clearTimeout(timer)
      reject(
        new Error(`opencode serve exited with ${code} before listening: ${lines.map((entry) => entry.line).join(" | ")}`),
      )
    })
  })

  const launcher = child.pid ?? -1
  let realPid: number | undefined
  const real = (): number | undefined => {
    if (realPid !== undefined && alive(realPid)) return realPid
    realPid = processes().find((entry) => entry.parent === launcher && entry.name === "opencode.exe")?.pid
    return realPid
  }

  let stopping: Promise<void> | undefined
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      if (child.exitCode === null && child.signalCode === null) killTree(launcher)
      await Promise.race([
        exited,
        new Promise((resolve) => setTimeout(resolve, 15_000)),
      ])
      // The launcher can exit before the server it started does.
      const server = real()
      if (server !== undefined && alive(server)) {
        killOne(server)
        await gone(server, 15_000)
      }
    })()
    return stopping
  }

  return { url, password: input.password, launcher, lines, exited, real, stop }
}

/** A thin client: Basic auth with the run's own password, JSON in and out. */
export class Api {
  constructor(private readonly server: Server) {}

  get base(): string {
    return this.server.url
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      authorization: `Basic ${btoa(`opencode:${this.server.password}`)}`,
      "content-type": "application/json",
      ...extra,
    }
  }

  async call<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: T; text: string }> {
    const response = await fetch(`${this.server.url}${path}`, {
      method,
      headers: this.headers(),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    let parsed: unknown = undefined
    try {
      parsed = text.length === 0 ? undefined : JSON.parse(text)
    } catch {
      parsed = undefined
    }
    return { status: response.status, body: parsed as T, text }
  }
}

export interface Event {
  readonly t: number
  readonly type: string
  readonly data: Record<string, unknown>
}

/**
 * The server-sent event stream (`GET /api/event`). Lines arrive as `data: {json}`;
 * the stream is volatile by contract, so this keeps everything it saw in order
 * and the scenarios read it after the fact.
 */
export class Events {
  readonly seen: Event[] = []
  private controller?: AbortController
  private done?: Promise<void>

  constructor(private readonly server: Server) {}

  start(): void {
    this.controller = new AbortController()
    this.done = (async () => {
      try {
        const response = await fetch(`${this.server.url}/api/event`, {
          headers: {
            authorization: `Basic ${btoa(`opencode:${this.server.password}`)}`,
            accept: "text/event-stream",
          },
          signal: this.controller!.signal,
        })
        if (!response.body) return
        const decoder = new TextDecoder()
        let buffer = ""
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
          buffer += decoder.decode(chunk, { stream: true })
          let index = buffer.indexOf("\n")
          while (index >= 0) {
            const line = buffer.slice(0, index).trim()
            buffer = buffer.slice(index + 1)
            if (line.startsWith("data:")) {
              const payload = line.slice(5).trim()
              try {
                const value = JSON.parse(payload) as { type: string; data?: Record<string, unknown> }
                this.seen.push({ t: Date.now(), type: value.type, data: value.data ?? {} })
              } catch {
                // A partial frame is not an event.
              }
            }
            index = buffer.indexOf("\n")
          }
        }
      } catch {
        // Aborted by `stop`, or the server went away.
      }
    })()
  }

  async stop(): Promise<void> {
    this.controller?.abort()
    await this.done?.catch(() => undefined)
  }

  of(type: string): Event[] {
    return this.seen.filter((event) => event.type === type)
  }

  /** The stream's current length; `seenSince` reads only events after it. */
  mark(): number {
    return this.seen.length
  }

  seenSince(mark: number): Event[] {
    return this.seen.slice(mark)
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
