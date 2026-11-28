// Child process management (SPEC §11).
//
// Args array, no shell, `windowsHide`, one registry shared by every generation,
// the discovery process and every plugin reload: the registry lives on
// `globalThis`, so a hot re-import cannot lose ownership of a running child.
//
// Ownership is the *tree*, not the root (Oracle re-check 1 #5):
//   Windows — before teardown the descendant tree is enumerated through the
//             `Win32_Process` ParentProcessId chain (teardown only, never in the
//             hot path) with creation times kept as the PID-reuse guard, then
//             every recorded descendant that is still alive is killed with an
//             absolute `taskkill.exe /T /F`. A root that exited on its own is
//             swept for orphans whose parent is the dead PID and whose creation
//             time is not older than the spawn.
//   POSIX   — the child is spawned detached, so its pid is its process group id
//             and the group is signalled even after the root exited.
// A teardown that cannot be confirmed stays registered instead of being
// forgotten (Paladin M3, Oracle review 4, Blocker 5).

import { spawn as nodeSpawn, spawnSync, type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"

export const SHUTDOWN_GRACE_MS = 2_000

interface Registration {
  readonly owner: string
  /** Captured before the spawn call: no descendant can be older than this. */
  readonly at: number
}

const REGISTRY = Symbol.for("opencode.vibe-agent.children")
type Registry = Map<ChildProcess, Registration>
const registry: Registry = ((Object(globalThis) as Record<symbol, unknown>)[REGISTRY] ??= new Map()) as Registry
let exitHook = false

function installExitHook() {
  if (exitHook) return
  exitHook = true
  process.once("exit", () => {
    // One snapshot for every registered root: the exit path must stay short.
    const table = process.platform === "win32" ? snapshot() : undefined
    for (const child of registry.keys()) killTree(child, table)
  })
}

export interface SpawnInput {
  readonly binary: string
  readonly args?: readonly string[]
  readonly cwd: string
  readonly env: Record<string, string>
  /** The setup that owns this child; teardown is per setup. */
  readonly owner?: string
}

export const DEFAULT_OWNER = "default"

export function spawn(input: SpawnInput): ChildProcess {
  const at = Date.now()
  const child = nodeSpawn(input.binary, [...(input.args ?? [])], {
    cwd: input.cwd,
    env: input.env,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
    // A process group makes the POSIX teardown kill the tree, not just the root.
    detached: process.platform !== "win32",
  })
  // Ownership of the tree outlives the root: the registration stays until a
  // teardown confirms that no descendant survived.
  registry.set(child, { owner: input.owner ?? DEFAULT_OWNER, at })
  installExitHook()
  return child
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * Resolves `true` when `value` settles within `ms`. The losing timer is always
 * cleared: a teardown budget must not outlive the teardown (Oracle review 4).
 */
async function within(value: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      value.then(() => true as const),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), ms)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** `process.kill(pid, 0)`: a cheap liveness probe that works on Windows too. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as { code?: string }).code === "EPERM"
  }
}

export interface Teardown {
  /** The child and everything it started are confirmed gone. */
  readonly confirmed: boolean
  /** What could not be guaranteed, for the diagnostic log. */
  readonly note?: string
}

/** One entry of a process snapshot. `started` is a Windows FILETIME in 100 ns. */
interface ProcessEntry {
  readonly pid: number
  readonly parent: number
  readonly started: number
}

/** `%SystemRoot%\System32\...`, never a name resolved through `PATH`. */
function system32(tool: string): string | undefined {
  const root = process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows"
  const path = join(root, "System32", tool)
  return existsSync(path) ? path : undefined
}

function powershell(): string | undefined {
  const root = process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows"
  const path = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  return existsSync(path) ? path : undefined
}

/**
 * The whole process table with parent and creation time. Teardown only: it
 * spawns one helper process, which has no place in a running turn.
 */
function snapshot(): ProcessEntry[] | undefined {
  const shell = powershell()
  if (!shell) return undefined
  // Only the three properties the tree needs: the default property set drags
  // `CommandLine` and friends through CIM, which costs seconds per teardown.
  const script =
    "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object { " +
    '"$($_.ProcessId)|$($_.ParentProcessId)|$(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 })" }'
  const result = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 20_000,
    maxBuffer: 8 * 1024 * 1024,
    encoding: "utf8",
  })
  if (result.status !== 0 || typeof result.stdout !== "string") return undefined
  const entries: ProcessEntry[] = []
  for (const line of result.stdout.split(/\r?\n/)) {
    const [pid, parent, started] = line.trim().split("|")
    if (!pid || !parent || !started) continue
    const entry = { pid: Number(pid), parent: Number(parent), started: Number(started) }
    if (!Number.isFinite(entry.pid) || !Number.isFinite(entry.parent)) continue
    entries.push(entry)
  }
  return entries.length > 0 ? entries : undefined
}

/** A spawn instant as a Windows FILETIME, for the orphan test. */
function filetime(ms: number): number {
  return (ms + 11_644_473_600_000) * 10_000
}

/**
 * Every process the recorded root started: the ParentProcessId chain, with the
 * creation time kept so a later PID reuse cannot be mistaken for our child.
 */
function descendants(
  pid: number,
  started: number | undefined,
  table = snapshot(),
): ProcessEntry[] {
  if (!table) return []
  const root = table.find((entry) => entry.pid === pid)
  const floor = started ?? root?.started ?? 0
  const found: ProcessEntry[] = []
  const seen = new Set<number>([pid])
  let frontier = [pid]
  while (frontier.length > 0) {
    const next: number[] = []
    for (const parent of frontier) {
      for (const entry of table) {
        if (entry.parent !== parent) continue
        if (seen.has(entry.pid)) continue
        // A child cannot predate its parent; an older match is a reused pid.
        if (floor > 0 && entry.started > 0 && entry.started < floor) continue
        seen.add(entry.pid)
        found.push(entry)
        next.push(entry.pid)
      }
    }
    frontier = next
  }
  return found
}

/** `taskkill /T /F /PID` by absolute path; true when the pid is gone after it. */
function taskkill(pid: number): boolean {
  const tool = system32("taskkill.exe")
  if (!tool) return false
  spawnSync(tool, ["/T", "/F", "/PID", String(pid)], {
    windowsHide: true,
    stdio: "ignore",
    timeout: 10_000,
  })
  return !alive(pid)
}

/**
 * Kills the recorded descendants that are still alive, then verifies. A pid
 * whose creation time no longer matches the recorded one is somebody else's
 * process and is left alone.
 */
function killRecorded(
  recorded: readonly ProcessEntry[],
  table: ProcessEntry[] | undefined,
): { killed: number; survived: number[] } {
  const survived: number[] = []
  let killed = 0
  if (recorded.length === 0) return { killed, survived }
  for (const entry of recorded) {
    if (!alive(entry.pid)) continue
    const now = table?.find((candidate) => candidate.pid === entry.pid)
    if (now && entry.started > 0 && now.started !== entry.started) continue
    if (taskkill(entry.pid)) killed++
    else survived.push(entry.pid)
  }
  return { killed, survived }
}

function killTree(child: ChildProcess, table?: ProcessEntry[]): Teardown {
  const pid = child.pid
  if (pid === undefined) return { confirmed: true }
  if (process.platform === "win32") {
    const registration = registry.get(child)
    // Enumerated while the root is normally still alive: that is the only time
    // the chain is complete. Root-first exit falls back to the orphan rule.
    const known = table ?? snapshot()
    const recorded = descendants(pid, registration ? filetime(registration.at) : undefined, known)
    const root = alive(pid)
    if (root) taskkill(pid)
    const { survived } = killRecorded(recorded, known)
    if (survived.length > 0) {
      return { confirmed: false, note: `descendants still alive: ${survived.join(", ")}` }
    }
    if (!root && recorded.length === 0) {
      return { confirmed: true, note: "the root had already exited with no recorded descendants" }
    }
    return { confirmed: true, note: `killed ${recorded.length} recorded descendant(s)` }
  }
  try {
    // The child was spawned detached, so its pid is its process group id; the
    // group is signalled even when the root itself already exited.
    process.kill(-pid, "SIGKILL")
  } catch {
    try {
      child.kill("SIGKILL")
    } catch {
      // Already gone.
    }
    return { confirmed: !alive(pid), note: "process group unavailable; only the root was signalled" }
  }
  return { confirmed: !groupAlive(pid), note: "process group signalled" }
}

/** A POSIX process group is empty when signalling it fails with ESRCH. */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code === "EPERM"
  }
}

/**
 * Orphans of a root that exited before the enumeration: a child cannot predate
 * the spawn, and its recorded parent must be the dead root.
 */
function sweepOrphans(
  pid: number,
  at: number,
  table: ProcessEntry[] | undefined,
): { found: number; survived: number[] } {
  if (!table) return { found: 0, survived: [] }
  const floor = filetime(at)
  const orphans = table.filter(
    (entry) => entry.parent === pid && entry.pid !== pid && (entry.started === 0 || entry.started >= floor),
  )
  const { survived } = killRecorded(orphans, table)
  return { found: orphans.length, survived }
}

/** stdin EOF, a bounded wait, then the whole process tree. */
export async function stop(child: ChildProcess, grace = SHUTDOWN_GRACE_MS): Promise<Teardown> {
  const exited = () => child.exitCode !== null || child.signalCode !== null
  const pid = child.pid
  const registration = registry.get(child)
  if (pid === undefined) {
    registry.delete(child)
    return { confirmed: true }
  }
  const notes: string[] = []
  // One process-table snapshot per teardown, taken before anything is signalled
  // and while the root is normally still alive.
  const windows = process.platform === "win32"
  const table = windows ? snapshot() : undefined
  const recorded = windows ? descendants(pid, undefined, table) : []
  if (!exited()) {
    const gone = new Promise<void>((resolve) => {
      child.once("exit", () => resolve())
    })
    try {
      child.stdin?.end()
    } catch {
      // A closed stdin is fine.
    }
    if (!(await within(gone, grace))) {
      const teardown = killTree(child)
      if (teardown.note) notes.push(teardown.note)
      if (!teardown.confirmed) {
        return { confirmed: false, note: teardown.note ?? `${pid} survived teardown` }
      }
      // Wait for the actual termination the signal promised.
      await within(gone, grace)
    }
  }
  let confirmed = true
  if (windows) {
    // Whether the root exited on its own or was killed, no recorded descendant
    // and no orphan of this root may survive it.
    const killed = killRecorded(recorded, table)
    if (killed.survived.length > 0) {
      confirmed = false
      notes.push(`descendants still alive: ${killed.survived.join(", ")}`)
    }
    if (registration) {
      const sweep = sweepOrphans(pid, registration.at, table)
      if (sweep.survived.length > 0) {
        confirmed = false
        notes.push(`orphans still alive: ${sweep.survived.join(", ")}`)
      }
      if (sweep.found > 0) notes.push(`swept ${sweep.found} orphan(s) of ${pid}`)
    }
  } else if (!(await terminated(pid)) || groupAlive(pid)) {
    const teardown = killTree(child)
    if (teardown.note) notes.push(teardown.note)
    if (!teardown.confirmed || !(await terminated(pid))) {
      confirmed = false
      notes.push(`${pid} survived teardown`)
    }
  }
  if (!confirmed) return { confirmed: false, ...(notes.length > 0 ? { note: notes.join("; ") } : {}) }
  registry.delete(child)
  return { confirmed: true, ...(notes.length > 0 ? { note: notes.join("; ") } : {}) }
}

/** The exit event can precede the OS releasing the pid; poll briefly. */
async function terminated(pid: number, timeoutMs = 1_000): Promise<boolean> {
  const start = Date.now()
  while (alive(pid)) {
    if (Date.now() - start > timeoutMs) return false
    await delay(25)
  }
  return true
}

export function running(): number {
  return registry.size
}

/** Stops the children one setup owns; unconfirmed ones stay registered. */
export async function stopAll(owner?: string): Promise<Map<ChildProcess, Teardown>> {
  const children = [...registry].filter(([, candidate]) => owner === undefined || candidate.owner === owner)
  const results = new Map<ChildProcess, Teardown>()
  await Promise.all(
    children.map(async ([child]) => {
      const teardown = await stop(child)
      results.set(child, teardown)
      if (teardown.confirmed) registry.delete(child)
    }),
  )
  return results
}
