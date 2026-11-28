// Find the installed `vibe-acp`. Never downloads anything (SPEC §3).
//
// Order: option → VIBE_ACP_PATH → PATH → ~/.t3/tools/mistral-vibe/<newest>/<platform>
// → uv tool dir. Everything is injectable so tests stay on the local filesystem.

import { existsSync, readdirSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"

export interface LocateOptions {
  /** Absolute path from the plugin's own options. */
  readonly binary?: string
  readonly env?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
  readonly home?: string
}

const EXE = process.platform === "win32" ? "vibe-acp.exe" : "vibe-acp"

/**
 * A candidate is only usable if it resolves to a canonical absolute path: an
 * automatic choice must not depend on the working directory or on a link an
 * unprivileged writer can replace (Paladin H3).
 */
function canonical(path: string): string | undefined {
  if (!isAbsolute(path)) return undefined
  try {
    if (!statSync(path).isFile()) return undefined
    const real = realpathSync(path)
    return isAbsolute(real) ? real : undefined
  } catch {
    return undefined
  }
}

/**
 * Automatic candidates must also be writable only by this user: a PATH or tool
 * directory another principal can write is not a trusted install root (Paladin
 * H3). Windows ACLs are not readable without native code, so this cannot be
 * checked there and is reported as a known gap.
 */
function trusted(path: string): boolean {
  if (process.platform === "win32") return true
  try {
    const stats = statSync(path)
    const uid = process.getuid?.()
    if (uid !== undefined && stats.uid !== uid) return false
    return (stats.mode & 0o022) === 0
  } catch {
    return false
  }
}

function fromPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const pathValue = env.PATH ?? env.Path ?? env.path ?? ""
  const separator = platform === "win32" ? ";" : ":"
  for (const directory of pathValue.split(separator)) {
    // A relative PATH entry is resolved against this process's cwd, not the
    // child's: it is never trusted for an automatic choice.
    if (!directory || !isAbsolute(directory)) continue
    for (const name of platform === "win32" ? [EXE, "vibe-acp"] : ["vibe-acp"]) {
      const candidate = canonical(join(directory, name))
      if (candidate && trusted(candidate)) return candidate
    }
  }
  return undefined
}

function fromT3Tools(home: string, platform: NodeJS.Platform): string | undefined {
  const root = join(home, ".t3", "tools", "mistral-vibe")
  if (!existsSync(root)) return undefined
  const versions = readdirSync(root)
    .filter((entry) => {
      try {
        return statSync(join(root, entry)).isDirectory()
      } catch {
        return false
      }
    })
    .sort(compareVersionsDescending)
  for (const version of versions) {
    const versionDir = join(root, version)
    const platforms = readdirSync(versionDir).filter((entry) => {
      try {
        return statSync(join(versionDir, entry)).isDirectory()
      } catch {
        return false
      }
    })
    // Newest install first; the platform directory name is not ours to predict.
    for (const candidatePlatform of platforms) {
      for (const name of platform === "win32" ? [EXE, "vibe-acp"] : ["vibe-acp"]) {
        const candidate = canonical(join(versionDir, candidatePlatform, name))
        if (candidate && trusted(candidate)) return candidate
      }
    }
  }
  return undefined
}

function fromUv(home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const names = platform === "win32" ? [EXE, "vibe-acp"] : ["vibe-acp"]
  const directories = [
    join(home, ".local", "bin"),
    env.UV_TOOL_BIN_DIR,
    env.UV_TOOL_DIR ? join(env.UV_TOOL_DIR, "mistral-vibe") : undefined,
  ].filter((value): value is string => typeof value === "string" && value.length > 0)
  for (const directory of directories) {
    if (!isAbsolute(directory)) continue
    for (const name of names) {
      const candidate = canonical(join(directory, name))
      if (candidate && trusted(candidate)) return candidate
    }
  }
  return undefined
}

/** Sorts `3.1.4` above `3.1.10`? No: numeric segments, descending. */
function compareVersionsDescending(a: string, b: string): number {
  const split = (value: string) => value.split(/[.\-+]/).map((part) => (/^\d+$/.test(part) ? Number(part) : 0))
  const left = split(a)
  const right = split(b)
  const length = Math.max(left.length, right.length)
  for (let i = 0; i < length; i++) {
    const difference = (right[i] ?? 0) - (left[i] ?? 0)
    if (difference !== 0) return difference
  }
  return b.localeCompare(a)
}

export function locate(options: LocateOptions = {}): string | undefined {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()

  // An explicit absolute path is the operator's own choice; a relative one is
  // refused because it would resolve against an unrelated working directory.
  if (options.binary) return canonical(options.binary)
  const configured = env.VIBE_ACP_PATH
  if (configured) return canonical(configured)
  return fromPath(env, platform) ?? fromT3Tools(home, platform) ?? fromUv(home, env, platform)
}
