// OpenCode's instruction files reach Vibe twice unless one copy is removed: OpenCode
// renders them into the system prompt, and Vibe loads the same AGENTS.md files itself
// (ARCHITECTURE §3.2). Only the files Vibe loads are dropped, and a shape this build
// does not recognise is forwarded unchanged.

import { describe, expect, test } from "bun:test"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { instructionSources, stripLoadedInstructions } from "../src/model/instructions.ts"
import { transcript } from "../src/model/prompt.ts"

const CWD = join(tmpdir(), "vibe-project", "app")
const SOURCES = {
  cwd: CWD,
  vibeHome: join(tmpdir(), "vibe-home"),
  opencodeConfig: join(tmpdir(), "xdg", "opencode"),
}

function block(path: string, content: string): string {
  return `Instructions from: ${path}\n${content}`
}

/** What OpenCode's renderer produces: blocks joined with a blank line. */
function system(...blocks: string[]): string {
  return ["You are OpenCode, an agent.", ...blocks].join("\n\n")
}

describe("instruction de-duplication", () => {
  test("the project AGENTS.md is dropped and everything else is kept byte for byte", () => {
    const text = system(
      block(join(CWD, "AGENTS.md"), "PROJECT RULES"),
      block(join(tmpdir(), "notes", "CLAUDE.md"), "CLAUDE RULES"),
      block(join(SOURCES.opencodeConfig, "AGENTS.md"), "OPENCODE GLOBAL"),
      block(join(tmpdir(), "shared", "AGENTS.md"), "ELSEWHERE"),
    )
    const stripped = stripLoadedInstructions(text, SOURCES)
    expect(stripped).not.toContain("PROJECT RULES")
    // Anthropic-style CLAUDE.md, OpenCode's own config home and a file outside the
    // tree are never loaded by Vibe, so they stay.
    expect(stripped).toContain("CLAUDE RULES")
    expect(stripped).toContain("OPENCODE GLOBAL")
    expect(stripped).toContain("ELSEWHERE")
    expect(stripped.startsWith("You are OpenCode, an agent.")).toBe(true)
  })

  test("the user doc is dropped: the one AGENTS.md Vibe reads outside the tree", () => {
    const text = system(block(join(SOURCES.vibeHome, "AGENTS.md"), "USER DOC"))
    expect(stripLoadedInstructions(text, SOURCES)).toBe("You are OpenCode, an agent.")
  })

  test("an ancestor's AGENTS.md is kept, because Vibe reads one only when it is trusted", () => {
    // Vibe walks from the project root up to `find_trust_root(root) or root`
    // (_harness_manager.py:335-351): a parent file is read only when an explicitly trusted
    // ancestor exists in Vibe's own trust store, which this plugin cannot see. Forwarding a
    // duplicate costs tokens; dropping a file Vibe never read changes behaviour.
    const text = system(
      block(join(CWD, "AGENTS.md"), "PROJECT RULES"),
      block(join(tmpdir(), "vibe-project", "AGENTS.md"), "ABOVE CWD"),
    )
    const stripped = stripLoadedInstructions(text, SOURCES)
    expect(stripped).not.toContain("PROJECT RULES")
    expect(stripped).toContain("ABOVE CWD")
  })

  test("a subdirectory AGENTS.md is kept, because Vibe injects those on a read, not at start", () => {
    const text = system(block(join(CWD, "packages", "api", "AGENTS.md"), "NESTED"))
    expect(stripLoadedInstructions(text, SOURCES)).toBe(text)
  })

  test("another AGENTS.md under VIBE_HOME is kept: only the home's own file is the user doc", () => {
    const text = system(
      block(join(SOURCES.vibeHome, "skills", "AGENTS.md"), "VIBE SKILLS"),
      block(join(SOURCES.vibeHome, "AGENTS.md"), "USER DOC"),
    )
    const stripped = stripLoadedInstructions(text, SOURCES)
    expect(stripped).not.toContain("USER DOC")
    expect(stripped).toContain("VIBE SKILLS")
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

  test("a header-shaped line inside a kept block is content, not a header", () => {
    // A `CLAUDE.md` may quote this very format. The line only starts a block at line 0
    // or after a blank line, so the project block below is dropped and the quoted one
    // is kept with every line that follows it.
    const quoted = block(join(tmpdir(), "notes", "CLAUDE.md"), [
      "When you write instruction files, use this shape:",
      `Instructions from: ${join(CWD, "AGENTS.md")}`,
      "FOLLOWED-BY-TEXT",
    ].join("\n"))
    const text = system(block(join(CWD, "AGENTS.md"), "PROJECT RULES"), quoted)
    const stripped = stripLoadedInstructions(text, SOURCES)
    expect(stripped).not.toContain("PROJECT RULES")
    expect(stripped).toContain("When you write instruction files, use this shape:")
    // The quoted header itself is kept, because it is not where a block starts…
    expect(stripped).toContain(`Instructions from: ${join(CWD, "AGENTS.md")}`)
    // …so the line after it is not eaten.
    expect(stripped).toContain("FOLLOWED-BY-TEXT")
  })

  test("a system message that strips to nothing is not forwarded at all", () => {
    // Nothing but the block, so the strip leaves no text to forward.
    const prompt: LanguageModelV3Prompt = [
      { role: "system", content: block(join(CWD, "AGENTS.md"), "PROJECT RULES") },
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ]
    const rendered = transcript(prompt, SOURCES)
    expect(rendered.seed).not.toContain("<opencode-system>")
    expect(rendered.seed).not.toContain("PROJECT RULES")
    expect(rendered.users).toHaveLength(1)
  })

  test("without sources nothing is stripped, so the 0.1.1 render is unchanged", () => {
    const text = system(block(join(CWD, "AGENTS.md"), "PROJECT RULES"))
    const prompt: LanguageModelV3Prompt = [
      { role: "system", content: text },
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ]
    expect(transcript(prompt).seed).toContain("PROJECT RULES")
  })

  test("the sources are built from the child's own environment", () => {
    const built = instructionSources({ VIBE_HOME: "C:/custom-vibe", XDG_CONFIG_HOME: "C:/xdg" }, CWD)
    expect(built).toEqual({
      cwd: CWD,
      vibeHome: "C:/custom-vibe",
      opencodeConfig: join("C:/xdg", "opencode"),
    })
    // No cwd is no session to compare against: nothing is stripped.
    expect(instructionSources({}, undefined)).toBeUndefined()
    // The defaults are the ones Vibe itself resolves: `~/.vibe` and `~/.config`.
    expect(instructionSources({}, CWD)).toEqual({
      cwd: CWD,
      vibeHome: join(homedir(), ".vibe"),
      opencodeConfig: join(homedir(), ".config", "opencode"),
    })
  })
})
