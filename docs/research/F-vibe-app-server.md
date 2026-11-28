# F. Vibe app-server protocol as transport for OpenCode V2 (research)

Researched against the source clone `.upstream/mistral-vibe` at tag **v3.1.4**, commit
`e76235b203b8965af584e88e69284bc704c31a1f` (verified: `git log -1` shows HEAD = tag v3.1.4).
Installed distribution inspected at `C:\Users\User\.t3\tools\mistral-vibe\3.1.4\windows-x86_64\`.
T3 PR inspected read-only via `gh pr view/diff 31881 -R pingdotgg/t3code` (cache: `.upstream/pr-31881.diff`, gitignored).

Context: our ACP+MCP PoC failed because in Vibe 3.1.4 every MCP tool is exposed to the model
only as `exposure="programmatic"` (harness/runtimes/python/python/mistralai_vibe_local_harness/vibe/_host.py:5762,5783,
function `_integration_tool_groups`) and programs have a hardcoded budget
`max_elapsed_ms=60_000` (vibe/app_server/_runtime.py:2223-2228, `RustProgrammaticToolSettings`).
Live test: a 75 s host tool was cancelled at exactly 60 s (see docs/POC.md P3).

## 1. Is the app server shipped? How is it started? [VERIFIED-RUNTIME] + [VERIFIED-SOURCE]

**Entry point** [VERIFIED-SOURCE @e76235b2]:
- `pyproject.toml:174-177`: `[project.scripts]` defines `vibe`, `vibe-acp`, and
  **`vibe-app-server = "vibe.app_server.stdio:main"`** (line 177).
- PyInstaller spec `vibe-app-server.spec:1-5` builds a onedir bundle
  `dist/vibe-app-server-dir/vibe-app-server` (entry `vibe/app_server/entrypoint.py`, per
  `Analysis(["vibe/app_server/entrypoint.py", ...])`), i.e. Desktop-style distributions ship a
  dedicated `vibe-app-server` executable.

**Installed T3 CLI distribution** [VERIFIED-RUNTIME, dir listing]:
- `C:\Users\User\.t3\tools\mistral-vibe\3.1.4\windows-x86_64\` contains exactly ONE exe:
  `vibe-acp.exe` (PyInstaller onedir) + `_internal\`. **No `vibe-app-server.exe`, no `vibe.exe`.**
- `_internal\` holds the Python runtime, `mistralai_vibe_local_harness` (with `_native.pyd`),
  `vibe\core`, `vibe\plugins`, and `vibe\_bin\vibe-rs.exe` (the Rust CLI). The `vibe.app_server`
  Python package is compiled into the exe bundle (PYZ), not present as source files.
- [VERIFIED-RUNTIME] `vibe-acp.exe --help` → `usage: vibe-acp.exe [-h] [-v] [--setup]` —
  "Run Mistral Vibe in ACP mode". `vibe-acp.exe --version` → `vibe-acp.exe 3.1.4`.
  No app-server flags are advertised.
- [VERIFIED-RUNTIME] `_internal\vibe\_bin\vibe-rs.exe --help` → the Rust interactive CLI
  (`-p`, `--resume`, `--enabled-tools`, `--thinking`, ...). **No `app-server` subcommand**
  in its public list (Commands: update, mcp, config, help).

**Hidden path to the app server from vibe-acp.exe** [VERIFIED-SOURCE @e76235b2]:
- `vibe/acp/entrypoint.py:34` defines `SETUP_APP_SERVER_FLAG = "--setup-app-server"`;
  `vibe/acp/entrypoint.py:94-98`: `if sys.argv[1:2] == [SETUP_APP_SERVER_FLAG]:
  from vibe.app_server.stdio import main as app_server_main; app_server_main(sys.argv[2:])`.
  So **`vibe-acp.exe --setup-app-server` runs the full app-server stdio main**.
- Caveat, same file lines 33-34: "Hidden mode the bundled vibe-rs spawns for `--setup`:
  **only setup/* RPCs work**, the bundle lacks vibe-app-server's PTY helper, built-in skills
  and backend adapter." The vibe-acp bundle is a degraded app-server host. Whether full
  sessions (turns, tools, MCP) actually serve through it is [NEEDS-RUNTIME-CHECK]
  (recipe below; not run — the task allowed only `--help`/`--version`).
  Proposed probe: `VIBE_HOME=<fresh dir> vibe-acp.exe --setup-app-server` over stdio, send
  `initialize` → `initialized` → `session/start` and read the answer.
- Also reachable: `vibe/acp/entrypoint.py:79-84` re-execs the same exe as a background worker
  (`_background_worker_process.main`) — the app server spawns it as needed.

**Framing** [VERIFIED-SOURCE]:
- `vibe/app_server/stdio.py:187` `main()`; `serve_stdio` at :22 builds
  `StdioJsonRpcTransport.from_standard_streams()` (:37) — **newline-delimited JSON-RPC 2.0 on
  stdin/stdout; logs go to stderr and a log file** (docs/reference/app-server-protocol.md:22-24).
- Flags (stdio.py:145-186): `--multiplex` (isolated harness connections in one process),
  `--agent-socket PATH` (experimental, hidden), `--additional-builtin-plugin-root PATH` (repeatable).
- `stdio.py:187-196`: `bootstrap_vibe_home()` gate runs before anything else — honors VIBE_HOME,
  so per-client home isolation works (matches our POC d2d9284 finding).

## 2. Client tools over app-server [VERIFIED-SOURCE @e76235b2] — the decisive section

**Handshake** (`initialize`, once per connection):
- Wire models: `vibe/app_server/_connection_protocol.py` — `ClientInfo` (:20-18... :20-25:
  name, version, title, entrypoint, terminal_emulator), `ClientCapabilities` (:104-127:
  `callback_kinds`, `client_tools` (list of `"filesystem/read" | "filesystem/write" |
  "terminal" | "tools/call"`, type alias :22-24), `session_spawn`, `session_peers`,
  `agent_worktrees`, `agent_projects`, `child_session_events`, `platform_credentials`,
  **`agent_plugins: list[AgentPlugin{name, root}]`** (:123) and
  **`client_tool_definitions: list[ClientToolDefinitionParams]`** (:124-125)),
  `InitializeParams` (:137-142, optional `account`).
- `ClientToolDefinitionParams` (:53-59) fields: `name, namespace, description, input_schema,
  output_schema`. **There is NO `modelAccess`/`model_access` field on the wire.**
- Validation (vibe/app_server/server.py:1911-1949 `_initialize`):
  - declaring `agent_plugins` or `client_tool_definitions` **requires**
    `"tools/call" ∈ capabilities.client_tools` (server.py:1918-1923), else `invalid_params`;
  - requires the server to support client tools (`_configure_agent_plugins`, server.py:1924-1928);
  - namespaces must not clash with MCP server names (`ClientToolExecutor.check_mcp_server_names`,
    vibe/app_server/_client_provided_tools.py:168-180) and must not be `"vibe"`/`"ui"`
    (RESERVED_NAMESPACES, _client_provided_tools.py:53, check at :283-288);
  - `ProtocolModel` is `extra="forbid"` (vibe/app_server/_model.py:6-13) — unknown fields
    (e.g. a smuggled `modelAccess`) are **rejected**.

**Plugin requirement / enablement** [VERIFIED-SOURCE]:
- Every client tool namespace must name an Agent Plugin declared at initialize
  (vibe/app_server/_runtime.py:1236-1240 `configure_agent_plugins`: "Client tools require a
  declared Agent Plugin"; distinct names+roots required, :1231-1234; "Client tools cannot
  change while sessions are active", :1241-1242).
- A call is served only when the calling session has that plugin **pinned with BUILTIN scope**:
  `client_tool_groups_for` + `bound_client_plugin_names` (vibe/app_server/_runtime.py:992-1012,
  `plugin.scope == SkillScope.BUILTIN`); `BoundSessionClientToolRunner` (:1019-1072) refuses
  calls (`client_tool_unavailable`) once the plugin is released/re-pinned. Documented at
  docs/reference/app-server-protocol.md:253-259.
- Practical consequence for us: OpenCode would have to declare a plugin `{name, root}` per
  namespace AND have that plugin bound built-in scope in the session. The `root` is checked
  for uniqueness only; "it is not compared with the session's installed root ... and grants
  no permission" (app-server-protocol.md:256-259).

**Call semantics** [VERIFIED-SOURCE]:
- Server→client request **`tools/call`** `{callId, name, input, toolCallId, caller}`; client
  answers `{output?, annotations?, error?}` (app-server-protocol.md:250-252;
  `ClientToolCallParams` _connection_protocol.py:70-76; dispatch server.py:2850 via
  `_ConnectionClientToolRunner.call_tool` server.py:2832-2881).
- Cancellation: server sends **`tools/cancel`** `{callId}` when the host side is cancelled
  (server.py:2854-2867, on `asyncio.CancelledError`).
- Correlation/idempotency: `call_id` is unique per call (`client_tool:{action_id}`,
  _client_provided_tools.py:203); identical semantic retries are no-ops, conflicting second
  answers fail (app-server-protocol.md:215-218) — for callbacks; client tools resolve once.
- Timeout: **`CLIENT_TOOL_TIMEOUT_SECONDS = 600.0`** (_client_provided_tools.py:49-50,
  "How long a call waits for the client's answer before it is a tool error"), enforced by
  `asyncio.timeout(tools.timeout)` in `ClientToolExecutor._call` (:215-229) →
  `client_tool_timeout` tool error. **Not configurable over the app-server JSON-RPC wire**:
  the server builds `ClientTools(...)` without `timeout` (_runtime.py:1246-1258), so 600 s is
  fixed for connected clients. (Configurable only on the in-process embedding path,
  `ClientTools.timeout`, _client_provided_tools.py:147, and on the agent socket,
  `toolTimeoutSeconds`, vibe/app_server/_agent_socket.py:33-34,358.)
- Subagents call client tools too; `caller` carries `{sessionId, rootSessionId,
  parentSessionId?, name?, agentType?}` (_client_provided_tools.py:70-79, doc :9-10).

**Exposure — the crucial part** [VERIFIED-SOURCE]:
- `ClientToolModelAccess = Literal["programmatic", "direct", "both"]`
  (_client_provided_tools.py:55) with `model_access: ClientToolModelAccess = "programmatic"`
  default (:81) and `_EXPOSURE` mapping to Rust exposure values
  `"programmatic" | "direct" | "direct_and_programmatic"` (:57-63).
- **Over the app-server JSON-RPC handshake, a connected client CANNOT choose `direct`:**
  the wire type has no `modelAccess` field (_connection_protocol.py:53-59), and the server
  constructs `ClientToolDefinition(namespace, name, description, input_schema,
  output_schema)` without `model_access` (_runtime.py:1248-1256) → every JSON-RPC-declared
  client tool lands as **`exposure="programmatic"`**. The model therefore calls it from a
  `run_typescript` program, and **the hardcoded 60 s program budget applies**
  (_runtime.py:2223-2228 `max_elapsed_ms=60_000`). The 600 s client-tool timeout never helps:
  the program is killed at 60 s before the tool returns (this is exactly the PoC P3 failure,
  just reached via a different executor).
- `direct` (and the 600 s wait) IS available, but only outside the JSON-RPC handshake:
  1. **In-process embedding**: pass `ClientTools(definitions=[... model_access="direct" ...],
     runner, timeout=...)` to `HarnessProcess` (vibe/app_server/_runtime.py:1080-1090,
     :1143). This is how T3's PR could in principle embed, but it means hosting Vibe in our
     process, not spawning the binary.
  2. **Agent socket** (`vibe -p --agent-socket`, headless): the socket handshake accepts
     `"modelAccess": "direct" | "programmatic" | "both"` per ToolDefinition, defaulting to
     `programmatic` (vibe/app_server/_agent_socket.py:51-54), plus `toolTimeoutSeconds`
     (:33-34; applied at :358-361). Marked experimental/hidden: stdio.py:152-156
     ("Experimental and hidden ... the protocol may change without notice").
  3. Vibe's own host tools show the runtime supports direct exposure natively:
     `ask_user_question` is `exposure="direct"` (_runtime.py:2253-2264), scratchpad/cron/
     start_session/enter_worktree/peer tools are `exposure="direct"`
     (vibe/app_server/_provided_tools.py:240-260, 270-290, 310-330); todo is
     `direct_and_programmatic` (_provided_tools.py:230-238). MCP and connectors are forced
     `"programmatic"` (harness/.../vibe/_host.py:5762,5783).

**Bottom line for Q2**: client tools over app-server JSON-RPC = programmatic only ⇒ 60 s
program budget applies ⇒ **cannot carry host calls > 60 s**. Timeout is fixed 600 s (not
configurable over the wire) and irrelevant under the 60 s program kill. No retries from the
server beyond redelivery of still-open calls on reconnect (app-server-protocol.md:216-218).

## 3. Per-session control [VERIFIED-SOURCE @e76235b2]

`AgentConfig` (vibe/app_server/protocol.py:411-459) — sent on `session/start` (and the
mid-session mutation methods):
- `instructions: str` (:417) — project instructions; `system_prompt: str | None` (:449)
  "Replaces Vibe's product prompt (or the active agent's own) only: Core's guidance still
  comes first" (:444-448).
- `enabled_tools: list[str] | None`, `disabled_tools: list[str]` (:438-439) — glob patterns;
  applied when building tool groups: `vibe_tool_groups(..., enabled_tools, disabled_tools)`
  (_runtime.py:2271-2272 → _provided_tools.py:242-248 `_passes_tool_filters`), and
  `_profile_tools` (vibe/app_server/_runtime.py:3373-3381). **Disabled tools are omitted from
  the tool groups entirely, i.e. hidden from the model** (they are never registered), not
  merely denied at call time.
- `mcp_servers: list[SessionMCPServer]` (:451; http/stdio variants protocol.py:323-342) —
  per-session MCP servers. NOTE: MCP tools are programmatic-only (see §2), so MCP is not our
  transport either.
- `agent: str`, `approval_policy: str`, `auto_approve: bool` (:429-431); switchable mid-turn
  via `session/agent/update` / `session/approvalPolicy/update`
  (app-server-protocol.md:866-874 "the running turn's next tool call is gated by the new
  policy").
- Model/thinking: `completion: CompletionConfig` (:413-415); `session/start` takes model,
  reasoning effort and `sessionOnly` pinning — "the model and level also become the user's
  default unless `sessionOnly` is set" (app-server-protocol.md:59-62). Model switch via
  `config/model/write` (in the server method catalogue, protocol.py:140-300 region; used by
  T3 per its PR body).
- Also: `max_turns`, `max_price`, `max_session_tokens` (:440-443), `headless` (:448),
  `workdir/cwd` (:418-421, empty cwd rejected :461-467), `worktree` (:422), `trust_workspace`
  (:447), custom tools `tools: list[ToolDefinition]` (:419; `ToolDefinition.type =
  "client_tool"`, protocol.py:375-381).

## 4. Streaming, usage, cancellation, persistence [VERIFIED-SOURCE @e76235b2]

- Events: JSON-RPC notifications — `session/snapshot`, `session/updated` (JSON Patch),
  `history/entryAdded`, `history/entryUpdated` (typed patches incl. streaming text),
  `turn/started`, `turn/completed`, `turn/queueUpdated`, **`session/statsUpdated`**,
  `session/childSessionUpdated`, `artifacts/*` (parsed in vibe/app_server/events.py:674-696;
  emitted by vibe/app_server/_projector.py:289,342 and the backend adapter). Monotonic event
  ids + watermark gap recovery via `session/read` (app-server-protocol.md:171-201).
- Usage: `session/statsUpdated` (events.py:688); subagent usage rows `SubagentUsage`
  {input/output/cached_input/total tokens} + `costUsd`/`pricingModel`/`pricingFallback`
  (protocol.py:698-735). Account-level plan budget: `account/read` (protocol.py:117) —
  T3 maps it to monthly `usageLimits` (PR body "Limits"). Turn failure code `-31001`
  classifies as `usage_limit` (PR body; app-server-protocol.md:103-105 documents
  `usage_limit` = HTTP 402, no credit).
- Cancellation: `turn/interrupt` (protocol.py:286) "targets the expected active turn"
  (app-server-protocol.md:88-92); "Only `turn/interrupt` ends a turn" (:940-942);
  `session/subagents/interrupt` for children (experimental, protocol.py:305-311).
- Persistence/resume/fork: `session/start`, `session/resume`, `session/continue`
  (protocol.py:208,227,232); fork creates an independent session from a supported boundary,
  rewind forks or truncates (app-server-protocol.md:66-80, 178-181); `session/stop` does not
  end a running turn — the turn stays saved as running and the next `session/resume`
  continues it, re-sending `turn/started` and re-delivering open approval/question callbacks
  (app-server-protocol.md:930-952). Queue state is process-local; receipts survive reconnect
  to the same live process only (:114-118). `session/list interrupted:true` finds sessions a
  dead server left mid-turn, scoped to the connection's owner (entrypoint+account,
  app-server-protocol.md:468-494).

## 5. Attribution / identity [VERIFIED-SOURCE @e76235b2]

- `ClientInfo.entrypoint: AgentEntrypoint = "unknown"` with
  `AgentEntrypoint = Literal["cli", "acp", "desktop", "programmatic", "unknown"]`
  (vibe/utils/__init__.py:8; default in _connection_protocol.py:24).
- What the entrypoint does: (a) prompt surface block — only `cli` and `desktop` get tailored
  text; `acp`, `programmatic`, `unknown` get the neutral block
  (vibe/app_server/_surface_instructions.py:11-36); (b) credential selection specifics
  (vibe/app_server/_credential_selection.py:50,90,137); (c) auto-title gating
  (vibe/app_server/_runtime.py:546-556); (d) telemetry/launch context
  (vibe/app_server/_launch_context.py:20; _experiments_service.py:165); (e) session ownership
  stamps for `interrupted:true` listing (entrypoint+account, app-server-protocol.md:471-494).
- **Honest declaration for OpenCode**: there is no "third-party" value. `entrypoint:
  "programmatic"` (an embedding client — accurate for OpenCode driving it programmatically)
  or leave the default `"unknown"`; pair with `clientInfo.name = "opencode"`,
  `version = <our version>`. We must NOT send `"desktop"` or `"cli"` — those change
  prompt text, credential flows and telemetry attribution to impersonate first-party
  surfaces. T3's PR sends `clientInfo: {name: "t3-code", version: "0.0.0"}` and does not set
  entrypoint (→ default `unknown`) [VERIFIED-SOURCE, .upstream/pr-31881.diff lines ~4197-4200,
  5319]. The in-process bot precedent declares `ClientInfo(name="vibe_cli_process",
  version="", entrypoint="cli")` (_credential_selection.py:137) — first-party only.

## 6. Stability [VERIFIED-SOURCE @e76235b2]

- **Public contract**: docs/adr/0009-app-server-boundary.md — "All attached delivery clients
  use typed, serialized app-server JSON-RPC, including in-process calls" (Decision, line 3-5);
  callbacks and client-tool requests require advertised capabilities and validated
  correlation (:17-19). ADR 0018-modular-app-server-capabilities.md makes each RPC family
  module-owned (:5-9). The Rust CLI is a client of the stdio API in both interactive and
  programmatic mode; ACP translates protocol content (app-server-protocol.md:834-839) — so
  the protocol is the primary, supported integration surface, exercised by first-party
  clients and `tests/app_server`, `client-e2e` (app-server-protocol.md:1046-1049).
- **Explicitly experimental** [VERIFIED-SOURCE]: only `session/subagents/{wait,interrupt,read}`
  — `EXPERIMENTAL_SERVER_METHODS` (vibe/app_server/protocol.py:305-313, "shapes may still
  change in a minor release"); the `--agent-socket` flag + its protocol
  (stdio.py:152-156; _agent_socket.py:33-100); `experimentalEnableStorageUsage` UI flag
  (app-server-protocol.md:947-949). The rest of the reference is presented as the stable
  public contract; no global "experimental" disclaimer exists in docs/reference or the ADRs.
- Caveat: docs/reference/app-server-protocol.md:4-8 admits "the current dispatcher and
  adapters still contain coupling" and ADR 0009 lists behaviors to flag; there is no formal
  semver stability promise text for third-party clients. Treat minor releases as potentially
  breaking for unadvertised areas, pin the binary version.

## 7. T3 PR #31881 (unmerged, OPEN) [VERIFIED-RUNTIME: gh pr view/diff, cached .upstream/pr-31881.diff]

- **What**: adds Mistral Vibe as a built-in provider on T3's orchestration V2 adapter:
  new `@t3tools/vibe-app-server` (typed newline-delimited JSON-RPC 2.0 stdio client for the
  `vibe-app-server` binary; initialize, session start/resume/read/list/delete/stop, turn
  enqueue/steer/interrupt, history, events, account, config, trust, callbacks; 644-line
  client.ts + 380-line protocol.ts) and `@t3tools/provider-vibe` (VibeDriver + adapter,
  1760-line adapter.ts). 7025 additions across 48 files. Verified against Vibe 3.1.3 on
  Linux by a T3 maintainer per PR body.
- **Launch**: `command = settings?.binaryPath || "vibe-app-server"` (i.e. expects the
  `vibe-app-server` binary on PATH — the Desktop-style binary, which the T3 CLI distro of
  Vibe does NOT ship; see §1), `args: []`, `cwd` = the thread's checkout; optional env
  `VIBE_PROVIDERS`/`VIBE_MODELS` for local models (diff `buildVibeSpawnInput`,
  `buildVibeEnvironment`; VIBE_DEFAULT_BINARY at diff line 3944).
- **Handshake**: `initialize` with `clientInfo {name: "t3-code" | "t3-code-vibe-text" |
  "t3-code-provider-probe", version}`, `capabilities {callbackKinds: ["approval",
  "user_input"], clientTools: ["filesystem/read", "filesystem/write"]}` (diff lines ~2286-2296)
  → `initialized`. **No `tools/call`, no `clientToolDefinitions`, no `agentPlugins`** — T3
  does not use plugin-namespaced client tools at all; it implements only the
  client-hosted filesystem/terminal ops (`clientTool/readTextFile` etc.,
  _connection_protocol.py:26-32) and approval/question callbacks via `callback/call` →
  `callback/result` with approval decisions mapped to approve/deny/cancel_turn (diff
  callbacks section, lines ~3414-3440).
- **Stated reasons for leaving ACP** (PR body "Problem"): the generic ACP Registry driver
  (a) steering interrupts and restarts the active turn, (b) Mistral plan usage is
  unavailable, (c) T3 MCP tool calls can fail through the ACP stdio bridge. Native wins
  claimed: `agentConfig.cwd` sessions in the thread checkout, `account/read` billing budget
  as native usage limits, `config/read` model picker with thinking levels, per-session model
  writes, Vibe's own workspace trust, T3 MCP tools + instructions injected into Vibe.
- Note: T3's adapter does NOT solve our >60 s tool problem — it does not declare
  `tools/call` client tools, and everything T3 executes itself is injected as MCP (=
  programmatic-only, 60 s budget applies for model-initiated calls). Its 75 tests cover
  framing, resume recovery, callbacks, rewind, timestamps (PR body).

## Verdict

**Can app-server client tools carry host tool calls longer than 60 s, directly exposed, per
session, without impersonation?**

- **Over the app-server JSON-RPC transport (spawning `vibe-app-server`): NO.** A connected
  client cannot choose `direct` exposure — the wire schema has no `modelAccess` field and
  `extra="forbid"` rejects it (_connection_protocol.py:53-59; _model.py:6-13;
  _runtime.py:1248-1256 defaults `programmatic`). Programmatic calls run inside
  `run_typescript` programs capped at `max_elapsed_ms=60_000` (_runtime.py:2223-2228), so a
  multi-minute OpenCode delegation (e.g. subagent spawn) still dies at 60 s. The 600 s
  `CLIENT_TOOL_TIMEOUT_SECONDS` only bounds the host's wait for the client's answer; the
  program is already dead by then.
- **Direct + long calls are possible only via the in-process embedding path**
  (`ClientTools(model_access="direct", timeout=...)`, _runtime.py:1080-1143) or the
  **experimental hidden agent socket** (`modelAccess: "direct"`, `toolTimeoutSeconds`,
  _agent_socket.py:51-54,358 — but "the run's time limit still caps it", :34-35, and the
  protocol is explicitly unstable, stdio.py:152-156). Both mean hosting Vibe in our process
  or using the headless `vibe -p` socket path, not the clean out-of-process app server.
- Per-session control, streaming, usage, resume and honest attribution (`entrypoint:
  "programmatic"/"unknown"`, name "opencode") are all solid. The blocker is solely the
  exposure ceiling for JSON-RPC-declared client tools.

[NEEDS-RUNTIME-CHECK] remaining: (a) whether `vibe-acp.exe --setup-app-server` (the only
app-server route in the T3-installed distro) can serve full sessions despite the
"only setup/* RPCs work" comment (vibe/acp/entrypoint.py:33-34); (b) whether a
`direct`-exposed client tool in the agent-socket path really survives beyond 60 s in 3.1.4
on Windows; (c) whether an unmerged T3 PR or a newer Vibe release adds `modelAccess` to the
JSON-RPC `clientToolDefinitions` (re-check on each Vibe upgrade).
