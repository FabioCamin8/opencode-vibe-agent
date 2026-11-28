# B — vibe-acp 3.1.4 exact behavior (source-verified)

Research sub-agent output for the OpenCode V2 plugin (Mistral Vibe provider over ACP).

- Upstream: https://github.com/mistralai/mistral-vibe, cloned to `.upstream/mistral-vibe` (untrusted data; never executed).
- Tag `v3.1.4` = commit `e76235b203b8965af584e88e69284bc704c31a1f`. All `file:line` citations below are at this SHA. [VERIFIED-SOURCE]
- License: Apache License 2.0 (`LICENSE`). [VERIFIED-SOURCE]
- Installed binary probed: `C:\Users\User\.t3\tools\mistral-vibe\3.1.4\windows-x86_64\vibe-acp.exe`. [VERIFIED-RUNTIME]

Claim markers: `[VERIFIED-SOURCE]` (file:line @SHA), `[DOCUMENTED]`, `[INTERNAL/EXPERIMENTAL]`, `[UPSTREAM-CLAIM]`, `[VERIFIED-RUNTIME]`, `[NEEDS-RUNTIME-CHECK]`.

## 1. Architecture and process shape

- `vibe-acp` entry point = `vibe.acp.entrypoint:main` (pyproject.toml:176). [VERIFIED-SOURCE]
- Entry: parses `-v/--version` and `--setup` only; otherwise configures line-buffered stdio, bootstraps `~/.vibe`, loads dotenv (`~/.vibe/.env`), starts crash reporting, and **requires the Unified Harness runtime** (`mistralai_vibe_local_harness` importable) before serving — a missing/incompatible runtime aborts startup with an actionable error (entrypoint.py:36-49, 106-147; vibe/_experimental_harness.py:22-52). [VERIFIED-SOURCE] [INTERNAL/EXPERIMENTAL]
- The ACP agent is `vibe.acp.agent.VibeAcpAgent(AcpAgent)` served via `run_agent(agent, use_unstable_protocol=True, observers=[acp_message_observer])` (agent.py:1838-1843). [VERIFIED-SOURCE]
- Sessions run through `LocalHarnessHost` (`vibe.app_server.local`) which drives the Unified Harness; a "passive host" is spun up lazily for session-less extension calls (list/delete/rename/config schema) (agent.py:185-186, 1340-1356). [VERIFIED-SOURCE]
- The frozen distribution (PyInstaller, `vibe-acp.spec`) contains the Python ACP layer plus the Rust runtime (`vibe-rs`, `vibe/cli-rust`) that executes built-in tools; the Python harness performs MCP and provided-tool execution (`RustProvidedToolCallAction` etc., harness .../vibe/_local_actions.py:894-947). [VERIFIED-SOURCE]
- Flags: `--version` (prints `vibe-acp.exe 3.1.4`), `--setup` (spawns Rust CLI `--setup` to register an API key, then exits). `--help` shows exactly these. [VERIFIED-RUNTIME]

## 2. ACP protocol version and SDK

- SDK: `agent-client-protocol==0.11.0` pinned (pyproject.toml:31, uv.lock:1142). [VERIFIED-SOURCE]
- `PROTOCOL_VERSION` comes from the SDK; the agent echoes it in `initialize`. [VERIFIED-SOURCE]
- Runtime probe: response `"protocolVersion": 1`. [VERIFIED-RUNTIME]
- `use_unstable_protocol=True` means extension methods (`ext_method`/`ext_notification`) are active, wire method names get a `_` prefix: `_session/retrying`, `_config/changed` (agent.py:401-411). [VERIFIED-SOURCE]

## 3. initialize

Handler: agent.py:478-545.

Response observed at runtime (id-1, probe in `.upstream/acp_probe.py`):

```json
{
  "protocolVersion": 1,
  "agentCapabilities": {
    "loadSession": true,
    "promptCapabilities": { "image": true, "audio": false, "embeddedContext": true },
    "sessionCapabilities": { "list": {}, "fork": {}, "close": {} }
  },
  "authMethods": [
    { "id": "browser-auth", "name": "Sign in through Mistral AI Studio",
      "description": "Sign into Mistral Vibe through your Mistral AI Studio account." }
  ],
  "agentInfo": { "name": "@mistralai/mistral-vibe", "title": "Mistral Vibe", "version": "3.1.4" }
}
```
[VERIFIED-RUNTIME] (agentInfo name/type from agent.py:535-541; my probe's redaction hid the name.)

- `promptCapabilities`: embeddedContext=true, image=true, audio=false (agent.py:523-525). [VERIFIED-SOURCE]
- `sessionCapabilities`: list, fork, close; `loadSession: true` (agent.py:522, 526-528). [VERIFIED-SOURCE]
- No advertised fs/terminal *agent-side* capability — the agent instead reads the **client's** `fs.read_text_file/write_text_file` and `terminal` capabilities (see §9). [VERIFIED-SOURCE]
- Client `initialize` `_meta` opt-ins (read via `_client_meta_flag`, agent.py:672-677):
  - `browser-auth-delegated`: adds auth method `browser-auth-delegated` (two-step start/complete; agent.py:482-489, auth.py:170-238).
  - `terminal-auth`: adds a `TerminalAuthMethod` running `vibe-acp --setup` in a terminal (agent.py:490-511).
  - `connectors-connect`: enables the `needs_connect` reachability in connectors/list (agent.py:1722-1725).
- JetBrains clients with an already-usable provider get `authMethods: []` (agent.py:512-516; `is_jetbrains_client`, utils.py:122-123). [VERIFIED-SOURCE]

## 4. Auth lifecycle

- Methods: `browser-auth` (blocking browser sign-in through Mistral AI Studio) and optional `browser-auth-delegated` / `terminal-auth` (see §3). auth.py:119-126, 133-141. [VERIFIED-SOURCE]
- `authenticate` with `browser-auth`: resolves the provider (optional `signInTarget` = `mistral`|`custom`, `domain`, `apiBaseUrl` args; admin-pinned console URL wins), short-circuits to success if the same tenant is already authenticated, otherwise runs the browser sign-in gateway (`HttpBrowserSignInGateway` against `browser_auth_base_url`/`browser_auth_api_base_url`) and persists the key (auth.py:154-186, 278-349). [VERIFIED-SOURCE]
- Credential storage: `persist_api_key` sets `os.environ[provider.api_key_env_var]`, then **OS keyring first**, falling back to `~/.vibe/.env` (GLOBAL_ENV_FILE, created 0o600) when keyring is unavailable; sign-out (`ext_method auth/signOut`) removes from keyring and env file (auth.py:241-263; api_key_persistence.py:26-63, 217-237, 265+; vibe/setup/auth/api_key_persistence.py:33-39). [VERIFIED-SOURCE]
- Auth state is re-assessed per call from process env (before dotenv) + `~/.vibe/.env` + provider config (auth.py:141-152). [VERIFIED-SOURCE]
- Unauthenticated error: `session/new`/`load` hitting app-server `UNAUTHORIZED` raises `UnauthenticatedError.for_provider` → JSON-RPC error code **-32000**, message `Missing API key for <provider> provider.` (agent.py:601-612; exceptions.py:43, 58-66). [VERIFIED-SOURCE]
- Extension method `auth/status` reports `{authenticated, authState, signOutAvailable, customDomain, customDomainLocked, configError}`; `auth/signOut` signs out (agent.py:1198-1211). [VERIFIED-SOURCE]
- Note: auth lives in the user's `~/.vibe` — an OpenCode plugin must NOT touch `~/.vibe/config.toml`; the API key is shared with the CLI. [VERIFIED-SOURCE]

## 5. session/new

Handler: agent.py:548-563 → `_create_session` (578-660).

- Params honored: `cwd` (session + workspace root), `mcpServers`, `additional_directories` → `workspace_roots`. `**kwargs` (which includes any `_meta`) is **deleted/ignored** (agent.py:548-556, `del kwargs`). [VERIFIED-SOURCE]
- No per-session system-prompt, agent, model or mode can be passed in `session/new` params; the client must use `session/set_config_option` and `session/set_mode` afterwards. [VERIFIED-SOURCE]
- Returns `NewSessionResponse{sessionId, modes, configOptions, _meta.workspace_trust}`; `_meta` carries `workspace_trust {status, details}` (agent.py:557-563; `_trust_meta`, agent.py:1730-1741). [VERIFIED-SOURCE]
- `ask_user_question` is auto-disabled for the session unless the client advertises elicitation form support (`clientCapabilities.elicitation.form`): `NON_INTERACTIVE_DISABLED_TOOLS = ("ask_user_question",)` (agent.py:185, 611-626; `_supports_user_input`, 679-683). [VERIFIED-SOURCE]
- On creation the agent sends: a `usage_update`, and (after 0.1 s) an `available_commands_update` with the command registry (agent.py:1858-1861; commands/controller.py:77-89). [VERIFIED-SOURCE]

### mcpServers projection

`_project_acp_mcp_servers` (agent.py:306-340) + `_project_session_mcp_server` (app_server/_runtime.py:3427-3450) + `_session_config_overrides` (_runtime.py:3492-3502):

- `HttpMcpServer` → `SessionMCPHttpServer(transport="streamable-http")` with static headers. [VERIFIED-SOURCE]
- `McpServerStdio` → `SessionMCPStdioServer{command, args, env}`. [VERIFIED-SOURCE]
- `SseMcpServer` and `AcpMcpServer` → **rejected** with `ConfigurationError` (session/new fails) (agent.py:330-339). [VERIFIED-SOURCE]
- No timeout fields ride `session/new` mcpServers — they take the config defaults (§11). [VERIFIED-SOURCE]
- ACP-provided servers are merged into the session's config as `mcp_servers` overrides (_runtime.py:3492-3502). [VERIFIED-SOURCE]

## 6. Session config options, modes, models, thinking

Advertised in `NewSessionResponse.configOptions` (and `config_option_update` session updates): agent.py:1760-1766.

- `mode` (select): Vibe's approval policies mapped 1:1 to ACP session modes (`build_mode_state`, acp/utils.py:128-160). Policy names: `ask`, `accept-edits`, `smart-approve`, `auto-approve` (`ApprovalPolicyName`, vibe/core/agents/models.py:23-26). This matches what T3 shows. [VERIFIED-SOURCE]
- `agent` (select): only when more than one primary agent profile exists (builtin: `default`, `explore`, `lean`; agents/models.py:28-31; `build_agent_config`, acp/utils.py:163-181). [VERIFIED-SOURCE]
- `model` (select): `config.models` filtered to entries with `requires is None` ("ACP has no upsell, and a turn on a locked model is refused") (acp/utils.py:184-199). [VERIFIED-SOURCE]
- `thinking` (select): current value `config.active_model.thinking`, options from the active model's `thinking_levels` (acp/utils.py:202-213). Standard levels `off|low|medium|high|xhigh|max`; default offered `off, low, medium, high, max`; `xhigh` only when a model lists it; a model may define its own levels (vibe/config_values.py:12-26; vibe/core/config/models.py:586). [VERIFIED-SOURCE]
- Exact model list (mistral-large-4-0, mistral-medium-latest, deepseek-v4-1-flash-1017, zai-glm-5-3, zai-glm-5-3-flash): **dynamic**. The model catalog is fetched remotely from the provider's `/model-catalog` endpoint, fail-open to `~/.vibe/model_catalog_cache.json`, then to local config (vibe/core/model_catalog/client.py:28-60; _constants.py:21-30). The concrete ids/aliases are not in the repo; treat T3's observed list as the live catalog output. [NEEDS-RUNTIME-CHECK]

### set_session_mode / set_config_option (agent.py:1074-1124)

- `set_session_mode(mode_id)` → `agents.switch_policy(mode_id)`; non-primary ids are ignored with `null` response. [VERIFIED-SOURCE]
- `set_config_option(config_id, value)` supports exactly: `mode`, `agent`, `model`, `thinking`, `max_turns`, `max_tokens`; anything else → `InvalidRequestError` (-32602) (agent.py:1092-1114). [VERIFIED-SOURCE]
- **Model/thinking writes are persisted, not session-scoped.** `set_config_option` calls `config.write_model(model_alias=...)` without `session_only` (agent.py:1096-1103). In the backend adapter, `write_model_config` (app_server/_unified_harness_backend_adapter.py:10794-10944) without `session_only` takes `_write_default_model_config` (10846-10893) which writes `active_model` and the model's thinking level through the config orchestrator's **writable config layer** and additionally persists the session's active model/reasoning (`_persist_session_active_model`, `_persist_session_reasoning_effort`). A pick made while a turn runs is parked and applied at the next turn boundary (app_server/_runtime_resources.py:131-183 docstring). Consequence for the plugin: **switching model or thinking level in one OpenCode session changes the user's Vibe default config**. [VERIFIED-SOURCE]
- Response returns the refreshed `config_options`; a `config_option_update` is pushed when the agent profile changes behind the client's back (agent.py:745-752, 1763-1766). [VERIFIED-SOURCE]

## 7. Native tools and restriction

- Built-in tool implementations (Rust runtime, python names in `_effect_meta`): `file_system.read_file`, `file_system.write_file`, `file_system.edit`, `file_system.bash`, `skill.read` (session_updates.py:731-739); the Python builtin catalogue lists ask_user_question, bash (+windows/git-bash variants), edit, grep, read_file, skill, task (subagent), todo, web_fetch, web_search, write_file (vibe/core/tools/builtins/). [VERIFIED-SOURCE]
- Host-provided "vibe" tools routed by the runtime: `vibe.todo`, `vibe.cron`, `vibe.start_session`, `vibe.list_sessions`, `vibe.read_session`, `vibe.send_to_session`, `vibe.archive_sessions`, `vibe.restore_sessions`, goal tools, `vibe.mark_sessions_seen`, `vibe.enter_worktree`, `vibe.list_projects`, `vibe.move_to_project` (app_server/_provided_tools.py:167-190). [VERIFIED-SOURCE]
- Restriction mechanisms [VERIFIED-SOURCE]:
  - Config `enabled_tools` (explicit allowlist with glob / `re:` regex; if set, only these are active) and `disabled_tools` (denylist applied after), merged per config layer (vibe/core/config/vibe_schema.py:1053-1069). [VERIFIED-SOURCE]
  - Per-session `SessionOptions.disabled_tools` / `enabled_tools` — the ACP layer only ever sends `disabled_tools=["ask_user_question"]` (no elicitation) or nothing (agent.py:611-626). There is **no ACP-facing way to pass a custom tool allowlist/denylist for a session**; restriction must go through `~/.vibe/config.toml` layers or agent profiles. [VERIFIED-SOURCE]
  - Agent profiles (builtin `default`/`explore`/`lean` or user TOML) can pin tools/models/modes; switching them rewrites the advertised config options (agent.py:745-752). [VERIFIED-SOURCE]
  - Per-tool approval modes `allow|ask|deny|classify` (`tool_modes`; harness .../vibe/_runtime_config.py:47-48; smart-approve classifier for `classify`). [VERIFIED-SOURCE]
- **Disabled tools are not shown to the model**: tool definitions are only appended when `_passes_tool_filters` (name matches enabled and not disabled) — the tool never enters the published list (app_server/_provided_tools.py:421-426 and every append site; MCP `disabled` is documented "Tools are still discovered but hidden", vibe/core/config/models.py:236-239). [VERIFIED-SOURCE]
- MCP servers can be restricted per-server (`disabled`, `disabled_tools` in config) and per-tool via connectors/toggle ext methods (agent.py:1690-1720). [VERIFIED-SOURCE]

## 8. Permission requests

- Tool approvals arrive as `CallbackRequested` events → `session/request_permission` to the client with `options` built from the required permissions plus optional path-scope choices (agent.py:905-968; acp/utils.py:46-120). [VERIFIED-SOURCE]
- Option ids: `allow_once`, `allow_always` (session), `allow_always_permanent`, `reject_once`, plus `allow_session_exact|allow_session_directory_recursive|allow_permanent_exact|allow_permanent_directory_recursive` when path scopes are offered; `field_meta.required_permissions` carries the patterns (acp/utils.py:30-120). [VERIFIED-SOURCE]
- Outcomes map to `APPROVE / APPROVE_FOR_SESSION / APPROVE_PERMANENTLY / DENY` + optional `PathGrantScope`; reject injects feedback "User rejected the tool call; provide an alternative plan" (agent.py:922-968). [VERIFIED-SOURCE]
- User questions (ask_user_question) ride ACP elicitations (`client.create_elicitation`, form schema `q0..qn`, one_of/multi-select; agent.py:141-181, 970-999). [VERIFIED-SOURCE]
- Smart-approve: a `classify` tool mode defers to a risk classifier before asking (harness .../vibe/_runtime_config.py:44-48; app_server/_provided_tools.py comment block). [VERIFIED-SOURCE]

## 9. Client tools (fs/terminal delegation)

- Client capabilities `fs.read_text_file`/`fs.write_text_file`/`terminal` are converted into `client_tools` descriptors `filesystem/read`, `filesystem/write`, `terminal` handed to the harness (agent.py:686-712). [VERIFIED-SOURCE]
- When the harness uses them, calls are bridged to the ACP client's `fs/read_text_file`, `fs/write_text_file`, `terminal/create`, `terminal/wait_for_terminal_exit`, `terminal/output`, `terminal/kill`, `terminal/release` (`AcpClientToolHandler`, acp/tool_io.py:31-118). [VERIFIED-SOURCE]
- Whether the harness prefers client fs/terminal over its own built-ins on a given platform is decided inside the Unified Harness adapter; on Windows with terminal capability absent Vibe keeps its own shell tools. Exact per-platform choice: [NEEDS-RUNTIME-CHECK]
- The app-server↔client-tool socket contract (`agent/initialize`) documents `toolTimeoutSeconds` default **600 s** for a `tools/call` of host-provided tools (app_server/_agent_socket.py:28-45) — different budget from MCP (§11). [VERIFIED-SOURCE]

## 10. MCP client implementation

Transport and pooling (harness .../vibe/):

- stdio: one process per server identity, pooled and shared across sessions of a Host; lease-held, torn down when last lease releases (_mcp_pool.py:156-213). [VERIFIED-SOURCE]
- HTTP: `streamable-http` via MCP SDK with `read_timeout_seconds = tool_timeout_s` for calls and `startup_timeout_s` for init (_mcp_transport.py:124, 156-157, 169, 271, 295-300). [VERIFIED-SOURCE]
- Timeouts [VERIFIED-SOURCE]:
  - Config schema defaults: `startup_timeout_sec = 10.0`, `tool_timeout_sec = 60.0` per configured server (vibe/core/config/models.py:230-237). ACP `session/new` mcpServers carry no timeout fields → they get these defaults (§5).
  - Harness resolved-config dataclass defaults are 30 s / 300 s but are always overwritten by the per-server values (`_resolve_server`, app_server/mcp_catalog.py:690-721); `_mcp_pool.call_tool` uses `server.tool_timeout_s` (_mcp_pool.py:53-56); `_mcp_models.py:83` shows the 300 s default. **No hard cap** anywhere — only `gt=0` validation. [VERIFIED-SOURCE]
  - For OpenCode-provided MCP servers over ACP session/new: expect **60 s tool timeout / 10 s startup** unless the user's `~/.vibe/config.toml` overrides per server. A long-running host tool (e.g. Playwright waits) should therefore be exposed as a Vibe "provided" client tool (600 s) or configured per server in config.toml, not passed via `mcpServers`. [VERIFIED-SOURCE + inference]
- Retries [VERIFIED-SOURCE]: on `MCPTransportDisconnected` the pooled connection reconnects and the request is retried exactly once (_mcp_pool.py:97-101). A plain timeout is **not** retried; it becomes `MCPRuntimeFailure(code="mcp_timeout", retryable=True)` (_mcp_transport.py:469-472, _mcp_models.py:270-274) and surfaces to the model as a failed tool result (`RustToolFailedEvent`, _mcp_actions.py:24-43) — the model may retry itself. No automatic re-delivery of the call.
- Cancellation [VERIFIED-SOURCE]: there is a known limit — "the cap stops only work on this loop. A remote MCP or connector server keeps running its handler after the call fails, despite the 'was cancelled' message" (harness .../vibe/_local_actions.py:899-921). Cancellation is not propagated to the remote MCP server.
- Sampling: per-server opt-in `sampling_enabled` (`sampling/createMessage`) (vibe/core/config/models.py:239-242). [VERIFIED-SOURCE]
- OAuth for MCP servers: discovery/auth handled by the catalog; failures surface as `needs_auth` and a message "MCP OAuth login is required for: <aliases>. Run `/mcp login <alias>` in Vibe." (agent.py:725-735; mcp_runtime.py:1010-1035). [VERIFIED-SOURCE]

## 11. session/prompt, streaming updates, usage

- Prompt content: text blocks concatenated with `\n\n`; image blocks → attachments; embedded resources and resource links preserved; blocks whose `field_meta.automatic` is truthy are moved to the end and excluded from the title (acp/content.py:33-92). [VERIFIED-SOURCE]
- `session/prompt` `_meta`: only `user_display_content` is parsed (`USER_DISPLAY_CONTENT_META_KEY`, acp/user_display_content.py:7-13); everything else ignored. [VERIFIED-SOURCE]
- Leading `/command` text is intercepted by the ACP command controller (slash commands/skills) and either answered directly or injected as a prompt (agent.py:824-838). [VERIFIED-SOURCE]
- `PromptResponse`: `stop_reason` ∈ `end_turn` (plus `_meta.show_feedback_prompt` occasionally), `cancelled`, `max_tokens`, `max_turn_requests`; always carries `usage` (agent.py:841-903, 348-355). [VERIFIED-SOURCE]
- Streaming session updates (session_updates.py): `user_message_chunk`, `agent_message_chunk`, `agent_thought_chunk`, `tool_call`/`tool_call_update` (kinds other/execute/edit/search/read/fetch/think), `plan` (from todo effects; `field_meta.effect_entry_id`), `session_info_update` (title), `config_option_update`, `usage_update`; history replay on `session/load`. Tool-call `field_meta` includes `tool_name`, `effect_kind`, query/path/skill/child-session details (session_updates.py:59-75, 731-760). [VERIFIED-SOURCE]
- Extra notifications: `_session/retrying` `{sessionId, category, detail}` on turn retries and `_config/changed` when org config changes (agent.py:401-424, 757-768). [VERIFIED-SOURCE]
- Subagent delegation appears as a tool call with kind `think`, `field_meta {agent, task, child_session_id, turn_count, response}` (session_updates.py:741-758). Child sessions cannot themselves spawn subagents (subagents disabled in child config; harness .../vibe/_subagents/_configuration.py:488-500). [VERIFIED-SOURCE]

### Usage reporting

- `PromptResponse.usage` = session-cumulative `Usage{input_tokens, output_tokens, total_tokens, cached_read_tokens}` from `runtime.stats.token_usage` (agent.py:1768-1775). Cache reads map to `cached_read_tokens` (`or None`). [VERIFIED-SOURCE]
- Unsolicited `usage_update` after every turn, on stats changes, after cancel, and on session load (agent.py:729-741, 841-903, 1777-1805): `used = stats.context_tokens`, `size = runtime.context_window`, `cost` (USD, only when > 0), and `_meta`: `steps`, `promptTokens`, `completionTokens`, `cachedTokens`, `totalTokens` (all session-cumulative), `tokensPerSecond`, `lastTurnDuration`, `lastTurnTotalTokens` (per-turn). So: **cumulative per session** in the top-level fields + per-turn context in `_meta`. [VERIFIED-SOURCE]
- The runtime probe did not exercise prompts, so exact wire numbers are unverified: [NEEDS-RUNTIME-CHECK]

## 12. Compaction

- `auto_compact_threshold` (int, `gt=0`; `0` is refused — "There is no 'off' value"; unset → each model's default derived from its context window; out-of-range values are clamped with a warning) (vibe/core/config/vibe_schema.py:1001-1010; vibe/core/config/models.py:532-541). A legacy `-1` "unset" is migrated away (config/_migration.py:338-356). [VERIFIED-SOURCE]
- Compaction runs as a dedicated completion (`purpose == "compaction"`, optional `compaction_model`, `compaction_max_tokens`, `compaction_reasoning_limit_tokens`) (harness .../vibe/_completion.py:240-243, 586-723). [VERIFIED-SOURCE]
- Surfaced to the ACP client as a tool call: "Compacting conversation history..." → "Compacted conversation history" / "Compaction failed" (acp/utils.py:216-246). No approval required. [VERIFIED-SOURCE]

## 13. Session persistence, list/load/fork/resume/delete

- Persisted under `~/.vibe/logs/session/` (`SESSION_LOG_DIR`; default `save_dir` of `SessionLoggingConfig`) as `<id>/meta.json`, `<id>/messages.jsonl`, plus a `.session_index.json` index (vibe/core/paths/_vibe_home.py:14-18; vibe/core/config/models.py:116-133; vibe/core/session/session_index.py:16-18). The harness adds a `journal/*.jsonl` segment store (harness .../vibe/_storage.py:165-166). [VERIFIED-SOURCE]
- `session/list` → `ListSessionsResponse` from the index (cwd filter, title fallback to first-message preview, updated_at ISO) (agent.py:1052-1072). [VERIFIED-SOURCE]
- `session/load` → resumes from storage: loads the complete history (paginated, 500/page) then replays `session_update`s for every entry, then sends modes/config options/usage (agent.py:573-597, 660-669). Unknown id → `SessionNotFoundError` (from app-server NOT_FOUND, agent.py:614-618). [VERIFIED-SOURCE]
- `session/resume` re-attaches an already-live session or creates one from storage (agent.py:1158-1178). `session/fork` (with optional `messageId`) forks storage state and creates a new live session with a **new session id** (agent.py:1125-1156). [VERIFIED-SOURCE]
- Extension methods: `session/set_title`, `session/delete`, plus trust (`trust/status`, `trust/decision`), rewind, review, loops (cron), connectors, identity/account, logLevel, voice (agent.py:1196-1310). [VERIFIED-SOURCE]
- Workspace trust: a new session returns `_meta.workspace_trust`; untrusted directories go through `trust/decision` which requires a valid Vibe-created sessionId (agent.py:1526-1568). [VERIFIED-SOURCE]

## 14. System prompt control

- **No ACP path to replace or append to the system prompt.** `session/new` and `session/prompt` `_meta` are ignored (except `user_display_content` on prompts); there is no system-prompt capability in `InitializeResponse` (agent.py:478-563, 813-836). [VERIFIED-SOURCE]
- AGENTS.md: loaded automatically host-side — a builtin post-tool hook lazily injects discovered AGENTS.md contents (per directory between the read file and project root) into the session; "The Unified Harness core never loads AGENTS.md docs; the host composes the context" (app_server/_agents_md_hooks.py:1-77). [VERIFIED-SOURCE]
- Project instructions for a session can also arrive through the internal agent socket (`instructions` in `agent/initialize`), but that surface is not exposed over ACP (app_server/_agent_socket.py:36-39). [VERIFIED-SOURCE]
- Practical implication for the OpenCode plugin: OpenCode's system prompt cannot be pushed into Vibe; only the user's own AGENTS.md / Vibe agent profiles / config shape Vibe's behavior. [VERIFIED-SOURCE]

## 15. session/cancel and process lifecycle

- `session/cancel` → telemetry record + `session.cancel_prompt()` → app-server `interrupt()` if a turn is active; the still-open `session/prompt` call then resolves normally with `PromptResponse(stop_reason="cancelled", usage=...)` (agent.py:1000-1006, 841-859; acp/session.py:44-48). [VERIFIED-SOURCE]
- Cancel while the client answers a permission callback closes the callback; the turn reports its own stop reason (agent.py:735-743). [VERIFIED-SOURCE]
- Lifecycle: stdio JSON-RPC, newline-delimited, line-buffered on all three streams (entrypoint.py:82-86). SIGTERM cancels the server task with a 1 s close budget (`_SIGTERM_CLOSE_TIMEOUT_SECONDS`, agent.py:1860-1895); Ctrl-C closes the agent with 1 s timeout. `close()` closes every session and the passive host (agent.py:1018-1032). [VERIFIED-SOURCE]
- Runtime probe: after `initialize` + stdin close the process exits with code 0, stderr empty, within seconds. [VERIFIED-RUNTIME]
- Crash reporting (Sentry) starts only if config allows; self-hosted service logging at startup (entrypoint.py:58-77). [VERIFIED-SOURCE]

## 16. Documented contracts (docs.mistral.ai)

- "Use Vibe in other IDEs" (https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides) [DOCUMENTED]:
  - Vibe implements ACP and is published in the ACP registry; run `vibe-acp` from any ACP-compatible client (Xcode, JetBrains 2025.3.2+ with AI Assistant, Zed via `agent_servers`).
  - In ACP clients Vibe "uses the same engine, configuration, and customization layer as the supported surfaces, including agents, skills, and MCP servers" — i.e. `~/.vibe/config.toml`, agents, skills and MCP servers are shared with the CLI.
  - The client must authenticate with a Mistral account / API key (browser sign-in on first connect).
  - The Mistral Code Enterprise JetBrains plugin is deprecated; ACP is the supported path.
- ACP protocol overview (agentclientprotocol.com) confirms the update taxonomy Vibe emits (message chunks, tool calls/updates, plans, mode changes, compactions, subagent sessions) and the `_meta`/underscore-method extensibility rules. [DOCUMENTED]

## 17. Gaps and open runtime checks

| Question | Status |
| --- | --- |
| Exact advertised model ids/aliases & thinking levels (T3 list) | [NEEDS-RUNTIME-CHECK] — dynamic remote catalog; verify with a `session/new` probe |
| Harness's client-fs/terminal vs built-in preference per platform | [NEEDS-RUNTIME-CHECK] |
| `session/list` response shape over the wire (probe didn't await it) | [NEEDS-RUNTIME-CHECK] |
| Whether ACP `session/new` servers honor config.toml per-server timeout overrides of the same name | [NEEDS-RUNTIME-CHECK] (merge is by `name`, so likely yes) |
| Behavior of `session/prompt` before `authenticate` on a configured-but-expired key | [NEEDS-RUNTIME-CHECK] |

## 18. Runtime probe artifacts

- Probe script (kept, unexecuted upstream data): `.upstream/acp_probe.py` in this repo — sends `initialize` (+ optional `session/list`), closes stdin, redacts token/email-like strings. It never sends `session/prompt`.
- Raw initialize response: §3 above. `--version` → `vibe-acp.exe 3.1.4`; `--help` → only `-h/-v/--setup`. [VERIFIED-RUNTIME]
