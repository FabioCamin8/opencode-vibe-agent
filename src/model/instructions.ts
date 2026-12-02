// Which of OpenCode's instruction files Vibe is certain to load (ARCHITECTURE §3.2).
//
// OpenCode renders each instruction file into the system prompt as an
// `Instructions from: <path>` block; Vibe loads AGENTS.md itself and composes it into its
// own system prompt, so forwarding every block says everything twice. Only the files Vibe
// is certain to have read are dropped, and there are exactly two:
//
//   - `<cwd>/AGENTS.md`, the session directory's own file — but only when the session's
//     latest `session/new` or `session/load` answer reported that directory `trusted`
//     in `_meta.workspace_trust.status` (vibe/acp/agent.py:1840-1851). Vibe builds the
//     project layer from a trusted cwd alone, so an untrusted or unreported directory
//     reaches no project file at all, and dropping the block there loses the project's
//     instructions instead of de-duplicating them
//     (vibe/core/config/harness_files/_harness_manager.py:140-153). A `session` status
//     does load the file too — the trust store counts a session decision as trusted
//     (vibe/core/trusted_folders.py:359-374) — and the block is kept anyway: only the
//     durable `trusted` report is taken as proof, so that case costs a duplicate rather
//     than ever risking a loss;
//   - `<VIBE_HOME>/AGENTS.md` (`VIBE_HOME`, else `~/.vibe`), the user doc, which
//     `load_user_doc` reads whenever the `user` source is on (same file, 274-282) — the
//     source `vibe-acp` always initialises it with (vibe/acp/entrypoint.py:124), so it
//     needs no trust report.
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
//
// A block has no delimiter of its own. OpenCode joins the parts of one system message with
// "\n\n" and appends the date, the environment and the selected agent's instructions after
// the last file block, so a block that ran "to the next header or the end" would delete
// all of them. Its extent is therefore the text OpenCode is known to have written for that
// file: `Instructions from: <path>` followed by exactly what that file holds now. Anything
// else at that position — a stale render, an unreadable file, a byte that differs — is
// forwarded untouched, and only the matched span plus its joining blank line is removed.
//
// Two differences are absorbed on purpose. Line endings are compared either way, because
// a read path between the file and the prompt may normalise CRLF to LF while the block
// still describes the same instructions; the span removed is the one that was actually in
// the text. A leading byte-order mark is absorbed for the same reason — a decoder may drop
// it. Nothing else is: a trailing newline belongs to the content, so a file that ends with
// one renders a block that ends with one, and a prompt carrying an extra newline the file
// does not have is a mismatch.

import { readFileSync } from "node:fs"
import type { WorkspaceTrust } from "../acp/client.ts"
import { homedir } from "node:os"
import { basename, isAbsolute, join, relative, resolve } from "node:path"

const HEADER = "Instructions from: "
/** How OpenCode joins the parts of one system message (`config/plugin/instruction.ts`). */
const JOINER = "\n\n"
const AGENTS = "AGENTS.md"
const BOM = 0xfeff
const WINDOWS = process.platform === "win32"

export interface InstructionSources {
  /** The session directory: Vibe loads exactly `AGENTS.md` here, and only when trusted. */
  readonly cwd: string
  /** Vibe's own home (`VIBE_HOME`, else `~/.vibe`): it loads exactly `AGENTS.md` here. */
  readonly vibeHome: string
  /** OpenCode's config home, whose `AGENTS.md` is never the user doc. */
  readonly opencodeConfig: string
  /**
   * Whether the session's latest `session/new` or `session/load` answer said this
   * directory is `trusted` — the only status under which Vibe reads `<cwd>/AGENTS.md`
   * (vibe/core/config/harness_files/_harness_manager.py:140-153). `false` unless it did:
   * another status, no `_meta`, or no answer yet keeps the block.
   */
  readonly projectTrusted: boolean
}

/**
 * The sources for one session, or `undefined` when there is no directory to compare
 * against. `trust` is the raw `_meta.workspace_trust.status` of that session's latest
 * `session/new` or `session/load` answer, if any.
 */
export function instructionSources(
  env: NodeJS.ProcessEnv,
  cwd?: string,
  trust?: WorkspaceTrust,
): InstructionSources | undefined {
  if (cwd === undefined) return undefined
  const home = homedir()
  const configHome = env.XDG_CONFIG_HOME || join(home, ".config")
  return {
    cwd,
    vibeHome: resolveVibeHome(env.VIBE_HOME, cwd),
    opencodeConfig: join(configHome, "opencode"),
    // Vibe's own literal, and nothing looser: a status it may add, a spelling it may
    // change, or an answer that never came all mean "not proven loaded".
    projectTrusted: trust === "trusted",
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
 * The file Vibe 3.2.0 is certain to read itself for this rendered path, or `undefined`:
 * the session directory's own `AGENTS.md` when the session reported that directory
 * trusted, and the user doc at `<VIBE_HOME>/AGENTS.md`, which is not trust-gated
 * (vibe/core/config/harness_files/_harness_manager.py:140-153, 274-282). The returned
 * path is the absolute one to read, so a spelling difference on Windows cannot make the
 * comparison fail at the filesystem.
 */
function loadedFile(path: string, sources: InstructionSources): string | undefined {
  if (basename(path).toLowerCase() !== AGENTS.toLowerCase()) return undefined
  // OpenCode's own config home is Vibe's never: it reads <VIBE_HOME>, not ~/.config. Kept
  // even when a session happens to run there, which is the fail-safe side of the trade.
  if (within(sources.opencodeConfig, path)) return undefined
  if (sources.projectTrusted && ownAgents(sources.cwd, path)) return resolve(sources.cwd, AGENTS)
  if (ownAgents(sources.vibeHome, path)) return resolve(sources.vibeHome, AGENTS)
  return undefined
}

/**
 * The content variants one file may have been rendered as: itself, without a
 * byte-order mark, and with either line ending. Anything else is a mismatch.
 */
function contentVariants(content: string): string[] {
  const bare = content.charCodeAt(0) === BOM ? content.slice(1) : content
  const unix = bare.replaceAll("\r\n", "\n")
  return [...new Set([content, bare, unix, unix.replaceAll("\n", "\r\n")])]
}

/** The current content of `file`, or `undefined` when it cannot be read now. */
function currentContent(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return undefined
  }
}

/**
 * Where the block starting at `at` ends, or `undefined` when the text there is not exactly
 * this file's rendering. The header line is taken from the text itself, so its own line
 * ending is whatever OpenCode wrote.
 */
function blockEnd(text: string, at: number, sources: InstructionSources): number | undefined {
  const lineEnd = text.indexOf("\n", at)
  // A header with no line after it holds no content and no join: nothing to match.
  if (lineEnd < 0) return undefined
  const line = text.slice(at, lineEnd)
  const path = line.slice(HEADER.length).trim()
  if (!isAbsolute(path)) return undefined
  const file = loadedFile(path, sources)
  if (file === undefined) return undefined
  const content = currentContent(file)
  if (content === undefined) return undefined
  const head = `${line}\n`
  for (const variant of contentVariants(content)) {
    if (text.startsWith(head + variant, at)) return at + head.length + variant.length
  }
  return undefined
}

/**
 * Drops the `Instructions from:` blocks whose file Vibe is certain to hold, and nothing
 * else. Returns the input unchanged when there is nothing to drop or the text is not the
 * layout OpenCode writes, so a caller can forward the result unconditionally.
 */
export function stripLoadedInstructions(text: string, sources: InstructionSources): string {
  if (!text.includes(HEADER)) return text
  let out = ""
  let cursor = 0
  let scan = 0
  let changed = false
  for (;;) {
    const at = text.indexOf(HEADER, scan)
    if (at < 0) break
    scan = at + HEADER.length
    // A block starts at line 0 or directly after a blank line: the only shape OpenCode
    // writes, which also keeps a header quoted inside a paragraph out of the scan.
    if (at !== 0 && !text.startsWith(JOINER, at - 2)) continue
    const end = blockEnd(text, at, sources)
    if (end === undefined) continue
    if (text.startsWith(JOINER, end)) {
      out += text.slice(cursor, at)
      cursor = end + JOINER.length
    } else if (end === text.length) {
      // The last block: the blank line that joined it to what came before goes with it,
      // because there is no following part to keep apart from it.
      out += text.slice(cursor, at >= JOINER.length ? at - JOINER.length : 0)
      cursor = end
    } else {
      // Something OpenCode never writes sits right after the block: forward it untouched.
      continue
    }
    changed = true
    scan = cursor
  }
  return changed ? out + text.slice(cursor) : text
}
