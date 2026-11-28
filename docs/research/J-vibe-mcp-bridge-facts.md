# J — Vibe ↔ OpenCode MCP bridge facts (vibe v3.1.4)

Read-only research on the pinned upstream checkout at
`.upstream/mistral-vibe` (Python under `vibe/`, Rust under `harness/core`,
unified-harness runtime under `harness/runtimes/python/python/mistralai_vibe_local_harness/`).
All paths below are relative to that checkout unless prefixed `~` (user config home).
Marks: **VERIFIED-SOURCE** (read this session) / **INFERRED** (reasoned, not directly quoted).

Answers target the architecture where ALL tools reach the model through one MCP
server (say `opencode`) passed in ACP `session/new.mcpServers`, with Vibe's own
native tools unusable.

---

## Q1 — Call-time denial of native tools

### The two tool namespaces

The ACP runtime is the unified harness. Its model-visible tool list has two
kinds of entries:

1. **Rust builtins** (Core-native): `file_system.read_file`, `file_system.write_file`,
   `file_system.edit`, `file_system.bash` — always published to the model via
   `RustHarnessSettings.file_system` / `command_environment`
   (`vibe/app_server/_runtime.py:2237-2245`, `FILE_SYSTEM` built unconditionally in
   `harness/runtimes/python/python/mistralai_vibe_local_harness/vibe/_file_tools.py`).
   They cannot be removed from the model's tool list by config (matches upstream
   issue #1552, given as a known fact). They are denied **at call time** instead.
2. **Provided tools**: Vibe's own app tools (`todo`, `scratchpad`, `cron`,
   `start_session`, `ask_user_question`, …) and MCP tools. They ARE filtered at
   catalogue level and disappear from the model's tool list entirely.

### Config keys (top level of `config.toml`)

| Key | Semantics |
|---|---|
| `enabled_tools: list[str]` | Allowlist. If non-empty, only matching catalogue tools are active (`vibe/core/config/vibe_schema.py:1053-1060`). |
| `disabled_tools: list[str]` | Denylist applied **after** the allowlist (`vibe_schema.py:1061-1069`). |
| `tools.<name>.permission` | `"always" \| "ask" \| "never"` per tool (`ToolPermission`, `vibe/core/tools/models.py:14-17`; table `tools: dict[str, dict[str, Any]]` at `vibe_schema.py:1037-1042`). |
| `tools.<name>.allowlist` / `.denylist` | Path/command patterns; denylist → NEVER, allowlist → ALWAYS (`vibe/core/tools/utils.py:96-104, 300-360`). |
| `tools.<name>.outside_workdir` | `"ask" \| "deny"` (`OutsideWorkdirPolicy`, `vibe_schema.py:1043-1052`). |
| `mcp_servers[].disabled` / `.disabled_tools` | Whole-server off / per-tool hide; `disabled_tools` takes raw remote names (`vibe/core/config/models.py:225-254`), hidden tools get no route (`_mcp_naming.py:133-135`). |
| `enable_mcp`, `enable_connectors` | Master switches for MCP/connector discovery (defaults true, `vibe_schema.py:1094-1096` area). |

**Pattern language** (`vibe/core/utils/matching.py:16-35`): case-insensitive
`fnmatch` globs (`opencode_*`), or regex with a `re:` prefix matched with
`fullmatch` (`re:^opencode_.+`). Same matcher is used by
`enabled_tools`/`disabled_tools` in `ToolManager.available_tools`
(`vibe/core/tools/manager.py:167-185`) and in `vibe_tool_groups`
(`vibe/app_server/_provided_tools.py:215+`, per-tool `_passes_tool_filters`).

**Name a pattern must match:** the published **display name**, `<server_alias>_<remote_name>`
normalized to an identifier (`harness/runtimes/python/python/mistralai_vibe_local_harness/vibe/_mcp_naming.py:142-152`;
collision suffixing via digest). The model calls the tool through its **route**
`mcp_<server>.<tool>` (`_mcp_naming.py:64-77`); the permission resolver maps
route → display name via `ProvidedToolNames.resolve`
(`vibe/app_server/_unified_permissions.py`, class at ~line 160: "a route is built
from normalized identifier segments (`mcp_data_api.create_issue`) while Vibe's
config key keeps the raw alias and remote name (`data-api_create-issue`)").

### What `enabled_tools`/`disabled_tools` actually do per tool class

- **Provided/Vibe app tools** (todo, scratchpad, cron, …): removed from
  `available_tools` → not published to the model at all (`_provided_tools.py`
  gates every entry with `_passes_tool_filters(..., enabled, disabled)`;
  `ask_user_question` group gated on `"ask_user_question" in available_tools`,
  `_runtime.py:2255-2267`). A tool absent from the catalogue cannot be called —
  denial is instantaneous and invisible to the model (no tool existed).
- **Python-catalogued tools backing Rust builtins**: when a builtin's Vibe sources
  are all filtered out, the builtin's Rust `tool_mode` becomes `deny`:
  `_rust_tool_modes` (`vibe/app_server/_runtime.py:3248-3316`) maps each Rust
  builtin to the strictest Vibe permission across its sources; "A builtin is
  denied when the catalogue offers no tool it stands for, so a `config/write`
  that removes every shell tool also stops the Runtime from running commands".
  The tool **stays in the model's list** and the refusal lands at call time —
  consistent with #1552.
- **MCP tools of servers Vibe did not configure**: the `opencode` server arrives
  through `session/new.mcpServers` and is Vibe's *only* catalogue MCP source
  under this architecture.

### What the model sees when a denied tool is called

- Rust builtin denied by mode → tool result failure "Tool call denied by
  permission policy." with protocol code `permission_denied`
  (`harness/core/src/core/tools/result.rs:42-53`). VERIFIED-SOURCE.
- Provided tool with `permission = "never"` → `PermissionOutcome(decision="deny",
  reason=f"Tool '{name}' is permanently disabled")`
  (`vibe/app_server/_unified_permissions.py`, `_resolve_provided_tool` /
  `_OUTCOME_BY_PERMISSION` `NEVER→"deny"`, line ~206). VERIFIED-SOURCE.
- A tool filtered out of the catalogue is not in the model's tool list, so the
  model has no way to call it. VERIFIED-SOURCE.

### Modes / approval gates

`ToolGate` (`_runtime.py:3240-3245`): `PROMPT` (default; ask per call),
`CLASSIFIER` (smart-approve), `BYPASS`. Gate resolution:
`_effective_bypass_tool_permissions(config, options.auto_approve)`
(`_runtime.py:3123-3129`): `(requested or config.bypass_tool_permissions) and
config.enable_auto_approve`; config key `bypass_tool_permissions: bool = False`
(`vibe_schema.py:1427`), `enable_auto_approve: bool = True` (`vibe_schema.py:1192-1200`,
"when false, no policy with the 'yolo' safety level is available and the flag and
bypass_tool_permissions are ignored (per-tool permissions still apply)").

### Minimal allowlist that permits exactly the `opencode` MCP tools

```toml
# VIBE_HOME/config.toml  (fresh home, nothing else)
enabled_tools = ["opencode_*", "search_tool_functions", "run_typescript"]
```

- `opencode_*` keeps every tool of the one MCP server (display names
  `opencode_<tool>`). VERIFIED-SOURCE for the naming and the glob matcher.
- `run_typescript` and `search_tool_functions` are **Rust top-level programmatic
  tools**, not python-catalogue tools (referenced as such in
  `session_api/app_server/session/models/configuration.py:120` and exercised as
  top-level tools in `harness/core/src/tests/acceptance_scenarios/builtin_features.rs:202,344`).
  Keeping them in `enabled_tools` is the belt-and-braces form; they are the only
  channel through which the model reaches MCP tools in the unified runtime.
  The pattern list is also harmless if they are not catalogue-filterable. INFERRED
  (exact interaction of the globs with these two Rust tools not directly observed).
- Everything else (bash, read_file, write_file, edit, grep, todo, scratchpad,
  cron, start_session, enter_worktree, projects, session peers, ask_user_question,
  web_fetch/web_search, task, skill) is filtered out of the Vibe catalogue; the
  Rust filesystem/shell builtins remain model-visible but refuse at call time.
- Additional hardening (orthogonal to the catalogue): `enable_subagents = false`,
  `enable_background_processes = false` remove those features outright
  (`_runtime.py:2222-2232` wires `RustEnabledAgentTools` /
  `RustEnabledRuntimeToolFeature` only when enabled). VERIFIED-SOURCE.
- Env-var leak note (Q2): any `VIBE_*` variable in the process environment is a
  config layer and can re-widen the allowlist (see Q2), so the plugin must scrub
  the environment, not only write a minimal `config.toml`.

---

## Q2 — Project-level overrides

### Files loaded (and when)

| File | Loaded? |
|---|---|
| `VIBE_HOME/config.toml` | Always (user layer). Under the plugin's fresh, empty `VIBE_HOME` it starts empty. VERIFIED-SOURCE (`vibe/core/config/harness_files/_harness_manager.py:121-124`). |
| `<trusted cwd>/.vibe/config.toml` | Only when the session cwd is a **trusted folder** (`_trusted_workdir` requires `trust_store.is_trusted(cwd) is True`, `_harness_manager.py:112-119, 126-134`). A fresh `trusted_folders.toml` trusts nothing → project config is NOT loaded. VERIFIED-SOURCE. |
| `<cwd>/AGENTS.md`, parent walks | Same trust gating (`load_project_docs` walks from each project root to its trust root, `_harness_manager.py:236-262`). Untrusted cwd → no AGENTS.md injection. VERIFIED-SOURCE. |
| `VIBE_HOME/AGENTS.md` | User-level doc, gated on `"user" in self.sources` (`_harness_manager.py:276-286`). Present only if the plugin writes one into the fresh home. VERIFIED-SOURCE. |
| `VIBE_HOME/tools/`, `skills/`, `agents/`, `plugins/`, `prompts/` | Read only when the "user" source is active; absent from a fresh home → nothing discovered (`_harness_manager.py:157-183, 221-234`). VERIFIED-SOURCE. |
| `<root>/.vibe/{tools,skills,plugins,agents}` | Discovered per project root, but project roots only exist when the source is enabled and (for config/AGENTS.md) trusted. VERIFIED-SOURCE (`_harness_manager.py:190-215`; `find_local_config_dirs` at `_local_config_files.py`). |

### Trust store

`trusted_folders.toml` lives at `VIBE_HOME/trusted_folders.toml`
(`vibe/core/paths/_vibe_home.py:20`). A fresh dir has none → nothing trusted →
no project layer at all. VERIFIED-SOURCE. (Trust can also be granted per-process
via `trusting(root)` — process-local, never persisted; `_harness_manager.py:104-110`.)

### Env vars — the layer that survives scrubbing of files

An **environment config layer** reads `VIBE_*` variables through pydantic-settings
with prefix `VIBE_` and nested delimiter `__`
(`vibe/core/config/layers/environment.py:1-80`: "Reads `VIBE_*` env vars via
pydantic-settings … A top-level field whose variables do not parse is ignored
with a warning"). So e.g. `VIBE_ENABLED_TOOLS='["*"]'` (list) or
`VIBE_TOOLS__BASH__PERMISSION="always"` would re-widen what the config file
narrowed, sitting in a layer above project config
(`default_orchestrator.py:40-77` order: defaults → model catalog → GrowthBook →
user → project → **environment** → overrides → agent profile → admin).
VERIFIED-SOURCE (layer existence, prefix, delimiter, ordering).

**Consequence for the plugin:** scrub the child process environment of every
`VIBE_*` variable (or set each deliberately, e.g. `VIBE_HOME`), because files
alone cannot pin the config while env vars sit above them.

### VIBE_HOME contents the plugin must own

`_vibe_home.py:16-43` enumerates: `config.toml`, `trusted_folders.toml`,
`tools/`, `skills/`, `agents/`, `plugins/`, `prompts/`, `hooks.toml`,
`projects.toml`, `logs/`, caches. A fresh directory with only a generated
`config.toml` loads nothing else. VERIFIED-SOURCE.

---

## Q3 — Auto-approving exactly the bridge MCP tools

### How MCP tool calls are approved

- Provided/MCP tools have **no per-name entry in `tool_modes`**
  (`_runtime.py:3318-3325`: "Mode gating provided/MCP tools, which have no
  per-name entry in tool_modes"). Their gate is the session's `ToolGate`:
  `PROMPT → "ask"`, `CLASSIFIER → "classify"`, `BYPASS → "allow"`
  (`_rust_provided_tool_mode`). VERIFIED-SOURCE.
- Under `PROMPT` (the default), each MCP call produces a Core approval, which the
  ACP agent surfaces as `session/request_permission`
  (`vibe/acp/agent.py:906-915`, `_answer_callback` →
  `self.client.request_permission(...)`). This matches the P3 live-run
  observation (`session/request_permission` for `mcp_opencode.slow` in
  accept-edits mode). VERIFIED-SOURCE (mechanism) + given live fact.
- The per-call resolver consults, in order: session-scoped grants
  (`PermissionStore`, this session only), then `tools.<display_name>.permission`
  (`_unified_permissions.py`, `_decide` → `_resolve_provided_tool`, with
  `get_tool_config(name, default_permission=ASK)` at `manager.py:431-443`).
  A handful of session-management tools are allow-by-default
  (`_ALLOWED_BY_DEFAULT` = cron/list_projects/list_sessions/mark_seen/read_session,
  `_unified_permissions.py` ~line 130). VERIFIED-SOURCE.

### Config that auto-approves exactly the `opencode` server's tools

Per tool, in `VIBE_HOME/config.toml` (display-name keys, not route names):

```toml
[tools.opencode_slow]
permission = "always"
```

- `permission = "always"` → `_OUTCOME_BY_PERMISSION` maps it to `allow`
  (`_unified_permissions.py:206`); the call runs without any prompt.
  VERIFIED-SOURCE.
- `permission = "never"` → deny with reason "Tool '<name>' is permanently
  disabled". VERIFIED-SOURCE.
- The plugin must enumerate its own tool names when generating the config (the
  `tools` table is exact-name keyed; the display-name normalization described in
  Q1 applies). INFERRED (no glob support observed at the `tools.<name>` level).

### What NOT to use

- `bypass_tool_permissions = true` (or the session `--auto-approve`/`--yolo`
  option, `SessionOptions.auto_approve`, `protocol.py:427`) flips the whole
  session to `ToolGate.BYPASS` — every gated builtin *and* every provided/MCP
  tool auto-runs. All-or-nothing, exactly what the bridge must avoid.
  VERIFIED-SOURCE (`_runtime.py:2073-2092, 3123-3129`).
- `enable_auto_approve = false` is the enterprise clamp: it removes the
  auto-approve policy and ignores the flag; per-tool permissions still apply —
  useful to make the bridge's per-tool config the *only* approval path.
  VERIFIED-SOURCE (`vibe_schema.py:1192-1200`).
- The `options.auto_approve` flag passed at session start is clamped by
  `resolve_start_auto_approve` (`_auto_approve_option.py:10-31`). VERIFIED-SOURCE.

---

## Q4 — MCP call identity and retries

### What one `tools/call` request contains

The ACP runtime's MCP execution for an HTTP server is `call_http`
(`harness/runtimes/python/python/mistralai_vibe_local_harness/vibe/_mcp_transport.py:108-130`):
per call it opens a **fresh streamable-HTTP MCP session**
(`async with _http_session(server, authorization, ...) as session`) and calls
`session.call_tool(tool_name, arguments, read_timeout_seconds=server.tool_timeout_s)`
— nothing else. VERIFIED-SOURCE.

Consequences, per request on the wire:

- `name` + `arguments` only; **no `_meta`**: no progressToken, no ACP
  `toolCallId`, no effect id is attached (`call_http` passes no `meta` and no
  `progress_callback`). VERIFIED-SOURCE.
- JSON-RPC `id`: allocated by the MCP SDK dispatcher's per-session counter
  (`mcp/shared/jsonrpc_dispatcher.py:307, 774-775` — `self._next_id` starting at
  0, incremented). Because the session is fresh per call, ids are small integers
  that restart for every tool call. VERIFIED-SOURCE (SDK 2.x as pinned; the exact
  start value differs by negotiated version). INFERRED (restart-per-call from
  fresh-session construction).
- HTTP headers: static/OAuth authorization headers from the resolved snapshot;
  `Mcp-Session-Id` unique per call (new session each time). VERIFIED-SOURCE for
  header plumbing; the uniqueness claim follows from the fresh-session-per-call
  structure. INFERRED.

**Bottom line for a bridge server: a retry of the same invocation is
indistinguishable from a new legitimate call with identical arguments** — same
name/arguments, fresh session id, fresh JSON-RPC id, no `_meta`. VERIFIED-SOURCE
(structure) / INFERRED (exhaustiveness).

### When Vibe re-sends the same tools/call

- **Reconnect**: `_mcp_pool.py:_execute_with_reconnect` re-executes the same
  `_Request` once after `MCPTransportDisconnected` (stdio path; ~line 99-115).
  For HTTP, `call_http` makes a single attempt; failures propagate (the MCP
  runtime layer may retry per its backoff policies, `_mcp_runtime.py:216-235`).
  VERIFIED-SOURCE for the stdio reconnect; INFERRED for HTTP retry policy
  details.
- **Session resume**: a program restored from a checkpoint re-runs its tail and
  re-issues outstanding operations (upstream issue #1231, given). The restored
  program's calls are re-sent with the same name+arguments and no distinguishing
  marker. INFERRED (checkpoint/program.rs restore path read; live behavior not
  run this session).
- `session/load` replay (Q7) replays history to the client but does not by
  itself re-execute MCP calls. VERIFIED-SOURCE for the replay path
  (`vibe/acp/agent.py:573-599`, `replay_session_updates`); INFERRED for the
  no-re-execute claim in the absence of a live run.

### Correlating a call with its ACP toolCallId

The ACP-visible tool call id is the **action id** Core derives (UUIDv5,
`harness/core/src/core/action_id.rs:9-48`, `derive("tool", …)`), exposed as
`toolCallId` in `session/update` `tool_call` notifications
(`vibe/acp/session_updates.py:337-344`, `tool_call_id=entry.id`). None of these
values is forwarded to the MCP server in `_meta` (Q4 above). A bridge server
cannot correlate its `tools/call` with the ACP toolCallId from the request
alone. VERIFIED-SOURCE.

---

## Q5 — Ordering and batch boundary

- Program evaluation produces tool calls; Core turns each into an action with a
  deterministic action id (`execution.rs`, `effect_id_for_operation`,
  `action_id.rs:36-39`), and the Host executes them
  (`harness/runtimes/python/python/mistralai_vibe_local_harness/runtime.py:250-410`,
  `_execute` dispatch by action kind). VERIFIED-SOURCE.
- Each action's start is projected into public history (`apply_action_started`,
  `harness/runtimes/python/python/mistralai_vibe_local_harness/vibe/_projection.py:181-213`,
  recording `call_id` + arguments) and forwarded to the ACP client as
  `session/update` `tool_call` (status pending), then `tool_call_update` when it
  settles (`vibe/acp/session_updates.py:336-390`). VERIFIED-SOURCE.
- Concurrency inside one program round: the model issues several MCP calls (e.g.
  with `Promise.all`); the V8 evaluation records all of them before the first
  await settles, Core admits them as separate pending operations in the same
  round, and the Runtime executes them concurrently. VERIFIED-SOURCE for the
  mechanism (`admit_pending_operations` executes a round's calls as separate
  actions; `runtime.py` schedules each action as its own task). INFERRED for the
  exact interleaving of HTTP requests (not traced to the wire).
- Update ordering: `tool_call` (pending) per operation in program order, then
  `tool_call_update` per operation as results arrive. VERIFIED-SOURCE
  (`_session_api_events.py` / `session_updates.py`).
- Knowing "the turn is blocked only on outstanding MCP calls": an external
  client can observe pending `tool_call` entries with no streaming deltas and
  the turn not terminal, but **there is no dedicated "waiting on tools"
  ACP update** — the batch boundary is only implicit. INFERRED (no such update
  found in the update vocabulary; absence of evidence from the update-schema
  surface read this session).

---

## Q6 — Abandonment and cancellation

- **60 s program budget** (`settings.tools.programmatic.max_elapsed_ms`, wired at
  `_runtime.py:2222-2229`): when used up, Core stops the program **before its
  next tool call** — "When the budget is used up, the program stops before its
  next tool call or step with a `ProgramBudgetExceeded` failure"
  (`harness/core/src/core/features/programmatic_tool_calling/time_budget.rs:1-9`).
  "A running tool call is never cut short" (same docstring): already-dispatched
  MCP calls run to completion; their results are recorded, but the program has
  stopped. VERIFIED-SOURCE. The failure surfaces as the run_typescript tool
  result with `ProgramBudgetExceeded` (`budget_exceeded_error`,
  `time_budget.rs:56-66`); the model can then re-issue calls in a fresh program.
  VERIFIED-SOURCE.
- **`session/cancel`** (ACP `session/cancel` → `agent.py:1000-1007` →
  `session.cancel_prompt()` → app-server interrupt): the turn is interrupted;
  in-flight MCP calls are abandoned by the turn (their tasks cancelled with the
  turn's task tree; the MCP transport is not torn down session-wide — the stdio
  pool outlives leases, `_mcp_pool.py` docstring and `aclose`/`_fail_pending`).
  VERIFIED-SOURCE for the ACP cancel path and pool lifecycle; INFERRED for the
  exact fate of one in-flight HTTP request (cancellation propagation not traced).
- **After cancel, what reaches the server**: the MCP server may still see the
  HTTP request complete server-side (no `notifications/cancelled` is sent on the
  MCP wire by this path — Vibe does not emit MCP cancellations for cancelled
  turns; INFERRED, no cancellation emission found). A late result has nowhere to
  go: the pending action is dropped with the turn. INFERRED.
- **Parked-call delivery**: a call parked by the client past the turn's end
  cannot be delivered by any means afterwards; the session's history records the
  action as it was when the turn ended (checkpoint), and a later
  `session/load` replays it as it was recorded. INFERRED (from the projection/
  checkpoint restore semantics read this session; no live run).

---

## Q7 — Session resume / load / fork

- **`session/load`** exists in vibe-acp 3.1.4
  (`vibe/acp/agent.py:573-599`): creates the app-server session from a stored
  session id, then replays the whole public history to the client as
  `session/update` notifications (`replay_session_updates`), plus usage.
  VERIFIED-SOURCE. It does not re-run model turns or MCP calls; it replays
  recorded entries. VERIFIED-SOURCE for the replay loop; INFERRED for the
  no-re-execution (no live run).
- **`session/fork`** exists (`agent.py:1125-1156`): forks the app-server session
  at an optional `message_id` (`ForkSessionParams`), creating a new session id,
  then responds like a new session. VERIFIED-SOURCE.
- **`session/resume`**: the ACP-level method is `load_session` (ACP
  `session/load`); a `resume_session` handler also exists at
  `agent.py:1158-1180` returning a `ResumeSessionResponse` for an already-created
  session id. VERIFIED-SOURCE.
- Checkpoint restore of a program tail (upstream #1231): pending operations
  recorded in the journal are restored and re-issued
  (`harness/core/src/core/checkpoint/v1/program.rs:360-410` restores
  `PendingExternalCall` records; `UnfinishedOperation` classification in
  `state.rs`). VERIFIED-SOURCE for the restore structures; INFERRED for the
  re-issuance behavior (no live run).

---

## Q8 — System prompt mechanics

- `system_prompt_id` is a top-level config key
  (`vibe/core/config/vibe_schema.py:1434`), default the CLI variant; resolved via
  `load_system_prompt` (`vibe/core/prompts/__init__.py:110-118`): builtin ids
  (`cli`, `explore`, `tests`, `lean`, `minimal` → `vibe/core/prompts/*.md`), or a
  custom `<id>.md` in the project/user prompt dirs:
  - project: `<trusted project root>/.vibe/prompts/*.md`
    (`_harness_manager.py:221-227`);
  - user: `VIBE_HOME/prompts/*.md` (`_harness_manager.py:229-234`).
- **Fallback when the file is missing**: `load_prompt` raises
  `MissingPromptFileError` naming the setting, the id and the available ids
  (`vibe/core/prompts/__init__.py:44-58, 80-108`) — there is no silent fallback;
  an unknown `system_prompt_id` fails the config load. VERIFIED-SOURCE.
- Template variables: prompt files are plain Markdown read verbatim
  (`read_safe(...).text.strip()`); no template-variable substitution was found
  in the loader. VERIFIED-SOURCE (loader read end-to-end).
- To suppress Vibe's own AGENTS.md/tool-instructions injection, the keys are
  `include_project_context = false` (gates project-context/AGENTS.md handling,
  `vibe_schema.py:1485`; consumed at `_runtime.py:265-275, 430-445`) plus the
  fresh-`VIBE_HOME` posture from Q2 (no `AGENTS.md`, no skills/agents dirs).
  VERIFIED-SOURCE for the key and its consumers. `system_prompt_id = "minimal"`
  is the smallest stock prompt (enum at `prompts/__init__.py:22-30`).
  VERIFIED-SOURCE for the enum; the "smallest" characterization is INFERRED from
  the prompt files' names.

---

## Open live checks (what only a run can settle)

1. **Q4/Q6 duplicates**: start a session whose MCP server delays, kill/restart
   the ACP process mid-call, `session/load`, and observe whether the server sees
   a re-issued `tools/call` and with which headers (`Mcp-Session-Id`) and JSON-RPC
   ids; same for a `session/cancel` during an in-flight call.
2. **Q5 batch boundary**: run one `run_typescript` with two `Promise.all` MCP
   calls and record the exact `session/update` sequence and whether both HTTP
   requests are observable as concurrent from the server.
3. **Q1 catalogue reach**: confirm on a live session that
   `enabled_tools = ["opencode_*", …]` leaves the filesystem builtins
   model-visible and denied at call time (matching #1552), and that
   `search_tool_functions`/`run_typescript` remain callable.
4. **Q3 per-tool auto-approve**: verify `[tools.opencode_<tool>] permission =
   "always"` suppresses `session/request_permission` for that tool under the
   default mode (the P3 run showed the ask under accept-edits; the always-side
   was not exercised live).
5. **Q2 env scrub**: run with a hostile `VIBE_ENABLED_TOOLS` exported and confirm
   the environment layer's warning/no-op behavior matches `_EnvBase`'s
   parse-ignore semantics for list fields.
