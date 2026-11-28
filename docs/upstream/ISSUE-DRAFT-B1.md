<!-- v3, owner-approved 2026-11-28 and PUBLISHED as https://github.com/mistralai/mistral-vibe/issues/1692 (body = everything below the title).
Existing-issue scan 2026-11-28: no issue covers this for MCP/ACP host tools; closest is #1231 (same budget family, subagent.wait). See docs/research/I-native-tools-and-upstream.md. -->

# bug: MCP tools supplied over ACP can't run longer than the programmatic program budget (60 s), including time spent waiting for approval

### Component
ACP (`vibe-acp`), unified runtime

### Summary
In the unified runtime, every tool from an MCP server, including servers an ACP client passes in `session/new.mcpServers`, is published with `exposure="programmatic"`. The model can therefore only call it from inside a `run_typescript` program. A program runs under a fixed cumulative budget (`max_elapsed_ms=60_000`, together with `max_effects`, `max_operations` and `max_sleep_ms`). That budget is for the whole program. It is not a per-tool timeout: it covers every effect the program awaits, including time the ACP client spends waiting for the user to approve the call. When it runs out, the call ends with `tool_timeout` and `retryable: false`. A per-server `tool_timeout_sec` doesn't help, because it is a separate per-call transport timeout and the program budget expires first.

Consequence: an ACP client can't give the model any host tool that legitimately runs for minutes. Examples: a build or test run executed by the host, a sub-agent delegation that waits for its result, or any host tool whose approval waits for a human. Vibe's native file and shell tools aren't affected. They are `Direct`, and `bash` has its own per-call timeout (default 120 s, maximum 300 s, configurable).

### Reproduction steps
Reproduced live on 3.1.4 (Windows 11, ACP protocol v1, MCP over streamable HTTP):
1. Start an MCP server with a tool `slow(seconds)` that sleeps and then returns.
2. Start `vibe-acp` and send `session/new` with that server in `mcpServers`.
3. Prompt the model to call `slow` with 75. Approve the permission request immediately.
4. The model reaches the tool through `search_tool_functions` and `run_typescript`. The call ends at 60.0 s with `tool_timeout`, `retryable: false`. The MCP server's handler keeps running until 75 s, no cancellation reaches it, and its result is discarded.

Control on 3.1.4: a native `bash` call running `sleep 75` completes normally in the same setup.

<details><summary>Minimal reproduction (MCP server + ACP client script)</summary>

`slow_server.mjs` (Node 20+, `npm i @modelcontextprotocol/sdk zod`), run as `node slow_server.mjs 8765`:

```js
import http from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
const log = (o) => console.log(JSON.stringify({ t: new Date().toISOString(), ...o }));
function build() {
  const s = new McpServer({ name: "repro", version: "0.0.0" });
  s.registerTool("slow", { description: "Waits the given number of seconds, then returns.", inputSchema: { seconds: z.number() } },
    async ({ seconds }, extra) => {
      const t0 = Date.now(); log({ ev: "call", seconds });
      extra.signal.addEventListener("abort", () => log({ ev: "abort", after_s: (Date.now() - t0) / 1000 }));
      await new Promise((r) => setTimeout(r, seconds * 1000));
      log({ ev: "return", after_s: (Date.now() - t0) / 1000 });
      return { content: [{ type: "text", text: `slow finished after ${seconds}s` }] };
    });
  return s;
}
http.createServer(async (req, res) => {
  if (req.url !== "/mcp") { res.writeHead(404).end(); return; }
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
  res.on("close", () => { if (!res.writableEnded) log({ ev: "client-closed", rpc: body?.method }); });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await build().connect(transport);
  await transport.handleRequest(req, res, body);
}).listen(Number(process.argv[2]), "127.0.0.1");
```

`acp_repro.py` (Python 3.11+, stdlib only), run as `python acp_repro.py <path-to-vibe-acp> <empty-workdir> http://127.0.0.1:8765/mcp <model>`:

```python
import json, subprocess, sys, threading, time, queue
exe, cwd, url, model = sys.argv[1:5]
p = subprocess.Popen([exe], stdin=subprocess.PIPE, stdout=subprocess.PIPE, cwd=cwd)
q, T0 = queue.Queue(), time.time()
def send(o): p.stdin.write((json.dumps(o) + "\n").encode()); p.stdin.flush()
def rd():
    for raw in p.stdout:
        m = json.loads(raw)
        if m.get("method") == "session/update":
            u = m["params"]["update"]
            if u.get("sessionUpdate", "").startswith("tool_call"):
                print("%6.1fs %s %s" % (time.time() - T0, u.get("status"), json.dumps(u.get("rawOutput") or u.get("title"))[:300]))
        if "method" in m and "id" in m:  # approve immediately
            opts = m["params"].get("options", [])
            oid = next((o["optionId"] for o in opts if o["optionId"] == "allow_once"), opts[0]["optionId"] if opts else None)
            send({"jsonrpc": "2.0", "id": m["id"], "result": {"outcome": {"outcome": "selected", "optionId": oid}}})
        else: q.put(m)
threading.Thread(target=rd, daemon=True).start()
n = [0]
def call(method, params):
    n[0] += 1; send({"jsonrpc": "2.0", "id": n[0], "method": method, "params": params})
    while True:
        m = q.get()
        if m.get("id") == n[0]: return m
call("initialize", {"protocolVersion": 1, "clientCapabilities": {}, "clientInfo": {"name": "budget-repro", "version": "0"}})
sid = call("session/new", {"cwd": cwd, "mcpServers": [{"type": "http", "name": "repro", "url": url, "headers": []}]})["result"]["sessionId"]
call("session/set_config_option", {"sessionId": sid, "configId": "model", "value": model})
r = call("session/prompt", {"sessionId": sid, "prompt": [{"type": "text", "text":
    "Call the tool `slow` exactly once with seconds=75. Wait for its result, then reply with exactly the text it returned."}]})
print("%6.1fs prompt result: %s" % (time.time() - T0, json.dumps(r["result"])[:300]))
p.stdin.close(); p.wait(timeout=20)
```

The client is a condensed version of the script used for the live run (model `zai-glm-5-3-flash`); the server was smoke-tested on its own. Expected: the tool result after ~75 s. Actual: the `tool_call_update` fails at 60 s of program time with `tool_timeout`, the server logs `client-closed` at 60 s and `return` at 75 s, and no `abort` is logged.
</details>

### Versions / environment
mistral-vibe 3.1.4 (`vibe-acp`, live), 3.1.5 (source only), Windows 11 x64, ACP protocol v1.

### Logs
The failing update from the live run (session id shortened):

```json
{"sessionUpdate":"tool_call_update","toolCallId":"effect-2a500ebc-…","status":"failed",
 "rawOutput":{"type":"failure","_meta":{"approval":{"approvalSource":"user","approvalType":"ask","decision":"execute"}},
   "error":{"code":"tool_timeout","message":"mcp_opencode.slow ran for the program's whole time budget of 60000 ms and was cancelled.","retryable":false}},
 "_meta":{"tool_name":"mcp_opencode.slow","effect_kind":"tool"}}
```

### Source analysis
Source verified in v3.1.4 (`e76235b`):
- MCP tools are registered programmatic-only: `harness/runtimes/python/python/mistralai_vibe_local_harness/vibe/_host.py` ~5745-5790
- The program budget is hardcoded: `vibe/app_server/_runtime.py` 2223-2228, `RustProgrammaticToolSettings(max_effects=128, max_operations=1024, max_elapsed_ms=60_000, max_sleep_ms=30_000)`
- App-server client tools get the same default: `ClientToolDefinitionParams` has no model-access field (`vibe/app_server/_connection_protocol.py` 53-58), and `ClientToolDefinition.model_access` defaults to `"programmatic"` (`vibe/app_server/_client_provided_tools.py` 81)

Source verified in v3.1.5 (`fb7511a`): the same hardcoded `max_elapsed_ms=60_000` is in `vibe/app_server/_runtime.py` (line 2247). We have not reproduced this live on 3.1.5.

### What would help
These address different parts of the problem, and none of them is a complete fix on its own. The first three are about time; the last two make long tools safe to run:
- **Direct exposure for host-supplied tools.** A per-MCP-server or per-tool setting that publishes the tool `direct`, so each call is its own model step bounded by its own per-call timeout (`tool_timeout_sec`). This is the core of it. Note that `direct_and_programmatic` would still let the model call the tool from a `run_typescript` program, where the cumulative budget still applies. Long-running tools need `direct` only, or the budget handled as in the next point.
- **A configurable program budget.** Letting the client or config raise `max_elapsed_ms` (and the related limits) helps long-running tools that stay programmatic, including ones whose own run time is long.
- **Approval time outside the program budget.** This is a separate change: it stops a human approval wait from consuming the budget, but on its own it doesn't help a tool whose execution is long.
- **Stable invocation identity.** An invocation id that survives transport reconnects and resume, so the host can tell a legitimate repeated call from a retry or replay of the same call and avoid running a side effect twice (compare the replay described in #1231).
- **Cancellation.** Send MCP `notifications/cancelled` to the server when a call is abandoned. This is best-effort: the host may already have performed the side effect, so a cancellation (or a `tool_timeout`) can't be taken as evidence that the operation did not happen. It lets the host stop work it can still stop, and it pairs with the stable id above so the outcome can be reconciled.

Plugin `toolOverrides.exposure` isn't a workaround. The plugin documentation says it currently changes only the displayed plugin catalogue, not the tools presented to the model.

### Related
- #1231: `run_typescript` waiting on `subagent.wait` is killed by the process safety deadline (same family: a fixed program deadline while legitimately waiting; also reports re-execution of the program tail on resume)
- #1431: `run_typescript` can't be disabled
- #1552: tool filters don't remove filesystem builtins from the catalogue
- #1240: MCP `tools/list_changed` is ignored
