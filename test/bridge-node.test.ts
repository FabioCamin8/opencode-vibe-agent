// The private bridge under the production runtime: the rest of the suite spawns
// `bridge.mjs` through the harness's own bun (the test runtime); this test runs
// it under `node` — the binary the plugin locates on `PATH` for production — and
// walks the wire protocol end to end: handshake, tool list, a parked `tools/call`.

import { describe, expect, test } from "bun:test"

import { spawn } from "node:child_process"

import { randomUUID } from "node:crypto"

import { createServer, type Server, type Socket } from "node:net"

import { tmpdir } from "node:os"

import { join } from "node:path"

import { locateNode } from "../src/runtime/locate.ts"

import { BRIDGE_SCRIPT, waitFor } from "./lib/harness.ts"

const node = locateNode({ env: process.env })
const run = node === undefined ? test.skip : test

describe("bridge.mjs under node", () => {
  run("completes the MCP handshake and parks a tools/call over the pipe", async () => {
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\vibe-agent-bridge-test-${randomUUID()}`
        : join(tmpdir(), `vibe-agent-bridge-test-${randomUUID()}.sock`)
    const frames: string[] = []
    const server: Server = createServer((socket: Socket) => {
      let buffer = ""
      socket.setEncoding("utf8")
      socket.on("data", (chunk) => {
        buffer += chunk
        let index
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index).trim()
          buffer = buffer.slice(index + 1)
          if (line.length > 0) frames.push(line)
        }
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(socketPath, resolve)
    })
    const child = spawn(node!, [BRIDGE_SCRIPT, `--socket=${socketPath}`, "--token=tok", "--session=session-1"], {
      stdio: ["pipe", "pipe", "pipe"],
    })
    let stdout = ""
    child.stdout!.setEncoding("utf8")
    child.stdout!.on("data", (chunk) => {
      stdout += chunk
    })
    const reply = (id: number): { result?: unknown; error?: unknown } | undefined => {
      const line = stdout.split("\n").find((candidate) => candidate.includes(`"id":${id}`))
      return line === undefined ? undefined : (JSON.parse(line) as { result?: unknown; error?: unknown })
    }
    const frame = (kind: string): Record<string, unknown> | undefined => {
      const line = frames.find((candidate) => candidate.includes(`"${kind}"`))
      return line === undefined ? undefined : (JSON.parse(line) as Record<string, unknown>)
    }
    const send = (message: Record<string, unknown>) => {
      child.stdin!.write(JSON.stringify(message) + "\n")
    }
    try {
      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
      })
      await waitFor(() => (reply(1) !== undefined && frame("hello") !== undefined ? true : undefined))
      expect(frame("hello")).toMatchObject({ kind: "hello", token: "tok", session: "session-1" })
      expect(reply(1)?.result).toMatchObject({ serverInfo: { name: "opencode-host-bridge" } })

      send({ jsonrpc: "2.0", id: 2, method: "tools/list" })
      await waitFor(() => (reply(2) !== undefined ? true : undefined))
      const tools = ((reply(2)?.result as { tools?: Array<{ name?: string }> } | undefined)?.tools ?? []).map(
        (tool) => tool.name,
      )
      expect(tools).toEqual(["subagent"])

      send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "subagent", arguments: { agent: "general", description: "d", prompt: "p" } },
      })
      await waitFor(() => (frame("call") !== undefined ? true : undefined))
      expect(frame("call")).toMatchObject({ kind: "call", rpcId: "3", tool: "subagent" })
      // The call stays parked: without a result frame the bridge never answers it.
      expect(reply(3)).toBeUndefined()
    } finally {
      child.kill()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
