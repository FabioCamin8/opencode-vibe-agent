// Child process management (SPEC §11).
//
// Args array, no shell, `windowsHide`, one registry shared by every generation,
// the discovery process and every plugin reload: the registry lives on
// `globalThis`, so a hot re-import cannot lose ownership of a running child.
//
// Ownership is the *tree*, not the root (Oracle re-check 1 #5, re-check 2
// Blocker 1):
//   Windows — the child is put into its own Job Object synchronously right after
//             the spawn and before the first stdin write (a parent-chain
//             enumeration cannot see a grandchild whose intermediate parent
//             exited, nor a child spawned after the snapshot). Teardown is
//             `TerminateJobObject` plus a verified `ActiveProcesses == 0` query.
//             Without a job — `bun:ffi` unavailable, the assignment refused, or
//             a test that disables containment — the enumeration fallback runs
//             and the teardown is *unconfirmed* unless the tree can be proven
//             empty: a fresh snapshot before and after, a root observed in the
//             snapshot and gone at the end, every recorded descendant revalidated
//             by pid *and* creation time before it is killed, and no surviving
//             child of any observed pid.
//   POSIX   — the child is spawned detached, so its pid is its process group id
//             and the group is signalled even after the root exited.
//
// Teardown is asynchronous and bounded by one budget per child (Oracle re-check
// 2, Major 6): every helper process is awaited, so a teardown of several
// sessions cannot stall the bridge or another session's turn. The single
// synchronous kill left is the `process.once("exit")` last resort, where there is
// no event loop left to await.
//
// A teardown that cannot be confirmed stays registered instead of being
// forgotten (Paladin M3, Oracle review 4 Blocker 5).

import { spawn as nodeSpawn, spawnSync, type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { contain, systemDirectory, type Job } from "./job.ts"

export const SHUTDOWN_GRACE_MS = 2_000
/** One overall bound per child: enumeration, kills and verification share it. */
export const TEARDOWN_BUDGET_MS = 10_000
/** Smallest useful poll interval while a kill is verified. */
const POLL_MS = 25

interface Registration {
  readonly owner: string
  /** Captured before the spawn call: no descendant can be older than this. */
  readonly at: number
  /** Windows tree containment. Absent means "fall back to enumeration". */
  readonly job?: Job
}

const REGISTRY = Symbol.for("opencode.vibe-agent.children")
type Registry = Map<ChildProcess, Registration>
const registry: Registry = ((Object(globalThis) as Record<symbol, unknown>)[REGISTRY] ??= new Map()) as Registry
/** Children whose tree was already proven empty; a repeated stop is a no-op. */
const settled: WeakSet<ChildProcess> = ((Object(globalThis) as Record<symbol, unknown>)[
  Symbol.for("opencode.vibe-agent.settled")
] ??= new WeakSet()) as WeakSet<ChildProcess>
let exitHook = false

function installExitHook() {
  if (exitHook) return
  exitHook = true
  process.once("exit", () => {
    // Last resort, with no event loop left to await anything: closing a job
    // terminates its tree in the kernel, which needs no helper process at all.
    for (const [child, entry] of registry) {
      if (entry.job) {
        entry.job.close()
        continue
      }
      const pid = child.pid
      if (pid === undefined) continue
      if (process.platform === "win32") {
        killSync(pid)
        continue
      }
      try {
        process.kill(-pid, "SIGKILL")
      } catch {
        // Already gone.
      }
    }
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
  // Containment first, before the caller can write a byte to stdin: a child that
  // is already running cannot be assigned while it spawns. The assignment is
  // verified inside `contain`, and an unverified one is discarded so the
  // fallback can never be mistaken for ownership.
  const job = contain(child.pid)
  registry.set(child, { owner: input.owner ?? DEFAULT_OWNER, at, ...(job ? { job } : {}) })
  installExitHook()
  return child
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/** One teardown's time budget, shared by every step of that teardown. */
class Budget {
  private readonly until: number
  constructor(readonly total = TEARDOWN_BUDGET_MS) {
    this.until = Date.now() + total
  }
  get left(): number {
    return Math.max(0, this.until - Date.now())
  }
  get spent(): boolean {
    return this.left <= 0
  }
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
        timer = setTimeout(() => resolve(false), Math.max(0, ms))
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
export interface ProcessEntry {
  readonly pid: number
  readonly parent: number
  readonly started: number
}

/**
 * The seams a test needs to exercise the documented fallbacks deterministically:
 * a missing process table, a root that refuses to die, a reused pid, and
 * containment that is unavailable. Production passes none of them.
 */
export interface ProcessHooks {
  /** The process table, or `undefined` when it cannot be read. */
  readonly snapshot?: (timeoutMs: number) => Promise<ProcessEntry[] | undefined>
  readonly alive?: (pid: number) => boolean
  readonly kill?: (pid: number, timeoutMs: number) => Promise<boolean>
  /** `null` disables the job-object path (fallback tests); absent uses the real one. */
  readonly job?: Job | null
}

export interface TeardownOptions {
  readonly budgetMs?: number
  readonly hooks?: ProcessHooks
}

/** `%SystemRoot%\System32\<tool>`, never a name resolved through `PATH`. */
function systemTool(tool: string): string | undefined {
  const directory = systemDirectory()
  if (!directory) return undefined
  const path = join(directory, "WindowsPowerShell", "v1.0", "powershell.exe")
  if (tool === "powershell.exe") return existsSync(path) ? path : undefined
  const direct = join(directory, tool)
  return existsSync(direct) ? direct : undefined
}

/** Runs one helper process to completion, bounded, and returns its stdout. */
function run(path: string, args: readonly string[], timeoutMs: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    let output = ""
    let finished = false
    const child = nodeSpawn(path, [...args], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
      shell: false,
    })
    const done = (value: string | undefined) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      try {
        child.kill("SIGKILL")
      } catch {
        // Already gone.
      }
      resolve(value)
    }
    const timer = setTimeout(() => done(undefined), Math.max(1, timeoutMs))
    timer.unref?.()
    child.stdout?.on("data", (chunk: Buffer) => {
      // The table of a busy machine is a few megabytes; a runaway helper is not
      // allowed to grow this without bound.
      if (output.length < 8 * 1024 * 1024) output += chunk.toString("utf8")
    })
    child.once("error", () => done(undefined))
    child.once("exit", () => done(output))
  })
}

/**
 * The whole process table with parent and creation time. Teardown only: it
 * spawns one helper process, which has no place in a running turn, and it is
 * awaited so the event loop stays free (Oracle re-check 2, Major 6).
 */
async function snapshot(timeoutMs: number): Promise<ProcessEntry[] | undefined> {
  const shell = systemTool("powershell.exe")
  if (!shell) return undefined
  // Only the three properties the tree needs: the default property set drags
  // `CommandLine` and friends through CIM, which costs seconds per teardown.
  const script =
    "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object { " +
    '"$($_.ProcessId)|$($_.ParentProcessId)|$(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 })" }'
  const stdout = await run(shell, ["-NoProfile", "-NonInteractive", "-Command", script], timeoutMs)
  if (stdout === undefined) return undefined
  const entries: ProcessEntry[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const [pid, parent, started] = line.trim().split("|")
    if (!pid || !parent || !started) continue
    const entry = { pid: Number(pid), parent: Number(parent), started: Number(started) }
    if (!Number.isFinite(entry.pid) || !Number.isFinite(entry.parent)) continue
    entries.push(entry)
  }
  return entries.length > 0 ? entries : undefined
}

/**
 * The teardown table reader. Exposed so a gate or a test can inspect what the
 * enumeration sees (and filter it) without reaching into the module.
 */
export function readTable(timeoutMs = 20_000): Promise<ProcessEntry[] | undefined> {
  return snapshot(timeoutMs)
}

/** A spawn instant as a Windows FILETIME, for the identity floor. */
function filetime(ms: number): number {
  return (ms + 11_644_473_600_000) * 10_000
}

/**
 * Every process the recorded root started: the ParentProcessId chain, with the
 * creation time kept so a later pid reuse cannot be mistaken for our child. A
 * descendant older than the spawn floor is somebody else's process.
 */
function descendants(pid: number, floor: number, table: readonly ProcessEntry[]): ProcessEntry[] {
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
async function taskkill(pid: number, timeoutMs: number): Promise<boolean> {
  const tool = systemTool("taskkill.exe")
  if (!tool) return false
  await run(tool, ["/T", "/F", "/PID", String(pid)], timeoutMs)
  return !alive(pid)
}

/**
 * The one synchronous kill left: the `exit` hook, where nothing can be awaited.
 * It is never part of a teardown.
 */
function killSync(pid: number) {
  const tool = systemTool("taskkill.exe")
  if (!tool) return
  try {
    spawnSync(tool, ["/T", "/F", "/PID", String(pid)], { windowsHide: true, stdio: "ignore", timeout: 5_000 })
  } catch {
    // The process is going away with us.
  }
}

function isAlive(hooks: ProcessHooks, pid: number): boolean {
  return (hooks.alive ?? alive)(pid)
}

function kill(hooks: ProcessHooks, pid: number, timeoutMs: number): Promise<boolean> {
  return (hooks.kill ?? taskkill)(pid, timeoutMs)
}

function table(hooks: ProcessHooks, budget: Budget): Promise<ProcessEntry[] | undefined> {
  return (hooks.snapshot ?? snapshot)(Math.max(1, Math.min(budget.left, 20_000)))
}

/**
 * Records which process a pid currently is, and refuses to act on one whose
 * creation time does not match: a reused pid belongs to somebody else.
 */
function identified(entry: ProcessEntry, table: readonly ProcessEntry[] | undefined): boolean {
  if (!table) return false
  const now = table.find((candidate) => candidate.pid === entry.pid)
  if (!now) return false
  if (entry.started > 0 && now.started !== entry.started) return false
  return true
}

/**
 * The fallback: enumeration, identity-checked kills, and a positive emptiness
 * proof. Returns unconfirmed whenever any part of that proof is missing.
 */
async function enumerated(
  pid: number,
  registration: Registration | undefined,
  hooks: ProcessHooks,
  budget: Budget,
  wasExited: () => boolean,
): Promise<Teardown> {
  const notes: string[] = []
  const floor = registration ? filetime(registration.at) : 0
  // A process no older than the spawn may be ours; an older one cannot.
  const fresh = (entry: ProcessEntry) => floor === 0 || entry.started === 0 || entry.started >= floor
  const capture = await table(hooks, budget)
  if (!capture) {
    // A missing snapshot is never an empty list (Oracle re-check 2, Blocker 1).
    return { confirmed: false, note: "no process snapshot; the tree could not be enumerated" }
  }
  const root = capture.find((entry) => entry.pid === pid)
  if (!root) {
    // The chain was already gone when the teardown started: a grandchild whose
    // intermediate parent exited cannot be attributed by enumeration alone.
    return { confirmed: false, note: `${pid} was not observed before its tree was taken; emptiness unproven` }
  }
  if (floor > 0 && root.started > 0 && root.started < floor) {
    return { confirmed: false, note: `pid ${pid} belongs to another process (creation time predates the spawn)` }
  }
  const recorded = descendants(pid, floor, capture)
  // A second, fresh snapshot: every kill is decided against the identity a pid
  // has *now*, so a descendant that exited and was reused is left alone.
  const verify = await table(hooks, budget)
  if (!verify) {
    return { confirmed: false, note: [...notes, "no fresh snapshot before the kill"].join("; ") }
  }
  const observed = new Set<number>([pid, ...recorded.map((entry) => entry.pid)])
  const targets = new Map<number, ProcessEntry>()
  for (const entry of recorded) targets.set(entry.pid, entry)
  for (const entry of descendants(pid, floor, verify)) targets.set(entry.pid, entry)
  // A child that appeared after the first snapshot is still attributable by its
  // recorded parent, and it cannot predate the spawn.
  for (const entry of verify) {
    if (entry.pid === pid || targets.has(entry.pid)) continue
    if (!observed.has(entry.parent) || !fresh(entry)) continue
    targets.set(entry.pid, entry)
    observed.add(entry.pid)
  }
  const survived: number[] = []
  if (isAlive(hooks, pid)) {
    const now = verify.find((entry) => entry.pid === pid)
    if (!now || (floor > 0 && now.started > 0 && now.started < floor)) {
      notes.push(`pid ${pid} no longer names this child; not killed`)
      survived.push(pid)
    } else if (!(await kill(hooks, pid, budget.left))) {
      notes.push(`root ${pid} survived its kill`)
    }
  }
  for (const entry of targets.values()) {
    if (!isAlive(hooks, entry.pid)) continue
    if (!identified(entry, verify)) {
      // The pid no longer names our descendant: leave it alone, and the tree is
      // not proven empty.
      notes.push(`pid ${entry.pid} was reused; not killed`)
      survived.push(entry.pid)
      continue
    }
    if (!(await kill(hooks, entry.pid, budget.left))) survived.push(entry.pid)
  }
  // The verification must still be able to run: the wait for the root to
  // disappear may not consume the budget the final snapshot needs.
  const reserve = Math.min(2_000, Math.max(100, Math.floor(budget.total / 4)))
  if (!(await waitExit(hooks, pid, budget, reserve)) && !wasExited()) {
    notes.push(`${pid} was not observed exited`)
  }
  const after = await table(hooks, budget)
  if (!after) {
    return { confirmed: false, note: [...notes, "no post-teardown snapshot"].join("; ") }
  }
  for (const entry of after) {
    if (observed.has(entry.pid)) {
      const original = entry.pid === pid ? root : targets.get(entry.pid)
      // A different creation time means the pid was reused by a stranger.
      if (original && original.started > 0 && entry.started !== original.started) continue
      survived.push(entry.pid)
      continue
    }
    if (observed.has(entry.parent) && fresh(entry)) {
      survived.push(entry.pid)
      continue
    }
    // An orphan created after the spawn whose parent is already gone may be a
    // grandchild of ours, so the tree is not proven empty (see the note in
    // README: enumeration cannot see past a dead intermediate parent).
    if (fresh(entry) && !after.some((candidate) => candidate.pid === entry.parent)) {
      notes.push(`process ${entry.pid} was created after the spawn and has no live parent`)
      survived.push(entry.pid)
    }
  }
  if (survived.length > 0) {
    return { confirmed: false, note: [...notes, `still alive: ${[...new Set(survived)].join(", ")}`].join("; ") }
  }
  return { confirmed: true, note: notes.length > 0 ? notes.join("; ") : `enumerated ${recorded.length} descendant(s)` }
}

/** Waits for the root to disappear, bounded by the budget minus `reserve`. */
async function waitExit(hooks: ProcessHooks, pid: number, budget: Budget, reserve = 0): Promise<boolean> {
  for (;;) {
    if (!isAlive(hooks, pid)) return true
    const left = budget.left - reserve
    if (left <= 0) return false
    await delay(Math.min(POLL_MS, left))
  }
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

async function posix(child: ChildProcess, pid: number, budget: Budget): Promise<Teardown> {
  if (!groupAlive(pid)) return { confirmed: !alive(pid), note: "the process group was already empty" }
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
  while (groupAlive(pid)) {
    if (budget.spent) return { confirmed: false, note: `process group ${pid} survived teardown` }
    await delay(Math.min(POLL_MS, budget.left))
  }
  return { confirmed: true, note: "process group signalled" }
}

/**
 * stdin EOF, a bounded wait, then the whole process tree. The returned status is
 * the only claim the caller may make: `confirmed: false` keeps the child
 * registered so a later attempt can finish the job.
 */
export async function stop(
  child: ChildProcess,
  grace = SHUTDOWN_GRACE_MS,
  options: TeardownOptions = {},
): Promise<Teardown> {
  if (settled.has(child)) return { confirmed: true, note: "already stopped" }
  const pid = child.pid
  if (pid === undefined) {
    registry.delete(child)
    settled.add(child)
    return { confirmed: true }
  }
  const hooks = options.hooks ?? {}
  const budget = new Budget(options.budgetMs ?? TEARDOWN_BUDGET_MS)
  const registration = registry.get(child)
  const exited = () => child.exitCode !== null || child.signalCode !== null
  const wasExited = exited()
  const notes: string[] = []

  if (!wasExited && budget.left > 0) {
    const gone = new Promise<void>((resolve) => {
      child.once("exit", () => resolve())
    })
    try {
      child.stdin?.end()
    } catch {
      // A closed stdin is fine.
    }
    await within(gone, Math.min(grace, budget.left))
  }

  if (process.platform === "win32") {
    // A test may inject `null` to exercise the fallback; `undefined` means "use
    // the job this child was actually put in".
    const job = hooks.job === undefined ? registration?.job : hooks.job ?? undefined
    if (job) {
      job.terminate()
      for (;;) {
        const active = job.active()
        if (active === 0) {
          job.close()
          registry.delete(child)
          settled.add(child)
          return { confirmed: true, note: `job object empty after ${notes.length > 0 ? notes.join("; ") : "termination"}` }
        }
        if (active === undefined) {
          notes.push("the job object query failed")
          break
        }
        if (budget.spent) {
          notes.push(`job object still holds ${active} process(es)`)
          break
        }
        await delay(Math.min(POLL_MS, budget.left))
      }
      // The job stays open: killing on close is the last-resort guarantee, so a
      // failed teardown must not release the tree it could not confirm.
      return { confirmed: false, note: notes.join("; ") }
    }
    const result = await enumerated(pid, registration, hooks, budget, exited)
    if (result.confirmed) {
      registry.delete(child)
      settled.add(child)
    }
    return result
  }

  const group = await posix(child, pid, budget)
  if (!group.confirmed) return group
  registry.delete(child)
  settled.add(child)
  return group
}

export function running(): number {
  return registry.size
}

/**
 * Forgets a registration the caller has accounted for some other way. Only the
 * test suite needs it: a teardown never drops a tree it could not confirm, so an
 * unconfirmed fixture would otherwise stay registered for the whole run.
 */
export function __forget(child: ChildProcess): void {
  registry.delete(child)
}

/** Stops the children one setup owns; unconfirmed ones stay registered. */
export async function stopAll(owner?: string): Promise<Map<ChildProcess, Teardown>> {
  const children = [...registry].filter(([, candidate]) => owner === undefined || candidate.owner === owner)
  const results = new Map<ChildProcess, Teardown>()
  await Promise.all(
    children.map(async ([child]) => {
      const teardown = await stop(child)
      results.set(child, teardown)
    }),
  )
  return results
}

/** Test and diagnostics view: whether the tree of `child` is still registered. */
export function owns(child: ChildProcess): boolean {
  return registry.has(child)
}
