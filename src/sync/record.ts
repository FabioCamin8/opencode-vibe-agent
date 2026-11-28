// The durable per-session record (SPEC §8).
//
// Stored in `ctx.storage` under `sessions/<opencode sessionID`. `Clean` is the
// positive evidence SPEC §7.6 requires before `session/load` may be used.

import type { PersistedInvocation } from "../bridge/invocations.ts"

export interface Entry {
  /** Generation that produced `vibeSessionID`; anything else is stale. */
  generation: string
  vibeSessionID: string
  homeID: string
  /** Hashes of every visible conversation group Vibe has been given. */
  groups: string[]
  systemHash?: string
  toolsHash?: string
  /** The last prompt returned normally and every invocation of it settled. */
  clean?: boolean
  invocations: Record<string, PersistedInvocation>
}

export interface Storage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
  scan(options: { prefix: string }): Promise<{ entries: ReadonlyArray<{ key: string; value: unknown }> }>
}

export function key(sessionID: string): string {
  return `sessions/${sessionID}`
}

function isRecord(value: unknown): value is Entry {
  const entry = value as Entry
  return typeof value === "object" && entry !== null && typeof entry.vibeSessionID === "string"
}

/** Keeps only well-formed journal lines; a malformed one is dropped, not guessed. */
function invocations(value: unknown): Record<string, PersistedInvocation> {
  const out: Record<string, PersistedInvocation> = {}
  if (typeof value !== "object" || value === null) return out
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    const invocation = raw as PersistedInvocation
    if (typeof invocation !== "object" || invocation === null) continue
    if (typeof invocation.id !== "string" || invocation.id !== id) continue
    if (typeof invocation.generation !== "string") continue
    if (typeof invocation.toolName !== "string") continue
    if (typeof invocation.state !== "string") continue
    if (typeof invocation.intentAt !== "number") continue
    out[id] = {
      id,
      generation: invocation.generation,
      toolName: invocation.toolName,
      state: invocation.state,
      intentAt: invocation.intentAt,
    }
  }
  return out
}

export function make(storage: Storage) {
  return {
    async get(sessionID: string): Promise<Entry | undefined> {
      const saved = await storage.get(key(sessionID))
      if (!isRecord(saved)) return undefined
      return {
        generation: typeof saved.generation === "string" ? saved.generation : "",
        vibeSessionID: saved.vibeSessionID,
        homeID: typeof saved.homeID === "string" ? saved.homeID : "",
        groups: Array.isArray(saved.groups) ? saved.groups.filter((group) => typeof group === "string") : [],
        ...(typeof saved.systemHash === "string" ? { systemHash: saved.systemHash } : {}),
        ...(typeof saved.toolsHash === "string" ? { toolsHash: saved.toolsHash } : {}),
        ...(typeof saved.clean === "boolean" ? { clean: saved.clean } : {}),
        invocations: invocations(saved.invocations),
      }
    },
    async set(sessionID: string, entry: Entry): Promise<void> {
      await storage.set(key(sessionID), entry)
    },
    async remove(sessionID: string): Promise<void> {
      await storage.remove(key(sessionID))
    },
  }
}

export type Records = ReturnType<typeof make>
