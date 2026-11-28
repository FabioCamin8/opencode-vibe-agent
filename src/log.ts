// Structured debug logging (Paladin M4).
//
// Diagnostics are off by default (`makeLog` returns the silent logger unless a
// log path is configured). When on, every line is a JSON object with a bounded
// size and is scrubbed of credentials the adapter knows about: the per
// generation bridge bearer, any `Authorization` value and any `Bearer ...`
// pattern.
//
// The destination is not trusted just because it was validated once: the path is
// re-checked before every open (a `logs` directory can be redirected after the
// plugin started, and a link or second name can appear at the file), the opened
// handle is inspected, and a file this logger creates is private (Oracle
// re-check 2, Blocker 3).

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
  /**
   * Re-checks the destination before every open. A log path that was validated
   * when the plugin started can be redirected or aliased later, and an append
   * through that path writes somewhere the plugin never checked.
   */
  readonly guard?: (path: string) => void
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

/**
 * Opens the destination, inspects the handle, writes and closes.
 *
 * The guard runs first, on every open, so a link planted between two lines is
 * refused before anything is written. The `fstat` after the open covers what a
 * path check cannot: a non-regular file and a second name for the same inode.
 * A file this logger creates is created private, and an existing one that is
 * readable by others is tightened instead of being appended to as it is.
 */
async function append(path: string, text: string, guard?: (path: string) => void): Promise<void> {
  guard?.(path)
  const { open, mkdir, chmod } = await import("node:fs/promises")
  const { dirname } = await import("node:path")
  await mkdir(dirname(path), { recursive: true, mode: 0o700 }).catch(() => {})
  const handle = await open(path, "a", 0o600)
  try {
    const stats = await handle.stat()
    if (!stats.isFile()) throw new Error("the log destination is not a regular file")
    if (stats.nlink > 1) throw new Error("the log destination has more than one link")
    const uid = process.getuid?.()
    if (uid !== undefined && stats.uid !== uid) throw new Error("the log destination belongs to another user")
    if (process.platform !== "win32" && (stats.mode & 0o077) !== 0) {
      await chmod(path, 0o600).catch(() => {})
    }
    await handle.write(text)
  } finally {
    await handle.close().catch(() => {})
  }
}

/** Appends one JSON object per line. Failures never break a turn. */
export function fileLog(path: string, secrets: readonly string[] = [], guard?: (path: string) => void): Log {
  const registered = new Set(secrets)
  let queue: Promise<void> = Promise.resolve()
  /** Writes queued behind the disk, dropped at the ceiling. */
  let pending = 0
  let dropped = 0
  /** Lines refused because the destination is no longer safe to write. */
  let refused = 0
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
    if (refused > 0) {
      fields.refused = refused
      refused = 0
    }
    let line = `${stringify({ t: new Date().toISOString(), level, event, ...fields })}`
    for (const secret of registered) {
      if (secret.length >= 8 && line.includes(secret)) line = line.split(secret).join("[redacted]")
    }
    line = redact(line, MAX_LINE)
    pending++
    queue = queue
      .then(async () => {
        try {
          await append(path, line + "\n", guard)
        } catch {
          refused++
        }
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
  return setup.path ? fileLog(setup.path, setup.secrets, setup.guard) : silent
}
