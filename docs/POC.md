# PoC report

## P1 — vibe-acp under a plugin-owned VIBE_HOME (2026-11-28, protocol test, no inference)
Script: `poc/probe_home.py` (initialize → session/new → set_config_option(model) per model; env scrubbed of `VIBE_*`, `VIBE_HOME` = fresh temp dir, `CREATE_NO_WINDOW`).
Runtime: vibe-acp 3.1.4 (`agentInfo {name:"@mistralai/mistral-vibe", version:"3.1.4"}`).

Observed [VERIFIED-RUNTIME]:
- Fresh home bootstraps itself (config.toml, caches, whoami_cache.json); `session/new` succeeds — no auth error under a non-default VIBE_HOME (keyring credential used by Vibe itself). Full auth proof still needs one inference turn (G1 part 2).
- `~/.vibe/config.toml` SHA-256 unchanged before/after (8901359e…f4).
- `set_config_option(model)` writes `active_model` into `$VIBE_HOME/config.toml` of the plugin home only.
- First `session/new` advertises only `mistral-large-4-0`, `mistral-medium-3.5` (catalog not yet loaded); after the first `set_config_option` the advertised list becomes the remote catalog: `mistral-large-4-0, mistral-medium-latest, zai-glm-5-3, zai-glm-5-3-flash, deepseek-v4-1-flash-1017` (= T3's list). Non-advertised catalog ids are accepted by `set_config_option`.
- Thinking levels per model (from `configOptions.thinking` after selecting the model):
  | model | thinking levels | default |
  |---|---|---|
  | mistral-large-4-0 | low, medium, high | high |
  | mistral-medium-latest (alias mistral-medium-3.5) | off, high | high |
  | deepseek-v4-1-flash-1017 | off, low, high, max | high |
  | zai-glm-5-3-flash | low, high, max | high |
  | zai-glm-5-3 | (not probed; catalog says low, high, max) | |
- Remote catalog payload (cached by Vibe in `$VIBE_HOME/model_catalog_cache.json`, internal file) carries `max_context_length` and `capabilities.vision` per model, e.g. deepseek 1,048,576; glm-5-3-flash 1,048,576. Not part of ACP; plugin should prefer ACP data (`usage_update.size`) and treat the cache as non-contract.
- Process exits 0 on stdin close; no stderr.

Design consequences: discovery = session/new + one set_config_option to trigger catalog load, then iterate advertised models (SPEC §6 holds, with the "trigger load" step added). Isolation design (SPEC §5) holds at protocol level.

## P2 — one inference turn under plugin-owned VIBE_HOME (2026-11-28 08:26 UTC, live, 1 request)
Script: `poc/turn.py`, model `zai-glm-5-3-flash`, thinking `low`, prompt "Reply with exactly the two letters OK…", default (unrestricted) generated home.
Observed [VERIFIED-RUNTIME]:
- `PromptResponse {stopReason:"end_turn", usage:{inputTokens:28234, outputTokens:3, totalTokens:28237}}` in 3.3 s; `agent_message_chunk "OK"`.
- **Auth G1 passed**: official runtime authenticated via keyring under a non-default VIBE_HOME; nothing read or copied by us.
- **Billing G2 (indirect)**: owner's account has api_budget exhausted and post-2026-12-01 attribution rules, and the request succeeded ⇒ it was not charged to the API allowance. Direct billing-view delta not observed by us (needs owner's console; a 28k-token request is likely below displayed precision). Status: PASSED-INDIRECT, owner confirmation welcome.
- Usage wire format: `PromptResponse.usage` has no `cachedReadTokens` field when 0; `usage_update` fires several times per turn: early ones zero, final `{used:28237, size:400000, _meta:{steps:2, promptTokens:28234, completionTokens:3, cachedTokens:0, totalTokens:28237, lastTurnTotalTokens:28237}}`. `size` = 400000 = catalog `auto_compact_threshold` for this model (catalog `max_context_length` is 1,048,576) ⇒ `size` is the compaction budget, not the raw context window.
- Cost finding: 28,234 prompt tokens for a trivial prompt = Vibe default system prompt + full native tool definitions. Restricting tools + neutral prompt (SPEC §5/§8) is also an allowance-efficiency requirement; measure after restriction.
- `session_info_update` sets a title from the first prompt (Vibe-side; harmless, not forwarded).

## P3 — Gate G3: host MCP tool longer than 60 s (2026-11-28 08:30 UTC, live, 1 prompt) — **FAILED (upstream limit)**
> The bridge-era harnesses named in this section (`poc/mcp_server.mjs`, `poc/turn_mcp.py`, and `poc/g5_denial.ts`
> from G5) were removed with the bridge; they remain at the tag `mcp-bridge-final`. The evidence below stands.

Scripts: `poc/mcp_server.mjs` (stateless streamable-http MCP server, tool `slow(seconds)`), `poc/turn_mcp.py`
(session/new with `mcpServers:[{type:"http",name:"opencode",url}]`, permission requests answered `allow_once`).
Model `zai-glm-5-3-flash` thinking `low`. Raw logs: `poc/logs/p3-acp.log`, `poc/logs/p3-mcp-server.log` (no secrets).

Timeline [VERIFIED-RUNTIME]:
- t=18.2 s, 21.5 s: two `search_tool_functions` steps ("Searching for relevant tools") — each a full LLM request
  (~28.3k prompt tokens each); MCP tools are not directly visible, the model must discover them first.
- t=24.8 s: `tool_call mcp_opencode.slow {seconds:75}` → `session/request_permission` (mode accept-edits asks for MCP tools) → allow_once.
- MCP server: `tools/call` received 08:30:26.021; **HTTP connection closed by Vibe at 08:31:26.008 (60.0 s)**; our handler finished at 75 s, result undeliverable. MCP SDK `extra.signal` did not fire (no abort propagation).
- t=84.95 s: `tool_call_update status:failed`, error `{code:"tool_timeout", message:"mcp_opencode.slow ran for the program's whole time budget of 60000 ms and was cancelled.", retryable:false}`.
- Model then explained it cannot receive the result ("every run_typescript program has a maximum time budget of 60 seconds"); no retry because the prompt forbade it.
- Totals: 115,454 input / 531 output tokens, 55,296 cached-read; 130 s wall; 4 LLM requests for one tool call.

Source cause [VERIFIED-SOURCE @ v3.1.4 e76235b2]:
- All MCP tools are published to the model with `exposure="programmatic"` only (`harness/.../vibe/_host.py:5743-5790`, `_integration_tool_groups`) — the model can only call them from a `run_typescript` program.
- Programs have a fixed budget `RustProgrammaticToolSettings(max_elapsed_ms=60_000, max_sleep_ms=30_000, …)` hardcoded in `vibe/app_server/_runtime.py:2223-2228`; not exposed in config/env/ACP. `tool_timeout_sec` cannot raise it (pi-mistral-bridge observed the same with `VIBE_MCP_SERVERS`).
Consequence: ACP + MCP park-and-resume cannot hold a host tool call > 60 s **including the time OpenCode spends on permission prompts, tool execution and the step round-trip**. OMO subagent delegation (task), long builds/tests, and any human permission wait are affected. Cost: tool discovery adds ~2 LLM requests per first tool use.

## N1 — native Vibe tools over ACP with client fs+terminal declared (2026-11-28, live, zai-glm-5-3-flash low)
Script `poc/turn_native.py`, log `poc/logs/n1-acp.log`. Fresh plugin-style VIBE_HOME, no MCP servers. The client declared `fs.readTextFile`, `fs.writeTextFile`, `terminal` and implemented all of fs/* and terminal/*.
- [VERIFIED-RUNTIME] Native `bash` (`sleep 75 && echo NATIVE_DONE`) ran 12.7 s → 87.9 s and completed with output. **No 60 s cap on native tools** (matches source: file-system tools are `Direct`).
- [VERIFIED-RUNTIME] **Vibe made no fs/* or terminal/* callback** even though they were advertised. bash, write_file (shown as `edit` kind) and read_file all ran inside the Vibe process, and probe.txt was written directly. So in 3.1.4 over ACP, native tool execution cannot be routed to the client, and therefore not to OpenCode's tool executor.
- [VERIFIED-RUNTIME] Default session mode is `accept-edits` (modes: ask, accept-edits, smart-approve, ...). Only bash raised `session/request_permission`. The request carries `toolCallId` (stable `effect-<uuid>`, the same id as the tool_call update) and `_meta.required_permissions` with a `command_pattern` (`invocation_pattern "sleep 75"`, `session_pattern "sleep *"`). write_file and read_file were auto-approved with no request.
- [VERIFIED-RUNTIME] tool_call updates provide title, kind (execute/edit/read), rawInput, diff content (path + newText) and completion content, which is enough to render them as provider-executed tools.
- Cost: one turn with 3 native calls = 113,806 input tokens (52,992 cached), 82 output tokens, across 4 model requests.
- Side observation: `~/.vibe/config.toml` mtime changed at 12:44:49, during this run. The probe process had VIBE_HOME set to the scratch home, and all its writes are there (config.toml 12:43:45). The global file already differed from the 2026-11-28 baseline hash before the run. The likely writer is T3's own Vibe delegates, which were running concurrently (T3 persists set_config_option to ~/.vibe). Attribution is not proven. A repeat check with no T3 Vibe delegates running is required before claiming isolation again.

## N2 — native tool permission coverage in `ask` mode (2026-11-28, live, zai-glm-5-3-flash low)
Same script with `mode=ask` set via set_config_option. Log `poc/logs/n2-acp.log`.
- [VERIFIED-RUNTIME] `read_file` of a path OUTSIDE the workdir → `session/request_permission` with `_meta.required_permissions[{scope:"outside_directory", invocation_pattern:<path>, session_pattern:"vibe-path:exact:..."}]` and options allow_once / allow_session_exact / allow_permanent_exact / reject.
- [VERIFIED-RUNTIME] `write_file` and `edit` → asked (allow_once / allow_always / allow_always_permanent / reject_once, with no pattern metadata). tool_call content carries a diff (path, oldText, newText).
- [VERIFIED-RUNTIME] `read_file` INSIDE the workdir → **not asked** even in `ask` mode.
- [VERIFIED-RUNTIME] bash `echo one && echo two` → **not asked** in `ask` mode. Vibe's default bash allowlist auto-approves it (vibe/core/tools/builtins/bash.py:104-106: cd, echo, git diff/log/status, tree, whoami; config fields `allowlist`, `denylist`, `denylist_standalone`, `sensitive_patterns` at :837-854).
=> For OpenCode to own these decisions, the plugin-owned Vibe config must empty the bash allowlist and force `ask` for read_file (supported config fields; still to be verified live). Otherwise OpenCode `read` rules (e.g. `*.env` → ask) and bash deny rules would be bypassed for those calls.
- `~/.vibe/config.toml` hash unchanged across N2 and N3 (3108a3c9…). The N1 change is therefore most likely T3's concurrent delegates, not the probe.
- Cost: 172,295 input tokens (107,136 cached) for 5 native calls in one turn.

## N3 — cancelling a running native bash call (2026-11-28, live)
Prompt: bash `sleep 120 && echo LATE`, `session/cancel` sent while the command ran. Log `poc/logs/n3-acp.log`.
- [VERIFIED-RUNTIME] Cancel → the tool_call failed with "client interrupt" 0.4 s later, and the prompt returned `stopReason: "cancelled"`. vibe-acp exited cleanly on stdin EOF.
- [VERIFIED-RUNTIME] **Orphan**: `D:\Progs\Git\usr\bin\sleep.exe 120` (created 12:50:21, parent bash already gone) **survived the cancel and the vibe-acp exit**. The orchestrator killed it manually. On Windows, Vibe's native bash cancellation does not kill the command's process tree, and tree-killing vibe-acp afterwards can't find it because the parent link is broken. This is a hybrid-specific Windows blocker: it violates "no orphans". It needs either an upstream fix or a supported containment mechanism (e.g. a Job Object around vibe-acp), which is still to be investigated.
