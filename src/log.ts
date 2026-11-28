// Structured debug logging (Paladin M4).
//
// Diagnostics are off by default (`makeLog` returns the silent logger unless a
// log path is configured). When on, every line is a JSON object with a bounded
// size and is scrubbed of credentials the adapter knows about: the per
// generation bridge bearer, any `Authorization` value and any `Bearer ...`
// pattern. The log file is created private.

export type Level = "debug" | "info" | "warn"

export interface Log {
  (level: Level, event: string, data?: Record<string, unknown>): void
  /** Registers a value that must never appear in a line. */
  register?(secret: string): void
  /** Forgets a value whose generation is gone (a retired bridge bearer). */
  unregister?(secret: string): void
}

export const silent: Log = () => {}

export interface LogSetup {
  readonly path?: string
  /** Extra values to scrub, e.g. a bridge bearer created later. */
  readonly secrets?: readonly string[]
}

/** Longest single diagnostic line; longer values are truncated. */
export const MAX_LINE = 8_192
/** Longest single string field. */
const MAX_FIELD = 2_000
/** Most writes that may wait on the disk before lines are dropped. */
export const MAX_PENDING = 256

const BEARER = /\b(?:Bearer\s+)[A-Za-z0-9._~+/=-]+/gi
const AUTHORIZATION = /("?authorization"?\s*[:=]\s*"?)[^",}\n]+/gi

/**
 * Scrubs credentials from text that leaves the plugin. Applied to the
 * adapter's own fields and to child stderr, which can contain anything.
 */
export function redact(text: string, limit = MAX_FIELD): string {
  const scrubbed = text.replace(BEARER, "Bearer [redacted]").replace(AUTHORIZATION, "$1[redacted]")
  return scrubbed.length > limit ? `${scrubbed.slice(0, limit)}…[truncated ${scrubbed.length - limit} chars]` : scrubbed
}

function stringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null"
  } catch {
    return JSON.stringify(String(value))
  }
}

/** Appends one JSON object per line. Failures never break a turn. */
export function fileLog(path: string, secrets: readonly string[] = []): Log {
  const registered = new Set(secrets)
  let queue: Promise<void> = Promise.resolve()
  /** Writes queued behind the disk, dropped at the ceiling. */
  let pending = 0
  let dropped = 0
  const log: Log = (level, event, data) => {
    // A bounded queue: a stalled disk drops diagnostics instead of growing
    // memory without limit, and the drop is counted (Oracle re-check 1 #10).
    if (pending >= MAX_PENDING) {
      dropped++
      return
    }
    const fields: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(data ?? {})) {
      let text: string
      if (typeof value === "string") text = value
      else if (typeof value === "number" || typeof value === "boolean" || value === null) {
        fields[key] = value
        continue
      } else text = stringify(value)
      if (key === "error") {
        fields[key] = redact(text)
        continue
      }
      fields[key] = text.length > MAX_FIELD ? redact(text) : text
    }
    if (dropped > 0) {
      fields.dropped = dropped
      dropped = 0
    }
    let line = `${stringify({ t: new Date().toISOString(), level, event, ...fields })}`
    for (const secret of registered) {
      if (secret.length >= 8 && line.includes(secret)) line = line.split(secret).join("[redacted]")
    }
    line = redact(line, MAX_LINE)
    pending++
    queue = queue
      .then(async () => {
        const { appendFile, mkdir } = await import("node:fs/promises")
        const { dirname } = await import("node:path")
        await mkdir(dirname(path), { recursive: true, mode: 0o700 }).catch(() => {})
        await appendFile(path, line + "\n", { encoding: "utf8", mode: 0o600 })
      })
      .catch(() => {})
      .finally(() => {
        pending--
      })
  }
  log.register = (secret: string) => {
    if (secret.length >= 8) registered.add(secret)
  }
  log.unregister = (secret: string) => {
    registered.delete(secret)
  }
  return log
}

export function makeLog(setup: LogSetup): Log {
  return setup.path ? fileLog(setup.path, setup.secrets) : silent
}
