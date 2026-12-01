// Which of OpenCode's instruction files Vibe already holds (ARCHITECTURE §3.2).
//
// OpenCode renders each instruction file into the system prompt as an
// `Instructions from: <path>` block; Vibe loads the same AGENTS.md files itself and
// composes them into its own system prompt, so forwarding every block says everything
// twice. Only the files Vibe loads are dropped. Anything this module does not
// recognise is forwarded unchanged: a duplicate costs tokens, a wrongly dropped
// instruction costs the model the rules it was given.

import { homedir } from "node:os"
import { basename, isAbsolute, join, relative, resolve } from "node:path"

const HEADER = "Instructions from: "
const AGENTS = "agents.md"

export interface InstructionSources {
  /** The session directory: Vibe loads the AGENTS.md files of this tree, and of its parents. */
  readonly cwd: string
  /** Vibe's own home (`VIBE_HOME`, else `~/.vibe`): it loads `<vibeHome>/AGENTS.md`. */
  readonly vibeHome: string
  /** OpenCode's config home, whose `AGENTS.md` Vibe never loads. */
  readonly opencodeConfig: string
}

/** The sources for one session, or `undefined` when there is no directory to compare against. */
export function instructionSources(env: NodeJS.ProcessEnv, cwd?: string): InstructionSources | undefined {
  if (cwd === undefined) return undefined
  const home = homedir()
  const configHome = env.XDG_CONFIG_HOME || join(home, ".config")
  return {
    cwd,
    vibeHome: env.VIBE_HOME || join(home, ".vibe"),
    opencodeConfig: join(configHome, "opencode"),
  }
}

/** Whether `path` sits at or under `directory`, compared on absolute paths. */
function within(directory: string, path: string): boolean {
  const step = relative(resolve(directory), resolve(path))
  return step.length === 0 || (!step.startsWith("..") && !isAbsolute(step))
}

/** Whether `directory` sits under `path`'s directory: the trust root may be above cwd. */
function above(path: string, directory: string): boolean {
  const parent = resolve(path, "..")
  return within(parent, directory)
}

/**
 * Whether Vibe 3.2.0 reads this file itself (vibe/core/config/harness_files/
 * _harness_manager.py:274-282,335-352 and vibe/app_server/_agents_md_hooks.py:79).
 */
function loadedByVibe(path: string, sources: InstructionSources): boolean {
  if (basename(path).toLowerCase() !== AGENTS) return false
  // OpenCode's own config home is Vibe's never: it reads <VIBE_HOME>, not ~/.config.
  if (within(sources.opencodeConfig, path)) return false
  return (
    within(sources.cwd, path) ||
    above(path, sources.cwd) ||
    within(sources.vibeHome, path)
  )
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
 * Drops the `Instructions from:` blocks whose file Vibe already holds. Returns the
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
    // One dropped block leaves one separator behind; drop exactly that one.
    if (lines[index] === "") index += 1
  }
  return changed ? kept.join("\n").trim() : text
}
