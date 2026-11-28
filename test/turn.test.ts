// One turn over a real (fake) ACP child: streaming, tool calls, usage, aborts
// and the process teardown (SPEC §3.2, §3.3, §9.1).

import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { finish, harness, parts, text, toolCalls, toolResults, userPrompt } from "./lib/harness.ts"
import { running } from "../src/runtime/process.ts"

describe("a turn", () => {
  test("streams text and reasoning and reports Vibe's usage unchanged", async () => {
    const h = harness({
      turns: [[{ thought: "thinking" }, { text: "hello " }, { text: "world" }]],
      usage: { inputTokens: 101, outputTokens: 7, totalTokens: 108 },
    })
    try {
      const out = await h.drive({ prompt: userPrompt("hi") })
      expect(text(out)).toBe("hello world")
      expect(parts(out, "reasoning-delta").map((part) => part.delta).join("")).toBe("thinking")
      const done = finish(out)
      expect(done?.finishReason.unified).toBe("stop")
      expect(done?.usage.inputTokens.total).toBe(101)
      expect(done?.usage.outputTokens.total).toBe(7)
    } finally {
      await h.dispose()
    }
  })

  test("a missing usage stays missing instead of becoming zero", async () => {
    const h = harness({ turns: [[{ text: "ok" }]], usage: null })
    try {
      const out = await h.drive({ prompt: userPrompt("hi") })
      const done = finish(out)
      expect(done?.usage.inputTokens.total).toBeUndefined()
      expect(done?.usage.outputTokens.total).toBeUndefined()
    } finally {
      await h.dispose()
    }
  })

  test("emits one provider-executed call and one result, ignoring duplicates", async () => {
    const h = harness({
      turns: [
        [
          { call: { id: "c1", tool: "read_file", input: { file_path: "a.txt" } } },
          { call: { id: "c1", tool: "read_file", input: { file_path: "a.txt" } } },
          { update: { id: "c1", status: "completed", text: "contents" } },
          { update: { id: "c1", status: "completed", text: "contents again" } },
          { text: "done" },
        ],
      ],
    })
    try {
      const out = await h.drive({ prompt: userPrompt("read a") })
      const calls = toolCalls(out)
      expect(calls.length).toBe(1)
      expect(calls[0]?.toolName).toBe("read_file")
      expect(calls[0]?.providerExecuted).toBe(true)
      expect(JSON.parse(calls[0]!.input)).toEqual({ file_path: "a.txt" })
      const results = toolResults(out)
      expect(results.length).toBe(1)
      expect(results[0]?.result).toBe("contents")
      expect(results[0]?.isError).toBe(false)
    } finally {
      await h.dispose()
    }
  })

  test("an update that arrives before its announcement still yields one call", async () => {
    const h = harness({
      turns: [
        [
          {
            update: {
              id: "c9",
              status: "completed",
              text: "early",
              withInput: { tool: "edit", input: { file_path: "b.txt" } },
            },
          },
          { update: { id: "c9", status: "completed", text: "early" } },
        ],
      ],
    })
    try {
      const out = await h.drive({ prompt: userPrompt("edit b") })
      expect(toolCalls(out).length).toBe(1)
      expect(toolResults(out).length).toBe(1)
      expect(toolResults(out)[0]?.result).toBe("early")
    } finally {
      await h.dispose()
    }
  })

  test("an unterminated call becomes an error at finish", async () => {
    const h = harness({
      turns: [[{ call: { id: "c2", tool: "write_file", input: { file_path: "c.txt" } } }, { text: "no result" }]],
    })
    try {
      const out = await h.drive({ prompt: userPrompt("write c") })
      expect(toolCalls(out).length).toBe(1)
      const results = toolResults(out)
      expect(results.length).toBe(1)
      expect(results[0]?.isError).toBe(true)
      expect(String(results[0]?.result)).toContain("without a result")
      expect(finish(out)?.finishReason.unified).toBe("stop")
    } finally {
      await h.dispose()
    }
  })

  test("a failed call is reported as an error with Vibe's message", async () => {
    const h = harness({
      turns: [
        [
          { call: { id: "c3", tool: "read_file", input: { file_path: "missing.txt" } } },
          { update: { id: "c3", status: "failed", error: "ENOENT: no such file" } },
        ],
      ],
    })
    try {
      const out = await h.drive({ prompt: userPrompt("read missing") })
      const results = toolResults(out)
      expect(results[0]?.isError).toBe(true)
      expect(String(results[0]?.result)).toContain("ENOENT")
    } finally {
      await h.dispose()
    }
  })

  test("abort fences the turn and kills the contained child", async () => {
    const h = harness({ turns: [[{ text: "started" }]], onCancel: "hang" })
    const controller = new AbortController()
    try {
      const pending = h.drive({ prompt: userPrompt("long"), signal: controller.signal })
      // Wait until the child is actually inside its prompt.
      const start = Date.now()
      while (h.entries("hang").length === 0 && Date.now() - start < 10_000) {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      expect(h.entries("hang").length).toBeGreaterThan(0)
      controller.abort()
      const out = await pending
      expect(finish(out)?.finishReason.unified).toBe("other")
      expect(finish(out)?.finishReason.raw).toBeDefined()
      expect(running()).toBe(0)
    } finally {
      await h.dispose()
    }
  })

  test("the child runs in the bound session location and receives the scrub", async () => {
    const h = harness({ turns: [[{ text: "ok" }]] })
    try {
      await h.drive({ prompt: userPrompt("hi") })
      const created = h.entries("recv").find((entry) => entry.method === "session/new")
      expect(created?.cwd).toBe(h.cwd)
      expect(created?.mcpServers).toEqual([])
      const env = h.childEnv()
      expect(env.MISTRAL_API_KEY).toBeUndefined()
      expect(env.VIBE_HOME).toBe(join(h.root, "vibe"))
      expect(env.VIBE_TOOLS).toContain('"never"')
    } finally {
      await h.dispose()
    }
  })

  test("initialize advertises no client capability", async () => {
    const h = harness({ turns: [[{ text: "ok" }]] })
    try {
      await h.drive({ prompt: userPrompt("hi") })
      const hello = h.entries("recv").find((entry) => entry.method === "initialize")
      expect(hello?.capabilities).toEqual({})
    } finally {
      await h.dispose()
    }
  })
})



