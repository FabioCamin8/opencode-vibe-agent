<!-- DRAFT v2 for owner review. NOT published. Target: https://github.com/mistralai/mistral-vibe/issues/new (bug template).
Existing-issue scan 2026-11-28: no issue covers this for MCP/ACP host tools; closest is #1231 (same budget family, subagent.wait). See docs/research/I-native-tools-and-upstream.md. -->

# bug: MCP tools supplied over ACP can't run longer than the programmatic program budget (60 s), including time spent waiting for approval

### Component
ACP (`vibe-acp`), unified runtime

### Summary
In the unified runtime, every tool from an MCP server, including servers an ACP client passes in `session/new.mcpServers`, is published with `exposure="programmatic"`. The model can therefore only call it from inside a `run_typescript` program. A program runs under a fixed cumulative budget (`max_elapsed_ms=60_000`, together with `max_effects`, `max_operations` and `max_sleep_ms`). That budget is for the whole program. It is not a per-tool timeout: it covers every effect the program awaits, including time the ACP client spends waiting for the user to approve the call. When it runs out, the call ends with `tool_timeout` and `retryable: false`. A per-server `tool_timeout_sec` doesn't help, because it is a separate per-call transport timeout and the program budget expires first.

Consequence: an ACP client can't give the model any host tool that legitimately runs for minutes. Examples: a build or test run executed by the host, a sub-agent delegation that waits for its result, or any host tool whose approval waits for a human. Vibe's native file and shell tools aren't affected. They are `Direct`, and `bash` has its own per-call timeout (default 120 s, maximum 300 s, configurable).

### Evidence
Source verified in v3.1.4 (`e76235b`):
- MCP tools are registered programmatic-only: `harness/runtimes/python/python/mistralai_vibe_local_harness/vibe/_host.py` ~5745-5790
- The program budget is hardcoded: `vibe/app_server/_runtime.py` 2223-2228, `RustProgrammaticToolSettings(max_effects=128, max_operations=1024, max_elapsed_ms=60_000, max_sleep_ms=30_000)`
- App-server client tools get the same default: `ClientToolDefinitionParams` has no model-access field (`vibe/app_server/_connection_protocol.py` 53-58), and `ClientToolDefinition.model_access` defaults to `"programmatic"` (`vibe/app_server/_client_provided_tools.py` 81)

Source verified in v3.1.5 (`fb7511a`): the same hardcoded `max_elapsed_ms=60_000` is in `vibe/app_server/_runtime.py` (line 2247). We have not reproduced this live on 3.1.5.

Reproduced live on 3.1.4 (Windows 11, ACP protocol v1, MCP over streamable HTTP):
1. Start an MCP server with a tool `slow(seconds)` that sleeps and then returns.
2. Start `vibe-acp` and send `session/new` with that server in `mcpServers`.
3. Prompt the model to call `slow` with 75. Approve the permission request immediately.
4. The model reaches the tool through `search_tool_functions` and `run_typescript`. The call ends at 60.0 s with `tool_timeout`, `retryable: false`. The MCP server's handler keeps running until 75 s, no cancellation reaches it, and its result is discarded.

Control on 3.1.4: a native `bash` call running `sleep 75` completes normally in the same setup.

### What would help
These address different parts of the problem, and none of them is a complete fix on its own:
- **Direct exposure for host-supplied tools.** A per-MCP-server or per-tool setting that publishes the tool `direct`, so each call is its own model step bounded by its own per-call timeout (`tool_timeout_sec`). This is the core of it. Note that `direct_and_programmatic` would still let the model call the tool from a `run_typescript` program, where the cumulative budget still applies. Long-running tools need `direct` only, or the budget handled as in the next point.
- **Approval time outside the program budget, or a configurable budget.** This helps tools that must stay programmatic. It doesn't help a tool whose own run time is long.
- **Lifecycle support for long tools.** A stable invocation id that survives transport reconnects and resume, so a retry or replay doesn't run a side effect twice (compare the replay described in #1231). Also, send MCP `notifications/cancelled` to the server when a call is abandoned. Without these, long tools can't run safely even once the time limit is lifted.

Plugin `toolOverrides.exposure` isn't a workaround. The plugin documentation says it currently changes only the displayed plugin catalogue, not the tools presented to the model.

### Related
- #1231: `run_typescript` waiting on `subagent.wait` is killed by the process safety deadline (same family: a fixed program deadline while legitimately waiting; also reports re-execution of the program tail on resume)
- #1431: `run_typescript` can't be disabled
- #1552: tool filters don't remove filesystem builtins from the catalogue
- #1240: MCP `tools/list_changed` is ignored

### Environment
mistral-vibe 3.1.4 (`vibe-acp`, live), 3.1.5 (source only), Windows 11 x64, ACP protocol v1.
