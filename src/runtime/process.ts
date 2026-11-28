// Child process ownership (SPEC §3.3, §9.8).
//
// One launcher, used by turns and by discovery alike: args array, no shell,
// `windowsHide`, and containment established *before* the caller can write a
// byte to stdin. The registry lives on `globalThis` so a hot re-import cannot
// lose ownership of a running child.
//
//   Windows — the child is assigned to its own Job Object synchronously after
//             the spawn (`runtime/job.ts`). If Bun FFI is unavailable, the job
//             cannot be created, the assignment is refused by a parent job, or
//             the assignment cannot be verified, the launcher kills the child it
//             just started and throws: a containment that cannot be proven is a
//             refusal, never a fallback. Teardown is `TerminateJobObject`, then a
//             bounded wait for `ActiveProcesses == 0`, then the handle is closed.
//   POSIX   — the child is spawned detached, so its pid is its process group id
//             and the whole group is signalled even after the root exited.
//
// Teardown is unconditional and bounded by one budget. Scope, documented in the
// README: the job/group contains this child's process tree, not processes it
// starts through another service.

import { spawn as nodeSpawn, type ChildProcess } from "node:child_process"
import { contain, type Job } from "./job.ts"

export const SHUTDOWN_GRACE_MS = 2_000
/** One overall bound per child: the kill and its verification share it. */
export const TEARDOWN_BUDGET_MS = 10_000
/** Smallest useful poll interval while a teardown is verified. */
const POLL_MS = 25

interface Registration {
  /** Windows tree containment. Absent on POSIX, where the group is the owner. */
  readonly job?: Job
  /** The one teardown of this child, joined by every caller (single-flight). */
  teardown?: Promise<Teardown>
}

const REGISTRY = Symbol.for("opencode.vibe-agent.children")
type Registry = Map<ChildProcess, Registration>
const registry: Registry = ((Object(globalThis) as Record<symbol, unknown>)[REGISTRY] ??= new Map()) as Registry
/** Children whose tree was already released; a repeated stop is a no-op. */
const settled: WeakSet<ChildProcess> = ((Object(globalThis) as Record<symbol, unknown>)[
  Symbol.for("opencode.vibe-agent.settled")
] ??= new WeakSet()) as WeakSet<ChildProcess>
let exitHook = false

/** The tree of a child could not be contained, so the child was never run. */
export class ContainmentError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "ContainmentError"
  }
}

function installExitHook() {
  if (exitHook) return
  exitHook = true
  process.once("exit", () => {
    // Last resort, with no event loop left to await anything: closing a job
    // terminates its tree in the kernel, which needs no helper process.
    for (const [child, entry] of registry) {
      if (entry.job) {
        entry.job.close()
        continue
      }
      const pid = child.pid
      if (pid === undefined) continue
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
}

/** The containment factory, injectable so a test can prove the refusal path. */
export interface SpawnSeam {
  /** `null` reports "no containment available"; absent uses the real one. */
  readonly contain?: ((pid: number | undefined) => Job | undefined) | null
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

export interface Spawned {
  readonly child: ChildProcess
  readonly job?: Job
}

/**
 * Starts the child and takes ownership of its tree before returning. Throws
 * `ContainmentError` — after killing the child it just started — when ownership
 * cannot be established on Windows.
 */
export function spawn(input: SpawnInput, seam: SpawnSeam = {}): Spawned {
  const child = nodeSpawn(input.binary, [...(input.args ?? [])], {
    cwd: input.cwd,
    env: input.env,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
    // A process group makes the POSIX teardown kill the tree, not just the root.
    detached: process.platform !== "win32",
  })
  installExitHook()

  if (process.platform !== "win32") {
    registry.set(child, {})
    return { child }
  }

  const factory = seam.contain === null ? undefined : (seam.contain ?? contain)
  let job: Job | undefined
  try {
    job = factory?.(child.pid)
  } catch (error) {
    job = undefined
    killRoot(child)
    throw new ContainmentError("vibe-agent: the Windows Job Object could not be created or assigned", {
      cause: error,
    })
  }
  if (!job) {
    killRoot(child)
    throw new ContainmentError(
      "vibe-agent: this build cannot contain a Vibe child in a Windows Job Object " +
        "(Bun FFI, CreateJobObjectW or AssignProcessToJobObject failed, or a parent job refuses nesting), " +
        "so the worker refuses to run",
    )
  }
  registry.set(child, { job })
  return { child, job }
}

/** Best-effort root kill for a child whose containment was refused. */
function killRoot(child: ChildProcess) {
  try {
    child.kill("SIGKILL")
  } catch {
    // Already gone.
  }
  registry.delete(child)
  settled.add(child)
}

export interface Teardown {
  /** The child and everything it started are confirmed gone. */
  readonly confirmed: boolean
  /** What could not be guaranteed, for the diagnostic path. */
  readonly note?: string
}

/** One teardown's time budget, shared by its kill and its verification. */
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

/** Resolves `true` when `value` settles within `ms`; the losing timer is cleared. */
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

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as { code?: string }).code === "EPERM"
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
  try {
    // The child was spawned detached, so its pid is its process group id; the
    // group is signalled even when the root itself already exited.
    process.kill(-pid, "SIGKILL")
  } catch {
    killRoot(child)
    return { confirmed: !alive(pid), note: "the process group was already empty" }
  }
  while (groupAlive(pid)) {
    if (budget.spent) return { confirmed: false, note: `process group ${pid} survived teardown` }
    await delay(Math.min(POLL_MS, budget.left))
  }
  return { confirmed: true, note: "process group signalled" }
}

async function windows(child: ChildProcess, job: Job, budget: Budget): Promise<Teardown> {
  job.terminate()
  for (;;) {
    const state = jobState(job)
    if (state.kind === "empty") {
      // Confirmed gone: the handle can be released, which is also what keeps a
      // long-lived host from leaking one job per turn. Kill-on-close has nothing
      // left to do once `ActiveProcesses` is zero.
      job.close()
      registry.delete(child)
      settled.add(child)
      return { confirmed: true, note: "the job object is empty" }
    }
    if (state.kind === "unknown") {
      // The query failed, so emptiness cannot be proven: the handle stays open and
      // kill-on-close remains the guarantee for whatever is left.
      return { confirmed: false, note: state.note }
    }
    if (budget.spent) {
      // The handle stays open: kill-on-close is the last-resort guarantee, so a
      // teardown that could not be confirmed must not release the tree.
      return { confirmed: false, note: `${state.active} process(es) still in the job` }
    }
    await delay(Math.min(POLL_MS, budget.left))
  }
}

/** `ActiveProcesses` after the kill; the query itself can fail. */
function jobState(job: Job): { kind: "empty" } | { kind: "live"; active: number } | { kind: "unknown"; note: string } {
  const active = job.active()
  if (active === undefined) return { kind: "unknown", note: "the job object query failed" }
  return active === 0 ? { kind: "empty" } : { kind: "live", active }
}

/**
 * stdin EOF, a bounded grace wait, then the whole tree. Single-flight: every
 * caller for one child — the fence, the turn's teardown and `stopAll` — joins the
 * same teardown, so a second kill cannot race the first or observe a half-closed
 * tree. A teardown that ends *unconfirmed* keeps the registration and the job
 * handle (kill-on-close stays in effect) and clears the join, so a later caller
 * may retry instead of being handed the old failure forever.
 */
export async function stop(child: ChildProcess, grace = SHUTDOWN_GRACE_MS): Promise<Teardown> {
  if (settled.has(child)) return { confirmed: true, note: "already stopped" }
  const registration = registry.get(child)
  if (registration?.teardown) return registration.teardown
  const running = teardown(child, grace).then((result) => {
    if (registration && !result.confirmed) registration.teardown = undefined
    return result
  })
  if (registration) registration.teardown = running
  return running
}

/** The one teardown body; only `stop` calls it, and only once per child. */
async function teardown(child: ChildProcess, grace: number): Promise<Teardown> {
  const pid = child.pid
  if (pid === undefined) {
    registry.delete(child)
    settled.add(child)
    return { confirmed: true }
  }
  const budget = new Budget()
  const registration = registry.get(child)
  const exited = () => child.exitCode !== null || child.signalCode !== null

  if (!exited() && budget.left > 0) {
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

  if (process.platform !== "win32") {
    const group = await posix(child, pid, budget)
    if (group.confirmed) {
      registry.delete(child)
      settled.add(child)
    }
    return group
  }

  const job = registration?.job
  if (!job) {
    // A refused launcher never registers a job, so this is only reachable for a
    // child that was already released.
    return { confirmed: !alive(pid), note: "no job object was recorded for this child" }
  }
  return windows(child, job, budget)
}

/** Stops every child this plugin instance owns. */
export async function stopAll(): Promise<Map<ChildProcess, Teardown>> {
  const children = [...registry.keys()]
  const results = new Map<ChildProcess, Teardown>()
  await Promise.all(
    children.map(async (child) => {
      results.set(child, await stop(child))
    }),
  )
  return results
}

/** How many children are still owned; tests assert it returns to zero. */
export function running(): number {
  return registry.size
}
