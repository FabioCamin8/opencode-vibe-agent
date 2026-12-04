// OpenCode's instruction files reach Vibe twice unless one copy is removed: OpenCode
// renders them into the system prompt, and Vibe loads the same AGENTS.md files itself
// (ARCHITECTURE §3.2). Only the files Vibe loads are dropped, and only where the text
// is exactly the file's own content, so nothing OpenCode appends after the last file
// block can be lost. A shape this build does not recognise is forwarded unchanged.

import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { instructionSources, stripLoadedInstructions } from "../src/model/instructions.ts"
import { transcript } from "../src/model/prompt.ts"

// Real files in the run's temp root (`test/lib/temp-root.ts` redirects `tmpdir()`):
// the strip compares against what is on disk now, so there is nothing to fake.
const ROOT = mkdtempSync(join(tmpdir(), "vibe-instructions-"))
const CWD = join(ROOT, "app")
const VIBE_HOME = join(ROOT, "vibe-home")
const OPENCODE = join(ROOT, "xdg", "opencode")
// The session directory is trusted here, because that is the only status under which
// Vibe reads `<cwd>/AGENTS.md` itself (ARCHITECTURE §3.2).
const SOURCES = { cwd: CWD, vibeHome: VIBE_HOME, opencodeConfig: OPENCODE, projectTrusted: true }
const UNTRUSTED = { ...SOURCES, projectTrusted: false }

/** Writes a file the strip may read, creating its directory. */
function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, "utf8")
}

function block(path: string, content: string): string {
  return `Instructions from: ${path}\n${content}`
}

/** What OpenCode's `Instructions.join` produces: the parts, joined with a blank line. */
function system(...parts: string[]): string {
  return parts.join("\n\n")
}

// The shape OpenCode 2.4.2 renders, in order (`session/context.ts:211-224`): the global
// instruction file, then the project's, then the date, the environment and — last, with
// no header of its own — the selected agent's instructions.
const DATE = "Today's date: 2026-12-01."
const ENVIRONMENT =
  "Here is some useful information about the environment you are running in:\n" +
  "<env>\n" +
  `  Working directory: ${CWD}\n` +
  "  Platform: win32\n" +
  "</env>"
const AGENT = "You are the oracle agent. Follow these instructions while you are the oracle agent:\n\nNEVER EDIT FILES."

/** The project block exactly as OpenCode renders it from the file on disk. */
function projectBlock(): string {
  return block(join(CWD, "AGENTS.md"), "PROJECT RULES")
}

describe("instruction de-duplication", () => {
  test("the project AGENTS.md is dropped and the date, environment and agent text after it survive", () => {
    write(join(OPENCODE, "AGENTS.md"), "GLOBAL RULES")
    write(join(CWD, "AGENTS.md"), "PROJECT RULES")
    const text = system(
      block(join(OPENCODE, "AGENTS.md"), "GLOBAL RULES"),
      projectBlock(),
      DATE,
      ENVIRONMENT,
      AGENT,
    )
    const stripped = stripLoadedInstructions(text, SOURCES)
    // Exactly the input minus the one block and its joining blank line: every byte
    // OpenCode appended after the last file block is still there.
    expect(stripped).toBe(system(block(join(OPENCODE, "AGENTS.md"), "GLOBAL RULES"), DATE, ENVIRONMENT, AGENT))
    expect(stripped).not.toContain("PROJECT RULES")
    expect(stripped).toContain(AGENT)
  })

  test("a block whose text is not the file's content now is forwarded unchanged", () => {
    write(join(CWD, "AGENTS.md"), "CURRENT CONTENT")
    // A stale render: the file changed between the render and this request.
    const text = system(block(join(CWD, "AGENTS.md"), "STALE CONTENT"), DATE, ENVIRONMENT, AGENT)
    expect(stripLoadedInstructions(text, SOURCES)).toBe(text)
  })

  test("the project block goes only when Vibe reported the directory trusted", () => {
    write(join(CWD, "AGENTS.md"), "PROJECT RULES")
    const text = system(projectBlock(), DATE, AGENT)
    expect(stripLoadedInstructions(text, SOURCES)).toBe(system(DATE, AGENT))
    // Every other answer — `untrusted`, `session`, a status this build does not know, or
    // no answer at all — keeps the block: Vibe then never read the file, so the copy
    // OpenCode rendered is the only copy (ARCHITECTURE §3.2). A duplicate costs tokens; a
    // wrong drop loses the project's instructions, which is the failure Task 9 measured.
    expect(stripLoadedInstructions(text, UNTRUSTED)).toBe(text)
  })

  test("the user doc is dropped whatever the directory's trust says", () => {
    // `load_user_doc` reads `<VIBE_HOME>/AGENTS.md` whenever the `user` source is on
    // (vibe/core/config/harness_files/_harness_manager.py:274-282), and `vibe-acp`
    // initialises that manager with `("user", "project")` (vibe/acp/entrypoint.py:124).
    // Trust gates the project layer, never the user doc.
    write(join(VIBE_HOME, "AGENTS.md"), "USER DOC")
    const text = system(block(join(VIBE_HOME, "AGENTS.md"), "USER DOC"), DATE)
    expect(stripLoadedInstructions(text, UNTRUSTED)).toBe(DATE)
  })

  test("an unreadable file is forwarded unchanged", () => {
    // The file is gone between OpenCode's render and this request, so there is nothing
    // to compare the block against.
    rmSync(join(CWD, "AGENTS.md"), { force: true })
    const text = system(projectBlock(), DATE, AGENT)
    expect(stripLoadedInstructions(text, SOURCES)).toBe(text)
  })

  test("content with blank lines and a line starting `Instructions from: ` is one block", () => {
    // The project file itself quotes the header format after a blank line. The block's
    // extent comes from the file's own content, so the quote cannot cut it short.
    const content = [
      "Line one",
      "",
      `Instructions from: ${join(CWD, "AGENTS.md")}`,
      "more text",
      "",
      "after a blank line",
    ].join("\n")
    write(join(CWD, "AGENTS.md"), content)
    expect(
      stripLoadedInstructions(system(block(join(CWD, "AGENTS.md"), content), DATE, AGENT), SOURCES),
    ).toBe(system(DATE, AGENT))

    // The same quoted header inside a block that is kept deletes nothing after it: the
    // text there does not equal that file's content.
    write(join(CWD, "other", "AGENTS.md"), content)
    const kept = block(join(CWD, "other", "AGENTS.md"), `first line\n\nInstructions from: ${join(CWD, "AGENTS.md")}\nAFTER-THE-QUOTE`)
    expect(stripLoadedInstructions(system(kept, DATE, AGENT), SOURCES)).toBe(system(kept, DATE, AGENT))
  })

  test("a block that reaches the end of the text takes its joining blank line with it", () => {
    write(join(CWD, "AGENTS.md"), "PROJECT RULES")
    expect(stripLoadedInstructions(system(DATE, projectBlock()), SOURCES)).toBe(DATE)
    // Nothing but the block: no text is left to forward, so the caller drops the message.
    expect(stripLoadedInstructions(projectBlock(), SOURCES)).toBe("")
  })

  test("the user doc is dropped: the one AGENTS.md Vibe reads outside the tree", () => {
    write(join(VIBE_HOME, "AGENTS.md"), "USER DOC")
    expect(stripLoadedInstructions(system(block(join(VIBE_HOME, "AGENTS.md"), "USER DOC")), SOURCES)).toBe("")
    // Configured as an instruction file, the project's own file is dropped as well.
    write(join(CWD, "AGENTS.md"), "PROJECT RULES")
    expect(stripLoadedInstructions(system(projectBlock(), DATE, AGENT), SOURCES)).toBe(system(DATE, AGENT))
  })

  test("a CRLF file is dropped whether the render kept its endings or normalised them", () => {
    // OpenCode reads the file and joins it verbatim, but a runtime in the middle may
    // normalise line endings. Both describe the same instructions, so either matches;
    // the span removed is the one that was actually in the text.
    const crlf = "PROJECT RULES\r\nSECOND LINE\r\n"
    write(join(CWD, "AGENTS.md"), crlf)
    expect(stripLoadedInstructions(system(block(join(CWD, "AGENTS.md"), crlf), DATE, AGENT), SOURCES)).toBe(
      system(DATE, AGENT),
    )
    const lf = "PROJECT RULES\nSECOND LINE\n"
    expect(stripLoadedInstructions(system(block(join(CWD, "AGENTS.md"), lf), DATE, AGENT), SOURCES)).toBe(
      system(DATE, AGENT),
    )
    // A line ending is not whitespace to be skipped: every other difference is a
    // mismatch, and a mismatch is forwarded.
    const other = "PROJECT RULES\r\nSECOND LINE # changed\r\n"
    expect(stripLoadedInstructions(system(block(join(CWD, "AGENTS.md"), other), DATE, AGENT), SOURCES)).toBe(
      system(block(join(CWD, "AGENTS.md"), other), DATE, AGENT),
    )
  })

  test("a file without a trailing newline matches the block without one", () => {
    write(join(CWD, "AGENTS.md"), "PROJECT RULES")
    expect(stripLoadedInstructions(system(projectBlock(), DATE), SOURCES)).toBe(DATE)
    // A render carrying one extra newline still starts with exactly the file's content, so
    // the block goes; that newline is text after the block, and it stays.
    expect(stripLoadedInstructions(system(block(join(CWD, "AGENTS.md"), "PROJECT RULES\n"), DATE), SOURCES)).toBe(
      `\n${DATE}`,
    )
    // A file whose own content ends with that newline renders the same text, and the
    // trailing block case removes it with the block.
    write(join(CWD, "AGENTS.md"), "PROJECT RULES\n")
    expect(stripLoadedInstructions(system(DATE, block(join(CWD, "AGENTS.md"), "PROJECT RULES\n")), SOURCES)).toBe(DATE)
  })

  test("an empty instruction file is dropped with its header", () => {
    write(join(CWD, "AGENTS.md"), "")
    expect(stripLoadedInstructions(system(block(join(CWD, "AGENTS.md"), ""), DATE, AGENT), SOURCES)).toBe(
      system(DATE, AGENT),
    )
  })

  test("an ancestor's AGENTS.md is kept, because Vibe reads one only when it is trusted", () => {
    // Vibe walks from the project root up to `find_trust_root(root) or root`
    // (_harness_manager.py:335-351): a parent file is read only when an explicitly trusted
    // ancestor exists in Vibe's own trust store, which this plugin cannot see. Forwarding a
    // duplicate costs tokens; dropping a file Vibe never read changes behaviour.
    write(join(CWD, "AGENTS.md"), "PROJECT RULES")
    write(join(ROOT, "AGENTS.md"), "ABOVE CWD")
    const text = system(projectBlock(), block(join(ROOT, "AGENTS.md"), "ABOVE CWD"), DATE)
    expect(stripLoadedInstructions(text, SOURCES)).toBe(system(block(join(ROOT, "AGENTS.md"), "ABOVE CWD"), DATE))
  })

  test("a subdirectory AGENTS.md is kept, because Vibe injects those on a read, not at start", () => {
    const nested = join(CWD, "packages", "api", "AGENTS.md")
    write(nested, "NESTED")
    const text = system(block(nested, "NESTED"), DATE)
    expect(stripLoadedInstructions(text, SOURCES)).toBe(text)
  })

  test("another AGENTS.md under VIBE_HOME is kept: only the home's own file is the user doc", () => {
    const skills = join(VIBE_HOME, "skills", "AGENTS.md")
    write(skills, "VIBE SKILLS")
    write(join(VIBE_HOME, "AGENTS.md"), "USER DOC")
    const text = system(block(skills, "VIBE SKILLS"), block(join(VIBE_HOME, "AGENTS.md"), "USER DOC"))
    const stripped = stripLoadedInstructions(text, SOURCES)
    expect(stripped).toBe(block(skills, "VIBE SKILLS"))
  })

  test("a prompt with no header, or a header that is not an absolute path, is unchanged", () => {
    const plain = "You are OpenCode.\n\nNo instructions here."
    expect(stripLoadedInstructions(plain, SOURCES)).toBe(plain)
    // Fail safe: a shape this build does not recognise is forwarded exactly as it came.
    const relative = system(block("AGENTS.md", "RELATIVE"))
    expect(stripLoadedInstructions(relative, SOURCES)).toBe(relative)
    const empty = system("Instructions from:")
    expect(stripLoadedInstructions(empty, SOURCES)).toBe(empty)
  })

  test("a system message that strips to nothing is not forwarded at all", () => {
    write(join(CWD, "AGENTS.md"), "PROJECT RULES")
    const prompt: LanguageModelV3Prompt = [
      { role: "system", content: projectBlock() },
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ]
    const rendered = transcript(prompt, SOURCES)
    expect(rendered.seed).not.toContain("<opencode-system>")
    expect(rendered.seed).not.toContain("PROJECT RULES")
    expect(rendered.users).toHaveLength(1)
    // The note is the plugin's own paragraph, not the file's: with one the block stays,
    // holding the note alone, which is the difference between a seed that says where the
    // model runs and one that says nothing (§4.6).
    const noted = transcript(prompt, SOURCES, "NOTE")
    expect(noted.seed).toContain("<opencode-system>\nNOTE\n</opencode-system>")
    expect(noted.seed).not.toContain("PROJECT RULES")
  })

  test("a system message that was empty to begin with is forwarded, as 0.1.1 rendered it", () => {
    // Nothing was stripped from these, so nothing may vanish: the drop is for the message
    // that held nothing but the blocks Vibe already has, not for an empty one.
    const empty: LanguageModelV3Prompt = [
      { role: "system", content: "" },
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ]
    // Byte for byte what 0.1.1 rendered for it: the tag, an empty body, the tag.
    const rendered = transcript(empty, SOURCES)
    expect(rendered.seed).toContain("<opencode-system>\n\n</opencode-system>")
    expect(rendered.users).toHaveLength(1)
    // A whitespace-only message was forwarded before this change and still is.
    const blank = transcript(
      [
        { role: "system", content: "   " },
        { role: "user", content: [{ type: "text", text: "hello" }] },
      ],
      SOURCES,
    )
    expect(blank.seed).toContain("<opencode-system>")
  })

  test("without sources nothing is stripped, so the 0.1.1 render is unchanged", () => {
    write(join(CWD, "AGENTS.md"), "PROJECT RULES")
    const prompt: LanguageModelV3Prompt = [
      { role: "system", content: system(projectBlock(), DATE) },
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ]
    expect(transcript(prompt).seed).toContain("PROJECT RULES")
  })

  test("a `~` or relative VIBE_HOME names the user doc Vibe resolves", () => {
    // Vibe resolves its home with `Path(vibe_home).expanduser().resolve()`
    // (vibe/utils/vibe_home.py:15-19): `~` is this user's home, and a relative value is
    // resolved against the directory Vibe runs in, which is the session directory this
    // plugin spawns the child in. Compared unexpanded, the user doc would be forwarded a
    // second time — the fail-safe direction, at the cost of saying everything twice.
    const tilde = instructionSources({ VIBE_HOME: "~/.vibe-other" }, CWD)!
    write(join(tilde.vibeHome, "AGENTS.md"), "USER DOC")
    expect(tilde.vibeHome).toBe(resolve(homedir(), ".vibe-other"))
    expect(stripLoadedInstructions(block(join(tilde.vibeHome, "AGENTS.md"), "USER DOC"), tilde)).toBe("")
    const relative = instructionSources({ VIBE_HOME: "local-vibe" }, CWD)!
    write(join(relative.vibeHome, "AGENTS.md"), "USER DOC")
    expect(relative.vibeHome).toBe(resolve(CWD, "local-vibe"))
    expect(stripLoadedInstructions(block(join(relative.vibeHome, "AGENTS.md"), "USER DOC"), relative)).toBe("")
    // A bare `~` is the home itself, and an empty value is unset, as Vibe reads it.
    expect(instructionSources({ VIBE_HOME: "~" }, CWD)!.vibeHome).toBe(resolve(homedir()))
    expect(instructionSources({ VIBE_HOME: "" }, CWD)!.vibeHome).toBe(join(homedir(), ".vibe"))
  })

  test("the sources are built from the child's own environment", () => {
    const custom = join(tmpdir(), "custom-vibe")
    const built = instructionSources({ VIBE_HOME: custom, XDG_CONFIG_HOME: "C:/xdg" }, CWD)
    expect(built).toEqual({
      cwd: CWD,
      vibeHome: custom,
      opencodeConfig: join("C:/xdg", "opencode"),
      projectTrusted: false,
    })
    // No cwd is no session to compare against: nothing is stripped.
    expect(instructionSources({}, undefined)).toBeUndefined()
    // The defaults are the ones Vibe itself resolves: `~/.vibe` and `~/.config`.
    expect(instructionSources({}, CWD)).toEqual({
      cwd: CWD,
      vibeHome: join(homedir(), ".vibe"),
      opencodeConfig: join(homedir(), ".config", "opencode"),
      projectTrusted: false,
    })
    // Only Vibe's own `trusted` loads the project layer: `session` (an in-memory decision
    // for this run) and `untrusted` do not reach this comparison, and an answer that never
    // came is not evidence either. The conservative side is keeping the block.
    expect(instructionSources({}, CWD, "trusted")!.projectTrusted).toBe(true)
    for (const status of ["session", "untrusted"] as const) {
      expect(instructionSources({}, CWD, status)!.projectTrusted).toBe(false)
    }
    expect(instructionSources({}, CWD, undefined)!.projectTrusted).toBe(false)
  })
})
