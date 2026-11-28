// Child process management (SPEC §11).
//
// Args array, no shell, `windowsHide`, one registry shared by every generation
// and the discovery process so a dispose or a plugin reload can stop them all.
// Shutdown is stdin EOF → wait for exit → `taskkill /pid <pid> /T /F`.

import { spawn as nodeSpawn, spawnSync, type ChildProcess } from "node:child_process"

export const SHUTDOWN_GRACE_MS = 2_000

const registry = new Set<ChildProcess>()
let exitHook = false

function installExitHook() {
  if (exitHook) return
  exitHook = true
  process.once("exit", () => {
    for (const child of registry) killTree(child)
  })
}

export interface SpawnInput {
  readonly binary: string
  readonly args?: readonly string[]
  readonly cwd: string
  readonly env: Record<string, string>
}

export function spawn(input: SpawnInput): ChildProcess {
  const child = nodeSpawn(input.binary, [...(input.args ?? [])], {
    cwd: input.cwd,
    env: input.env,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
  })
  registry.add(child)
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

function killTree(child: ChildProcess) {
  const pid = child.pid
  if (pid === undefined) return
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" })
    return
  }
  try {
    child.kill("SIGKILL")
  } catch {
    // Already gone.
  }
}

/** stdin EOF, a bounded wait, then the whole process tree. */
export async function stop(child: ChildProcess, grace = SHUTDOWN_GRACE_MS): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    registry.delete(child)
    return
  }
  const exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve()
      return
    }
    child.once("exit", () => resolve())
  })
  try {
    child.stdin?.end()
  } catch {
    // A closed stdin is fine.
  }
  const timedOut = await Promise.race([exited.then(() => false), delay(grace).then(() => true)])
  if (timedOut) {
    killTree(child)
    await Promise.race([exited, delay(grace)])
  }
  registry.delete(child)
}

export function running(): number {
  return registry.size
}

export async function stopAll(): Promise<void> {
  const children = [...registry]
  await Promise.all(children.map((child) => stop(child)))
  registry.clear()
}
