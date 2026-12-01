// Which of OpenCode's instruction files Vibe is certain to load (ARCHITECTURE §3.2).
//
// OpenCode renders each instruction file into the system prompt as an
// `Instructions from: <path>` block; Vibe loads AGENTS.md itself and composes it into its
// own system prompt, so forwarding every block says everything twice. Only the files Vibe
// is certain to have read are dropped, and there are exactly two:
//
//   - `<cwd>/AGENTS.md`, the session directory's own file;
//   - `<VIBE_HOME>/AGENTS.md` (`VIBE_HOME`, else `~/.vibe`), the user doc.
//
// An ancestor of cwd is not certain. Vibe walks from the project root up to
// `find_trust_root(root) or root` (vibe/core/config/harness_files/_harness_manager.py:
// 335-351, vibe/core/trusted_folders.py:408), so a parent's file is read only when an
// explicitly trusted ancestor exists in Vibe's own trust store — state this plugin cannot
// see. A subdirectory's file is read too, but lazily, when the model reads a file beneath
// it (vibe/app_server/_agents_md_hooks.py), not when the session starts. Both are forwarded
// unchanged, and so is anything this module does not recognise: a relative path, a header
// with no path, text with no header at all. A duplicate costs tokens; a wrongly dropped
// instruction changes behaviour, so the doubt goes to the model.

import { homedir } from "node:os"
import { basename, isAbsolute, join, relative, resolve } from "node:path"

const HEADER = "Instructions from: "
const AGENTS = "AGENTS.md"
const WINDOWS = process.platform === "win32"

export interface InstructionSources {
  /** The session directory: Vibe loads exactly `AGENTS.md` here, never above or below it. */
  readonly cwd: string
  /** Vibe's own home (`VIBE_HOME`, else `~/.vibe`): it loads exactly `AGENTS.md` here. */
  readonly vibeHome: string
  /** OpenCode's config home, whose `AGENTS.md` is never the user doc. */
  readonly opencodeConfig: string
}

/** The sources for one session, or `undefined` when there is no directory to compare against. */
export function instructionSources(env: NodeJS.ProcessEnv, cwd?: string): InstructionSources | undefined {
  if (cwd === undefined) return undefined
  const home = homedir()
  const configHome = env.XDG_CONFIG_HOME || join(home, ".config")
  return {
    cwd,
    vibeHome: resolveVibeHome(env.VIBE_HOME, cwd),
    opencodeConfig: join(configHome, "opencode"),
  }
}

/**
 * Vibe's home, resolved the way Vibe resolves it: `Path(vibe_home).expanduser().resolve()`
 * (vibe/utils/vibe_home.py:15-19). A leading `~` is this user's home, and a relative value
 * is resolved against the process's own directory — the session directory, which is the cwd
 * this plugin spawns the child in — not against whichever directory the plugin was started
 * from. Comparing an unexpanded home would keep the user doc, the fail-safe direction, at
 * the price of saying everything twice.
 */
function resolveVibeHome(raw: string | undefined, cwd: string): string {
  if (raw === undefined || raw.length === 0) return join(homedir(), ".vibe")
  const home = homedir()
  const expanded =
    raw === "~" ? home : raw.startsWith("~/") || raw.startsWith("~\\") ? join(home, raw.slice(2)) : raw
  return resolve(cwd, expanded)
}

/** Whether `path` sits at or under `directory`, compared on absolute paths. */
function within(directory: string, path: string): boolean {
  const step = relative(resolve(directory), resolve(path))
  return step.length === 0 || (!step.startsWith("..") && !isAbsolute(step))
}

/**
 * Whether `path` is exactly `directory`'s own `AGENTS.md`, compared the way its filesystem
 * compares names: Windows resolves either spelling to the same file, POSIX does not.
 */
function ownAgents(directory: string, path: string): boolean {
  const own = resolve(directory, AGENTS)
  const other = resolve(path)
  return WINDOWS ? own.toLowerCase() === other.toLowerCase() : own === other
}

/**
 * Whether Vibe 3.2.0 is certain to read this file itself: the session directory's own
 * `AGENTS.md`, and the user doc at `<VIBE_HOME>/AGENTS.md` (vibe/core/config/harness_files/
 * _harness_manager.py:272-282, vibe/core/trusted_folders.py:408).
 */
function loadedByVibe(path: string, sources: InstructionSources): boolean {
  if (basename(path).toLowerCase() !== AGENTS.toLowerCase()) return false
  // OpenCode's own config home is Vibe's never: it reads <VIBE_HOME>, not ~/.config. Kept
  // even when a session happens to run there, which is the fail-safe side of the trade.
  if (within(sources.opencodeConfig, path)) return false
  return ownAgents(sources.cwd, path) || ownAgents(sources.vibeHome, path)
}

/**
 * Whether the line at `index` starts an instruction block. Only at line 0 or directly
 * after an empty line: OpenCode joins its blocks with `\n\n`, so any other match is a
 * line of somebody's content that happens to begin with the same words, and cutting to
 * the next header from there would delete real instructions.
 */
function startsBlock(lines: ReadonlyArray<string>, index: number): boolean {
  return lines[index]!.startsWith(HEADER) && (index === 0 || lines[index - 1] === "")
}

/**
 * Drops the `Instructions from:` blocks whose file Vibe is certain to hold. Returns the
 * input unchanged when there is nothing to drop or the layout is not the one OpenCode
 * writes, so a caller can forward the result unconditionally.
 */
export function stripLoadedInstructions(text: string, sources: InstructionSources): string {
  if (!text.includes(HEADER)) return text
  const lines = text.split("\n")
  const kept: string[] = []
  let changed = false
  let index = 0
  while (index < lines.length) {
    if (!startsBlock(lines, index)) {
      kept.push(lines[index]!)
      index += 1
      continue
    }
    let end = index + 1
    while (end < lines.length && !startsBlock(lines, end)) end += 1
    const path = lines[index]!.slice(HEADER.length).trim()
    if (!isAbsolute(path) || !loadedByVibe(path, sources)) {
      kept.push(...lines.slice(index, end))
      index = end
      continue
    }
    changed = true
    index = end
  }
  return changed ? kept.join("\n").trim() : text
}
