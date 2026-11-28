// Child process management (SPEC §11).
//
// Args array, no shell, `windowsHide`, one registry shared by every generation,
// the discovery process and every plugin reload: the registry lives on
// `globalThis`, so a hot re-import cannot lose ownership of a running child.
// Shutdown is stdin EOF → bounded wait → whole-tree kill, and a kill that cannot
// be confirmed stays in the registry instead of being forgotten (Paladin M3,
// Oracle review 4, Blocker 5).

import { spawn as nodeSpawn, spawnSync, type ChildProcess } from "node:child_process"

export const SHUTDOWN_GRACE_MS = 2_000

const REGISTRY = Symbol.for("opencode.vibe-agent.children")
type Registry = Map<ChildProcess, string>
const registry: Registry = ((Object(globalThis) as Record<symbol, unknown>)[REGISTRY] ??= new Map()) as Registry
let exitHook = false

function installExitHook() {
  if (exitHook) return
  exitHook = true
  process.once("exit", () => {
    for (const child of registry.keys()) killTree(child)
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
  const child = nodeSpawn(input.binary, [...(input.args ?? [])], {
    cwd: input.cwd,
    env: input.env,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
    // A process group makes the POSIX fallback kill the tree, not just the root.
    detached: process.platform !== "win32",
  })
  registry.set(child, input.owner ?? DEFAULT_OWNER)
  installExitHook()
  child.once("exit", () => registry.delete(child))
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
  /** The child is confirmed gone. */
  readonly confirmed: boolean
  /** What could not be guaranteed, for the diagnostic log. */
  readonly note?: string
}

function killTree(child: ChildProcess): Teardown {
  const pid = child.pid
  if (pid === undefined) return { confirmed: true }
  if (!alive(pid)) return { confirmed: true }
  if (process.platform === "win32") {
    // `taskkill /T /F` on the recorded root. Its exit status is checked, and the
    // root is polled afterwards; descendants beyond the root cannot be
    // enumerated from the public Node API without helper processes, so a root
    // that has already exited is reported as unconfirmed instead of assumed.
    const result = spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
      timeout: 10_000,
    })
    if (alive(pid)) {
      return {
        confirmed: false,
        note: `taskkill exited ${String(result.status)} and ${pid} is still alive`,
      }
    }
    if (result.status !== 0) {
      return { confirmed: true, note: `taskkill reported ${String(result.status)}; ${pid} is gone` }
    }
    return {
      confirmed: true,
      note: "descendants of the recorded root were not enumerable; taskkill /T reported success",
    }
  }
  try {
    // The child was spawned detached, so its pid is its process group id.
    process.kill(-pid, "SIGKILL")
    return { confirmed: !alive(pid), note: "process group signalled" }
  } catch {
    try {
      child.kill("SIGKILL")
    } catch {
      // Already gone.
    }
    return { confirmed: !alive(pid), note: "process group unavailable; only the root was signalled" }
  }
}

/** stdin EOF, a bounded wait, then the whole process tree. */
export async function stop(child: ChildProcess, grace = SHUTDOWN_GRACE_MS): Promise<Teardown> {
  const exited = () => child.exitCode !== null || child.signalCode !== null
  if (exited()) {
    registry.delete(child)
    return { confirmed: true }
  }
  const pid = child.pid
  const gone = new Promise<void>((resolve) => {
    child.once("exit", () => resolve())
  })
  try {
    child.stdin?.end()
  } catch {
    // A closed stdin is fine.
  }
  let note: string | undefined
  if (!(await within(gone, grace))) {
    const teardown = killTree(child)
    note = teardown.note
    if (!teardown.confirmed) return { confirmed: false, ...(note === undefined ? {} : { note }) }
    // Wait for the actual termination the signal promised.
    await within(gone, grace)
  }
  if (pid !== undefined && !(await terminated(pid))) {
    const reason = note ?? `${pid} survived teardown`
    return { confirmed: false, note: reason }
  }
  registry.delete(child)
  return { confirmed: true, ...(note === undefined ? {} : { note }) }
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
  const children = [...registry].filter(([, candidate]) => owner === undefined || candidate === owner)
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
