<!-- DRAFT for owner review. NOT published. Target: https://github.com/mistralai/mistral-vibe/issues/new (bug / feature template). No existing issue found (search 2026-11-28, see docs/research/I-native-tools-and-upstream.md). -->

# bug: MCP tools supplied over ACP are capped at 60 s by the programmatic program budget (unified runtime)

### Component
ACP (`vibe-acp`), unified runtime

### Summary
Under the unified runtime, every MCP tool is published with `exposure="programmatic"`, so the model can only call it from inside a `run_typescript` program. That program runs under a hardcoded budget (`max_elapsed_ms=60_000`). An MCP tool call that takes longer than 60 s, including time the ACP client spends waiting for the user to approve the call, is cut off with `tool_timeout` (`retryable: false`). The MCP server's own `tool_timeout_sec` doesn't help, because the program budget is reached first.

Consequence: an ACP client can't offer the model any host tool that legitimately runs for minutes, such as a build or test command executed by the host, a sub-agent delegation, or a tool that waits for a human approval. Vibe's native `bash` doesn't have this problem, because it is `Direct` and has its own 120/300 s timeout.

### Where (v3.1.4, e76235b)
- MCP tools registered programmatic-only: `harness/runtimes/python/python/mistralai_vibe_local_harness/vibe/_host.py` ~5745-5790
- Hardcoded program budget: `vibe/app_server/_runtime.py` 2223-2228, `RustProgrammaticToolSettings(max_effects=128, max_operations=1024, max_elapsed_ms=60_000, max_sleep_ms=30_000)`
- The same default applies to app-server client tools: `ClientToolDefinitionParams` has no model-access field (`vibe/app_server/_connection_protocol.py` 53-58), and `ClientToolDefinition.model_access` defaults to `"programmatic"` (`vibe/app_server/_client_provided_tools.py` 81)

### Reproduction
1. Start a streamable-HTTP MCP server with a tool `slow(seconds)` that sleeps, then returns.
2. Start `vibe-acp` and send `session/new` with that server in `mcpServers`.
3. Prompt the model to call `slow` with 75. Approve the permission request immediately.
4. Result: the call ends at 60.0 s with `tool_timeout`, `retryable: false`. The MCP server's handler keeps running until 75 s, and the result is discarded.

### Requested behaviour (any one would solve it)
1. Let ACP/MCP-supplied tools be exposed `direct` (or `direct_and_programmatic`), for example through a per-server setting or a per-tool annotation, so that a call is a normal model step bounded by `tool_timeout_sec`.
2. Or make the program budget configurable, and exclude time spent waiting for approval from it.
3. For long tools in either case: give each tool invocation a stable id that stays the same across transport reconnects, and propagate cancellation (`notifications/cancelled`) to the MCP server when the call is abandoned.

### Related
#1431 (`run_typescript` cannot be disabled), #1552 (tool filters do not remove filesystem builtins), #1240 (`tools/list_changed` ignored).

### Environment
mistral-vibe 3.1.4 (`vibe-acp`), Windows 11, ACP protocol v1, MCP over streamable HTTP.
