// Structured debug logging. Nothing here is user-facing output: ACP traffic and
// bridge decisions are recorded only when the plugin is configured with a log
// path, and never include credentials.

export type Level = "debug" | "info" | "warn"

export interface Log {
  (level: Level, event: string, data?: Record<string, unknown>): void
}

export const silent: Log = () => {}

export interface LogSetup {
  readonly path?: string
}

/** Appends one JSON object per line. Failures never break a turn. */
export function fileLog(path: string): Log {
  let queue: Promise<void> = Promise.resolve()
  return (level, event, data) => {
    const line = JSON.stringify({ t: new Date().toISOString(), level, event, ...data }) + "\n"
    queue = queue
      .then(async () => {
        const { appendFile } = await import("node:fs/promises")
        await appendFile(path, line, "utf8")
      })
      .catch(() => {})
  }
}

export function makeLog(setup: LogSetup): Log {
  return setup.path ? fileLog(setup.path) : silent
}
