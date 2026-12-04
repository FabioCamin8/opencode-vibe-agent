// What a later turn's prompt says (ARCHITECTURE §3.2).
//
// Vibe runs a command only when the prompt opens with one: `execute()` strips the text,
// takes the first whitespace-separated token, requires it to start with `/` and looks the
// name up in its own registry (vibe/acp/commands/controller.py:123-135). Every user
// message renders as `<user>…</user>`, so a registered command that travelled that way was
// answered as chat. A lone user message that *is* one of those commands therefore travels
// as the command line alone, and everything else keeps the wrapped render the lineage keys
// and the replay check hash.
//
// These call `transcript` and `followUp` directly: both are pure functions of the prompt,
// so no fake runtime is needed to pin what a follow-up sends.

import { describe, expect, test } from "bun:test"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { followUp, transcript } from "../src/model/prompt.ts"

/** A request of plain user messages, as OpenCode sends one. */
function users(...texts: string[]): LanguageModelV3Prompt {
  return texts.map((text) => ({ role: "user", content: [{ type: "text", text }] }))
}

/** The rendered blocks `followUp` is handed for a request: one per user message. */
function delivered(prompt: LanguageModelV3Prompt): ReadonlyArray<string> {
  return transcript(prompt).users
}

describe("a follow-up that is one of Vibe's commands", () => {
  test.each([
    [["/usage"], "/usage"],
    // Vibe lowercases the name before it looks it up, so the user's own case travels.
    [["/MCP status"], "/MCP status"],
    [["/reload"], "/reload"],
    // The message's own padding is not part of the command: Vibe strips it either way.
    [["  /log  "], "/log"],
    // A label the render added is not something the user typed: it goes with the wrapper,
    // and the command line is all that travels.
    [["/mcp status\n[attachment: text/markdown]"], "/mcp status"],
    // Nor is a blank line below it: nothing on it is lost with the wrapper.
    [["/log\n"], "/log"],
  ])("%p is sent as %p", (texts, sent) => {
    expect(followUp(delivered(users(...texts)))).toBe(sent)
  })

  test("an attachment label under a command is dropped, not read as an argument", () => {
    // `/mcp status [attachment: text/markdown]` would be an argument no command handler
    // reads, and the label is a render artefact rather than something the user typed.
    const attached: LanguageModelV3Prompt = [
      {
        role: "user",
        content: [
          { type: "text", text: "/mcp status" },
          { type: "file", mediaType: "text/markdown", data: "" },
        ],
      },
    ]
    const blocks = delivered(attached)
    expect(blocks[0]).toContain("[attachment: text/markdown]")
    expect(followUp(blocks)).toBe("/mcp status")
  })
})

describe("a follow-up that is not a command Vibe runs", () => {
  test.each([
    // OpenCode runs this one itself, so its text must stay text.
    ["/compact", ["/compact"], "<user>\n/compact\n</user>"],
    // A name that only starts with a registered one is a different name.
    ["/usage-notes", ["/usage-notes"], "<user>\n/usage-notes\n</user>"],
    ["hello /usage", ["hello /usage"], "<user>\nhello /usage\n</user>"],
    ["hello\n/usage", ["hello\n/usage"], "<user>\nhello\n/usage\n</user>"],
    // Two messages delivered together are one prompt, so no single line opens it.
    ["/usage then hello", ["/usage", "hello"], "<user>\n/usage\n</user>\n<user>\nhello\n</user>"],
    // A second line the user typed is not an argument any command handler reads, so
    // sending the command alone would answer the first line and drop the rest.
    ["/log\nexplain this", ["/log\nexplain this"], "<user>\n/log\nexplain this\n</user>"],
  ])("%s stays inside the render it belongs to", (_why, texts, wrapped) => {
    expect(followUp(delivered(users(...texts)))).toBe(wrapped)
  })
})
