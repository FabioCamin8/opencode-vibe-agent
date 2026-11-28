// PoC bridge MCP server (stateless streamable-http, 127.0.0.1). Logs every call with timing,
// client disconnects, and returns results after the requested delay. Usage: node mcp_server.mjs <port> <logfile>
import http from "node:http";
import fs from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
const [port, logfile] = process.argv.slice(2);
const log = (o) => fs.appendFileSync(logfile, JSON.stringify({ t: new Date().toISOString(), ...o }) + "\n");
let n = 0;
function build() {
  const s = new McpServer({ name: "opencode", version: "0.0.0" });
  s.registerTool("slow", { description: "Waits the given number of seconds on the host, then returns.", inputSchema: { seconds: z.number() } },
    async ({ seconds }, extra) => {
      const id = ++n; const t0 = Date.now(); log({ ev: "call", tool: "slow", id, seconds, reqId: extra.requestId });
      let aborted = false; extra.signal.addEventListener("abort", () => { aborted = true; log({ ev: "abort", id, after_s: (Date.now() - t0) / 1000 }); });
      await new Promise((r) => setTimeout(r, seconds * 1000));
      log({ ev: "return", id, after_s: (Date.now() - t0) / 1000, aborted });
      return { content: [{ type: "text", text: `slow finished after ${seconds}s (call #${id})` }] };
    });
  s.registerTool("echo", { description: "Echoes text back.", inputSchema: { text: z.string() } },
    async ({ text }, extra) => { const id = ++n; log({ ev: "call", tool: "echo", id, text, reqId: extra.requestId }); return { content: [{ type: "text", text: `echo: ${text}` }] }; });
  return s;
}
http.createServer(async (req, res) => {
  if (req.url !== "/mcp") { res.writeHead(404).end(); return; }
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
  log({ ev: "http", method: req.method, rpc: body?.method, id: body?.id });
  res.on("close", () => { if (!res.writableEnded) log({ ev: "client-closed", rpc: body?.method, id: body?.id }); });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  const server = build(); await server.connect(transport);
  await transport.handleRequest(req, res, body);
}).listen(Number(port), "127.0.0.1", () => log({ ev: "listening", port }));
