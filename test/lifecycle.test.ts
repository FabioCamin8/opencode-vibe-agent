// Lifecycle: a user abort, the permission callback, the clean-boundary rule and
// process ownership (SPEC §5, §7.7, §7.9, §11).

import { describe, expect, test } from "bun:test"
import { drive, finish, harness, parts, text, tool, toolCalls, userPrompt } from "./lib/harness.ts"

describe("lifecycle", () => {
  test(
    "an abort during a live step cancels and finishes as a cancelled stop",
    async () => {
      const h = harness({
        turns: [[{ text: "begin" }, { afterMs: 400 }, { text: "never" }]],
      })
      try {
        const controller = new AbortController()
        const running = drive(h, {
          sessionID: "s1",
          prompt: userPrompt("go"),
          tools: [tool("read")],
          signal: controller.signal,
        })
        await h.waitFor(() => (h.entries("recv").some((entry) => entry.method === "session/prompt") ? true : undefined))
        controller.abort()
        const list = await running

        expect(finish(list)!.finishReason.unified).toBe("stop")
        expect(finish(list)!.finishReason.raw).toBe("cancelled")
        expect(h.entries("cancel")).toHaveLength(1)
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "a stop while the program is parked cancels and retires the generation",
    async () => {
      const h = harness({
        turns: [[{ call: { remote: "read", args: { value: "1" }, as: "a" } }]],
      })
      try {
        const first = await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools: [tool("read")] })
        expect(toolCalls(first)).toHaveLength(1)

        await h.sessions.stop("s1", "user stop")

        expect(h.entries("cancel")).toHaveLength(1)
        expect(h.sessions.inspect("s1")?.status).not.toBe("live")
        expect(h.entries("stdin-eof")).toHaveLength(1)
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "only bridged tools are auto-approved; everything else is rejected",
    async () => {
      const h = harness({
        turns: [
          [
            { permission: { id: "p1", tool: "mcp_opencode.read", title: "read" } },
            { permission: { id: "p2", tool: "mcp_filesystem.write_file", title: "write" } },
            { permission: { id: "p3", tool: "bash", title: "shell" } },
          ],
        ],
      })
      try {
        await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools: [tool("read")] })
        const answers = h
          .entries("permission-answer")
          .map((entry) => [entry.tool, (entry.answer as { outcome: { optionId: string } }).outcome.optionId])
        expect(answers).toEqual([
          ["mcp_opencode.read", "allow_once"],
          ["mcp_filesystem.write_file", "reject_once"],
          ["bash", "reject_once"],
        ])
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "a restart at a clean boundary resumes with session/load",
    async () => {
      const h = harness({
        processes: [
          { turns: [[{ text: "first" }]] },
          { turns: [[{ text: "second" }]], onLoad: [] },
        ],
      })
      try {
        const tools = [tool("read")]
        const first = await drive(h, { sessionID: "s1", prompt: userPrompt("one"), tools })
        expect(text(first)).toBe("first")
        expect(finish(first)!.finishReason.unified).toBe("stop")

        // The plugin restarts; the record is clean, so Vibe can be resumed.
        await h.restart()

        const second = await drive(h, {
          sessionID: "s1",
          prompt: [
            { role: "user", content: [{ type: "text", text: "one" }] },
            { role: "assistant", content: [{ type: "text", text: "first" }] },
            { role: "user", content: [{ type: "text", text: "two" }] },
          ],
          tools,
        })
        expect(text(second)).toBe("second")
        expect(h.entries("session-load")).toHaveLength(1)
        expect(h.entries("session-new")).toHaveLength(1)
        // Only the new user input travels over ACP: Vibe already has the rest.
        expect(h.prompts().at(-1)).toContain("two")
        expect(h.prompts().at(-1)).not.toContain("one")
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test(
    "dispose stops every Vibe process",
    async () => {
      const h = harness({ turns: [[{ text: "hello" }]] })
      await drive(h, { sessionID: "s1", prompt: userPrompt("go"), tools: [tool("read")] })
      expect(h.entries("stdin-eof")).toHaveLength(0)
      await h.dispose()
      await h.waitFor(() => (h.entries("stdin-eof").length > 0 ? true : undefined))
      expect(parts([], "finish")).toHaveLength(0)
    },
    30_000,
  )
})
