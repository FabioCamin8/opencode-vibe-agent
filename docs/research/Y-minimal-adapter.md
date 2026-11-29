# Y — Minimal ACP adapter: T3 Code / pi-vibe-acp comparison and the removal inventory

Research sub-agent output, 2026-11-29. Read-only; answers the owner's 2026-11-29 scope
correction (STATUS.md §"Owner decisions, 2026-11-29", items 3–5): what T3 Code and
pi-vibe-acp actually do, what Vibe 3.1.4 does natively over ACP, and what the current
`src/` (SPEC v0.4's file-only worker, 3,912 LOC) can drop for the lightweight adapter.

Sources, read this session unless the text cites a companion doc:
`.upstream/t3code` @ `9762a3c2` (G was written @ `2e023e1`; line numbers re-verified),
`.upstream/mistral-vibe` @ `e76235b2`, `.upstream/opencode` @ `fc31a485`,
`.upstream/oh-my-opencode-slim`, `.upstream/_pkgs/package` (the published
`@juanbenjumea/pi-vibe-acp` 0.3.0 tarball), `node_modules/@opencode/plugin` 2.4.2.
Labels: VERIFIED-SOURCE (read in that tree), VERIFIED-RUNTIME (docs/POC.md),
VERIFIED-DOC (the repo's own docs), INFERENCE (stated by source shape).
Companions: [G](G-t3-acp-integration.md), [V](V-vibe-internal-boundary.md),
[X](X-worker-permission-mapping.md), [W](W-other-acp-integrations.md).

## 1. T3 Code's Vibe integration (Q1) [VERIFIED-SOURCE @ 9762a3c2]

Architecture, three layers: `packages/effect-acp/src/client.ts` (generic JSON-RPC over
stdio), `packages/provider-acp/src/server/AcpSessionRuntime.ts` (per-thread process +
one ACP session lifecycle), `packages/provider-acp/src/server/adapter.ts`
(`AcpAdapterV2`) + per-agent flavors (`AcpAdapterV2Flavor`, adapter.ts:524-822).

- **Process lifetime: one vibe-acp process per T3 thread**, spawned lazily at the
  thread's first turn (`openSession` adapter.ts:2556 → `startAcpRuntime(threadId,
  initialNativeThreadId)` adapter.ts:9176), kept alive across turns. Crash →
  `onTermination` → the turn finalized as `transport_error` (adapter.ts:3470-3493);
  `restartRuntimeAfterTeardownIfRequired` (adapter.ts:10369-10400) respawns a fresh
  process for the next turn.
- **Session lifetime: persistent ACP session across turns.** Restart: the thread's
  saved `nativeThreadRef.nativeId` (persisted in the thread record;
  Orchestrator.ts:2939; ProviderSessionManager.ts:419-422, resume key
  `${driver}:${nativeId}`) → `initialNativeThreadId`
  (ProviderTurnStartService.ts:1163-1170) → `session/load`
  (AcpSessionRuntime.ts:2464-2472) or `session/resume` (2483-2492) when the agent
  advertises `sessionCapabilities.resume`.
- **Per turn: only the new user message** (+ attachments + app-context entries;
  runtime instructions re-sent only when changed or after compaction) —
  `resolvePromptParts` (adapter.ts:10271-10360; comment at :10338: "The agent keeps
  its own history").
- **Modes**: from `configOptions` in the session/new|load|resume response +
  `current_mode_update` notifications (sessionConfig.ts:1-156; `parseSessionModeState`,
  runtimeModel.ts); applied per turn before prompting via
  `runtime.setConfigOption(option.id, value)` (adapter.ts:9437-9459, 9512, 9542) or
  `runtime.setSessionModel(model)` (adapter.ts:9333). Vibe's `thinking` category quirk
  (sessionConfig.ts:34-36: "a category ACP reserves but never defined"). A
  `set_config_option` rejection (-32602) is logged and does not fail the turn
  (adapter.ts:9437-9449). `collaboration_mode` is accepted as an alias of `mode`
  (adapter.ts:2845).
- **Permissions**: policy-driven allow/ask/deny from T3's per-thread
  `RuntimeMode` ladder (`approval-required` | `auto-accept-edits` | `auto` |
  `full-access`, providerPolicy.ts:24-29, default `full-access`) —
  `acpPermissionDisposition` (clientPolicy.ts:186-293): read/search/think kinds always
  allowed (clientPolicy.ts:197-209); `approval-required` asks for everything mutating;
  `auto-accept-edits` allows mutations only when every changed path stays inside
  cwd/writableRoots/extraRoots, symlink-aware canonicalization (clientPolicy.ts:222-262,
  265-283); `auto`/`full-access` allow. **allow** → auto-answer
  `selectAutoApprovedPermissionOption` (adapter.ts:1783-1795): prefers the agent's
  `allow_once`, falls back to `allow_always` ("Prefer allow-once; allow-always can
  persist beyond the session") — T3 deliberately avoids triggering agent-side
  persistence on auto-approvals. **ask** → `beginApprovalRequest` surfaces a card in
  T3's UI (adapter.ts:8470-8642); the answer resolves accept / acceptForSession /
  cancel (adapter.ts:8592-8632); `acceptForSession` → the agent's `allow_always` when
  offered (adapter.ts:8615-8622) + an in-memory grant
  (`clientPolicyGrants.recordApproval({toolKind, scope: "turn"|"session"})`,
  clientPolicy.ts:313-334). Grants are in-memory only; no persisted ACP rule store.
- **fs/terminal client capabilities: not advertised** for mistral-vibe — the registry
  flavor sets neither `clientFileSystem` nor `clientTerminals` (adapter.ts:3533-3541;
  only AntigravityAdapterV2.ts:290 sets fs; only Devin gets terminal), so **Vibe keeps
  its native tools**. T3's fs/terminal client implementations are flavor-gated
  (fs: adapter.ts:8438-8453; terminal: clientTerminals.ts, 16/64 terminals, 4-8 MB ring
  buffer, `guardClientTerminalCreate` adapter.ts:8301-8318).
- **clientInfo**: `{name: "t3-code", version: "0.0.0"}` (adapter.ts:3542).
- **VIBE_HOME/config: none.** No `VIBE_*`/`MISTRAL_*` handling anywhere in T3's acp
  packages (grep over packages/ + apps/: only `MISTRAL_VIBE_RATE_LIMITED` and a mock
  env in the test script) — vibe-acp inherits the thread's process environment
  (AcpSessionRuntime.ts:1545-1568; the spawn-env merge at :1891-1906) and uses the
  **user's own `~/.vibe`** (auth via the keyring; the `vibe-setup` terminal auth method
  is refused headless, AcpSessionRuntime.ts:2409-2452).
- **Cancel**: `AcpSessionRuntime.cancel` (AcpSessionRuntime.ts:2631-2670) sends
  `session/cancel` (optional `cancelMeta`) only after the prompt is queued
  (`awaitPromptQueued` — "an agent drops a cancel that reaches it before the prompt it
  targets"), waits bounded (`cancelTimeout` default 15 s, :92), then retires the
  runtime: `child.kill({forceKillAfter: "1 second"})` (2536-2541, 2655-2670) and
  Windows `taskkill /PID /T /F` (1049-1053). Flavor knobs
  `interruptPromptOnCancel` (default false), `cancelAfterPromptStarts`,
  `terminateRuntimeProcessGroupOnInterrupt` (adapter.ts:761-777).
- **Usage**: `usage_update` session updates (runtimeModel.ts:1822) + `PromptResponse.usage`;
  `contextUsage` per session (adapter.ts:3352). GLM's per-turn usage is the one a live
  probe verified (adapter.ts:291, `reportsPerTurnPromptUsage`).
- **Extra**: the `_session/retrying` extension notification (code -31001, payload
  `{sessionId, category, detail}`) → `usage_limit` failure class, retryable
  (registry adapter.ts:94-137; "Mistral Vibe (v2.25.5) reports SDK backoff through this
  ACP extension").

## 2. pi-vibe-acp 0.3.0 (Q2) [VERIFIED-DOC / VERIFIED-SOURCE]

Per [W §5](W-other-acp-integrations.md); the tarball verified
(`.upstream/_pkgs/package/extensions/lib/`):

- env passthrough, `windowsHide: true` (acp-client.ts:173-178); one child per ACP
  client per cwd, lazy spawn.
- Permissions `deny | ask | approve`, default `approve` (README:123-161); `ask` takes
  session-scoped grants only and declines unidentified calls; without
  `PI_VIBE_ACP_CLIENT_TOOLS=1` client fs/terminal/elicitation/MCP requests are refused
  `-32601` ("Elicitation and MCP were not advertised, so a well-behaved agent never
  asks. Refusing keeps a misbehaving one from borrowing this client's authority",
  acp-client.ts:528-532, 575).
- With the flag: park-and-resume of `fs.writeTextFile` + `terminal`
  (client-bridge.ts:4-22, provider-session.ts:340-372, provider.ts:285-300); reads
  excluded (Pi `read` truncates at 50 KB, README:143-145).
- Cancel: `session/cancel` with 5 s grace (vibe.ts:78); a cancelled turn marks Vibe's
  state uncertain and the next turn starts a fresh session (provider-session.ts:383-385).
- Warm-session delta prompts per cwd; consecutive turns send the incremental delta;
  branch/compaction/reset → fresh session; concurrent turns in one workspace serialized
  (provider-session.ts; CHANGELOG 0.2.0).
- Scratch-session model discovery + restore the persisted model/thinking
  (provider-models.ts:181-196).
- Usage: per-turn = subtract the previous cumulative `PromptResponse.usage`
  (provider-session.ts:494-498).
- System prompt: strips Pi's `tools`, `mcp_servers`, `rules`, `docs` sections and
  appends a `<pi_acp_runtime>` note (system-prompt.ts:14-45).
- No `session/load`; no tree kill on Windows; no plugin-owned VIBE_HOME.

## 3. Vibe 3.1.4's native permission model over ACP (Q3) [VERIFIED-SOURCE]

- **Modes** (`ApprovalPolicyName`, vibe/core/agents/models.py:21-25): `ask`,
  `accept-edits`, `smart-approve`, `auto-approve`. **No plan mode** — that name is
  OpenCode's own, not Vibe's. Default `accept-edits` (the builtins map
  `DEFAULT → ACCEPT_EDITS`, models.py:282; POC N1).
- **ask**: every mutating tool asks (write_file/edit/web_fetch/web_search/task/bash
  non-allowlisted); read_file inside the workdir does **not** ask (ALWAYS by default,
  N2); bash allowlisted commands do **not** ask (`_is_unconditionally_allowed`,
  vibe/core/tools/builtins/bash.py:1029-1036); `grep`/`todo`/`skill` ALWAYS;
  `ask_user_question` ALWAYS but disabled in non-interactive ACP sessions
  (agent.py:616-624); `process.output/write/list/stop` and scratchpad reads ungated by
  design (_unified_permissions.py:112-121; utils.py:296-298).
- **accept-edits**: `write_file`/`edit` → `always` (models.py:185-196); everything else
  unchanged (bash still per allowlist; web/MCP ask).
- **auto-approve**: `bypass_tool_permissions = true` (models.py:197-203) — nothing asks.
- **smart-approve**: no static permission overrides (models.py:204-212); every call that
  would ask is routed through the runtime `CLASSIFY` tool mode (_runtime.py:3260-3280:
  "every builtin that would ``ask`` becomes ``classify``: the classify gate runs the
  resolver first and only classifies its ``ask`` residue"), and the gate is a
  **utility-model LLM completion** (`select_utility_model` with
  `feature=UtilityFeature.SMART_APPROVE`, _runtime.py:2029-2031; the route comment at
  :619 "Used by background title generation and the smart-approve classifier") —
  **yes, it calls a model** (the configured classifier/utility model, possibly on
  another provider; it rides its own provider route, _runtime.py:610-640).
- **`session/request_permission` payload**: options built by vibe/acp/utils.py:41-60,120
  (`allow_once`, `allow_always`, `allow_always_permanent`, `reject_once`, plus the four
  path-scope options when offered) and `_meta.required_permissions` — each a
  `RequiredPermission{scope, invocation_pattern, session_pattern, label,
  path_scope_root?}` with scopes `command_pattern`, `outside_directory`,
  `file_pattern`, `url_pattern` (vibe/permissions.py:33-63). The client's choice maps to
  `approve | approve_for_session | approve_permanently | deny (+path_scope)`
  (agent.py:900-975); `reject_once` returns the feedback "User rejected the tool call;
  provide an alternative plan" (agent.py:956-961).
- **What the payload contains per tool family**: bash → the `tool_call` update's
  `rawInput` (the command as written) + `command_pattern` (invocation_pattern
  `"sleep 75"`, session_pattern `"sleep *"`, `literal` for sensitive, N2);
  read/write/edit → `file_pattern`/`outside_directory` with the path; web →
  `url_pattern`; MCP tools → asked per provided tool (POC P3); `skill` ALWAYS (never
  asks); `ask_user_question` ALWAYS (disabled non-interactively, agent.py:616-624).
- **Persistence of grants**: `allow_always` → `approve_for_session` → an in-memory
  session grant; `allow_always_permanent` → `approve_permanently` → `_persist`
  (_unified_permissions.py:829-856, 896-926) → `set_field_or_warn(f"/tools/{name}/permission",
  "always")` for pattern-less grants, or allowlist patterns appended to the tool's
  allowlist (`:905-926`) → **persists into the user's `~/.vibe/config.toml`**.
- T3 answers none of these: its auto-approvals prefer `allow_once` and never
  `allow_always` (adapter.ts:1783-1795); its user-approved `acceptForSession` maps to
  `allow_always` when offered (adapter.ts:8615-8622) and records an in-memory,
  turn/session-scoped grant (clientPolicy.ts:313-334).

## 4. Vibe persistence (Q4) [VERIFIED-SOURCE]

- **Storage**: sessions live in `config.session_logging.save_dir` (default
  `SESSION_LOG_DIR` = `$VIBE_HOME/logs/session`, vibe/core/paths/_vibe_home.py:18;
  `SessionLoggingConfig`, models.py:109-135 — `enabled` default True at :113,
  `save_dir` default at :124-128). Each session is a directory carrying `meta.json`
  (`METADATA_FILENAME`) + `messages.jsonl` (`MESSAGES_FILENAME`,
  session_index.py:21-23); a session index reconciles against the dirs with cheap
  `stat` checks (session_index.py:150-215, a threading.Lock over the in-memory map).
- **`session/load` across process restarts: yes.** agent.py:521-529 advertises
  `AgentCapabilities(load_session=True, session_capabilities={close, list, fork})`;
  agent.py:573-598 `load_session` → `ResumeSessionIntent(session_id)` → the in-process
  harness (local.py:98-121 `AppServerHost.connect(resume_session_id)`) →
  `AppServerSession.open(resume_session_id)` (host.py:117-141) → the saved session is
  read from disk (`_load_session`, host.py:774-784 → `SessionLoader.find_session_by_id`,
  session_loader.py:169-199) → `_load_complete_history` + `replay_session_updates`
  (agent.py:592-597). So a session id resumes across process restarts **within the same
  VIBE_HOME**.
- **Concurrent use of one VIBE_HOME by several vibe-acp processes:**
  - Config writes: fingerprint-based `ConfigPatch` with `ConcurrencyConflictError` →
    `layer.refresh()` + retry (`_migration.py:95-111`) — optimistic concurrency, no
    lost update; no file locks anywhere (grep: no filelock/portalocker outside the
    session leases).
  - **Startup migrations write back to config layers on load** — `_migrate_layer`
    (per `UserConfigLayer`/`SuppliedUserConfigLayer`) applies
    `ConfigPatch(ReplaceOperationPatch(path="", value=data), fingerprint,
    reason="config migration")` **only when `migrate_config` returned True**
    (_migration.py:88-111), i.e. when something changed. Which migrations run
    (`migrate_config`, _migration.py:136-149): the bash allowlist refill
    (`_migrate_bash_read_only`, :196-211 — refills **any existing** `[tools.bash]
    allowlist` including an explicitly empty one, once, unless `applied_migrations`
    already lists `bash_read_only_defaults_v1`; `_migrate_bash_allowlist` re-adds
    `find` and strips trailing `" *"`, :176-194), model renames, removed
    `devstral-small`, removed local, renamed tools/agents, seeded shell
    `default_timeout = 300` (only the user layer), unset `auto_compact_threshold`,
    removed tool paths, renamed worktree copy-on-write. **Idempotent**: every migration
    is content-keyed or stamped, so a second run changes nothing → `migrate_config`
    returns False → no write. On a stable config, startup writes nothing.
  - Sessions: per-session leases `storage_root/active/<session_id>.lock` (`SessionLease`,
    harness/runtimes/python/python/mistralai_vibe_local_harness/vibe/_storage.py:2447-2530)
    with OS file locks (`msvcrt.locking LK_LOCK` on Windows / `fcntl.flock LOCK_EX` on
    POSIX, :6539-6548); a diagnostic `{session_id}.lock.json` sits beside the lock
    (Windows byte-range locks make the lock file unreadable while held, :2497-2500); a
    directory lock serialises acquire/sweep (`_lease_directory_lock`, :6506); a second
    opener of the same session → `HarnessSessionBusyError` (:2489); dead-holder leases
    swept (`sweep_session_leases`, :2575-2600; polled 2 s, `_session_lease_poll.py:12`).
    Different sessions coexist; the same session in two processes → the second fails
    busy (single-owner, never corrupting).
  - The unified store: `storage_root/unified/<session_id>` (_storage.py:1703-1704).
  - Logs/history: append-only per session dir; no cross-process conflict.
  - One more default-off transcript log **outside VIBE_HOME**: the ACP message logger
    hardcodes `Path.home() / ".vibe" / "logs" / "acp"` (`ACP_LOG_FILE`,
    vibe/acp/acp_logger.py:18-20) — full ACP transcripts, owner-only directory mode,
    rotated at 1 MB × 3, gated by `VIBE_ACP_LOGGING_ENABLED` (default off, :34-35).
    It ignores VIBE_HOME; even a plugin-owned home does not redirect it.

## 5. Prompt caching (Q5) [VERIFIED-SOURCE / VERIFIED-RUNTIME]

- **No cache key in Vibe**: grep for `cache_control`/`prompt_caching`/`conversation_id`
  returns nothing in `vibe/` (the only "cache" hits are the whoami/model-catalog caches
  and the telemetry credential cache key). `cached_input_tokens` comes from the provider
  usage: `client_state.py:125-142` diffs the session's cumulative usage against a
  per-session baseline (`reset_usage_baseline`), models.py:455 (`cached_input_tokens: int = 0`),
  :466/:477 (`session_cached_tokens`/`last_turn_cached_tokens`), :494/:506; the ACP
  answer is `cached_read_tokens=usage.cached_input_tokens or None` (agent.py:1774);
  subagent runs the same (_subagent_runs.py:234).
- The Mistral API reports cached-input tokens in the usage response — **automatic
  provider-side prefix caching**. Vibe contributes nothing client-visible.
- The material factor: the request prefix (system + tool definitions + history) stays
  byte-identical within a session → cache hits across turns and across requests within a
  turn (P3: 55,296 cached-read of 115,454 input mid-turn). A transcript-rebuilt fresh
  session has a *different* prefix (tool results re-rendered as text) → cold on its
  first request (P2: `cachedTokens: 0`), then warms within the turn.
- `usage_update.size` = the model's `auto_compact_threshold` (400k for
  mistral-large-4-0), not the context window (catalog `max_context_length` 1,048,576) —
  do not map it to OpenCode's context.

## 6. Cancellation on Windows (Q6) [VERIFIED-RUNTIME / VERIFIED-SOURCE]

- **N3** (POC, no containment): `session/cancel` failed the tool call ("client
  interrupt", 0.4 s) and the prompt returned `stopReason: "cancelled"`; vibe-acp exited
  cleanly on stdin EOF; the `sleep.exe` orphan (parent bash already gone) survived the
  cancel **and** the vibe-acp exit; a later tree-kill can't find it (parent link broken).
- **T3's handling**: `AcpSessionRuntime.cancel` (AcpSessionRuntime.ts:2631-2670) waits
  until the prompt is queued (`awaitPromptQueued`), bounded `cancelTimeout` (default 15 s,
  :92), then retires: `child.kill({forceKillAfter: "1 second"})` (2536-2541, 2655-2670)
  and Windows `taskkill /PID /T /F` (1049-1053). This kills the process but **not** the
  orphan (whose parent link is broken). T3 does **not** keep the session: a killed
  runtime respawns fresh for the next turn and resets session state; resume only via the
  thread's saved native id (session/load).
- **The minimal reliable approaches that keep the session:**
  1. `session/cancel` → bounded wait → **accept the bounded orphan and document it**
     ("a cancelled turn's command may keep running until it finishes; it is contained by
     the Job Object and dies with the plugin — no orphans at plugin exit, possible
     between turns").
  2. On cancel, **terminate the Job Object** (the whole tree — vibe-acp dies too) →
     **respawn + `session/load`** to recover the session for the next turn (the persisted
     history replays; the API-side prompt cache still hits on the identical replayed
     prefix). T3 does the kill without the recovery; our plugin can do the kill **and**
     the recovery because sessions persist on disk.
  - **Killing only vibe-acp's descendants while keeping it alive is impossible**:
    `TerminateJobObject` kills every member including vibe-acp; a pid-based kill of the
    orphan is unsafe (pid reuse — runtime/job.ts:14); a nested job around a grandchild
    can only be created by the process that spawns it (vibe-acp's Rust runtime), and our
    job sets neither breakaway flag (job.ts:11-12) so a member cannot leave the job.

## 7. OpenCode side: the minimum for a provider plugin (Q7)

- **Stable mapping OpenCode session id → one persistent Vibe session**: OpenCode core
  itself sets `x-opencode-session-id` on every `model.request`
  (.upstream/opencode/packages/core/src/session/model-request.ts:323); the plugin reads
  it (src/model/language-model.ts:112) and keeps the mapping in plugin storage
  (`ctx.storage`), keyed by the OpenCode session id. One Vibe session per OpenCode
  session, persistent across turns. The plugin computes nothing and sends no header.
- **Per turn: only the latest user message** (the agent keeps its own history — T3's
  `resolvePromptParts`, adapter.ts:10271-10360, comment at :10338). Divergence check:
  the plugin rebuilds the transcript from the OpenCode history (the `transcript()`
  render it keeps for the fallback, src/model/prompt.ts:85-103) and compares its block
  count + prefix hash with what it last forwarded (the marker's shape, turn.ts:140-167).
  Equal → send only the latest user message; differ → **the documented fallback: end the
  Vibe session and start a new Vibe session seeded with the transcript**
  (src/model/prompt.ts — KEEP as the fallback; the same mechanism the current turn
  already runs, tested). 
- **title/compaction requests**: OpenCode's `model.request` kinds are `"primary"`,
  `"compaction"`, `"title"`, `"generate"` (src/config.ts:25). A title/compaction turn can
  be served by a **tool-less separate ACP session in the same vibe-acp process** (a
  second ACP session in the same child — Vibe allows several ACP sessions per child; the
  per-cwd warm-session pool precedent from pi-vibe-acp, provider-session.ts:152; leases
  are per session id, so different sessions coexist and never conflict). OR the README
  recommends a different small_model for title/compaction (owner decision). Compaction:
  Vibe has its own compaction; OpenCode's compaction request (kind `"compaction"`)
  carries the transcript and expects a summary — the same mechanism works.
- **Streaming + usage**: KEEP src/model/convert.ts as is (LanguageModelV3 stream parts
  from ACP session updates: `agent_message_chunk` → text, `agent_thought_chunk` →
  reasoning, `tool_call`/`tool_call_update` → provider-executed tool-call parts announced
  once on first sight + settled once at completion, `usage_update` → usage). Usage:
  `PromptResponse.usage` is **cumulative for the session** (P2: used 28,237 for a
  3-token reply) → per-turn = subtract the previous cumulative (pi-vibe-acp's
  subtraction, provider-session.ts:494-498). `usage_update.size` = the
  `auto_compact_threshold` (400k), not the context window — do not map it to OpenCode's
  context.
- **Permission relay**: forward Vibe's `session/request_permission` →
  `ctx.permission.assert` as a **single generic action** (e.g. action `"vibe"`, resources
  = [command/path/url], `save` = the patterns to save, `metadata` = the provider/tool
  names, `source` = the tool-call correlation we cannot truthfully fill — STATUS fix
  round 3 finding 5: assertions stay session-grouped, not per-message).
  `AssertInput` = `{sessionID, agent?, action, resources, save?, metadata?, source?}`
  (node_modules/@opencode/plugin/dist/permission.d.ts:2-23; the assert signature,
  dist/effect/permission.d.ts:29). **OMO subagent sessions surface prompts in the UI**:
  `ctx.ask({permission: "acp_run", patterns, always: [], metadata})`
  (acp-run.ts:476-486, 522-525 — the OpenCode tool ask, surfaced for the subagent's
  session); for a provider plugin, `assert` "evaluates the session's permission rules
  and, when approval is required, prompts the user and waits for the reply"
  (plugin/promise/permission.ts:23-32) — [X §1b](X-worker-permission-mapping.md).
  Both surface in the OpenCode UI.
- **Blocked wait**: `assert` blocks the turn's fiber until the user answers (or OpenCode
  denies with `BlockedError`) — the turn parks, exactly as the current src already does.

## 8. Inventory of the current src/ and test/ (Q8)

Current tree (fix round 3): production 3,912 LOC / 15 files; tests 3,819 LOC / 17 files.
Verdicts for the minimal adapter:

| Module (LOC) | Verdict | Reason |
|---|---|---|
| `src/plugin.ts` (404) | **KEEP + SIMPLIFY** | The plugin entry stays (provider + models, the `aisdk` hook, `model.request`, the retry veto, `session.deleted`, discovery finalizer). Drop: the per-request handoff headers (`modelRequest` writes KIND/AGENT/REQUEST, plugin.ts:200-210 — the mapping rides the core-set `x-opencode-session-id` header + the plugin's own session map), `bindSession`'s workspace/workspace-id/canonical-location machinery (plugin.ts:254-350, ~90 LOC; the session location stays only as the child's cwd existence check). → ~330 LOC. |
| `src/config.ts` (115) | **KEEP − SIMPLIFY** | Ids, names, `CLIENT_INFO`, kind parsing, `SESSION_HEADER` (the read stays), `STORAGE_CATALOG`. Remove: the KIND/AGENT/REQUEST headers, `APPROVAL_MODE`, `STORAGE_ADMISSION`, `ENABLED_TOOLS`/`DENIED_ROUTES`/`UTILITY_TOOL`/`HOME_DIR`/`DISCOVERY_HOME_DIR`. → ~55 LOC. |
| `src/catalog.ts` (168) | **KEEP + SIMPLIFY** | Discovery via a throwaway session + the TTL cache stays (models are never hardcoded). Drop: the generated-home/credential-origin machinery (the ~15 LOC `credentialMode` check moves into config.ts). → ~120 LOC. |
| `src/acp/client.ts` (254) | **KEEP** | The ACP client: bounded stderr, error sanitisation, the four ACP methods + `identity/read`/`account/read`, honest identity. |
| `src/acp/turn.ts` (1,018) | **REWRITE → `src/acp/sessions.ts`** | One persistent session per OpenCode session (the registry Map) + the turn runner (one prompt per turn, stream mapping, cancel, fence, teardown) + the Job Object. Remove: the transcript render, the admission marker, the utility-turn rejection (title/compaction run in their own ACP session in the same child), the per-session generated homes, the file-wire validation. → ~430 LOC. |
| `src/acp/permission.ts` (366) | **REWRITE** | The generic relay (~110 LOC): `map(request)` → asserts, `decide` via `ctx.permission.assert`, `answer` (allow → `allow_once` only; deny → `reject_once`; ambiguous → `cancelled`). Remove: the file-resource mapping (`decode`/`canonicalTarget`/`leaf`/`checks`/`boundary`/`insideOf`/`samePath`/`canonical`), the pinned wire validation, the `lstat` link classification. |
| `src/model/convert.ts` (173) | **KEEP** | The stream mapping + usage. |
| `src/model/language-model.ts` (197) | **KEEP + SIMPLIFY** | The session id comes from the mapping (no binding ingress). → ~150 LOC. |
| `src/model/prompt.ts` (110) | **KEEP (fallback only)** | The transcript render — unused on the happy path, kept as the documented divergence fallback. |
| `src/redact.ts` (55) | **KEEP** | Child stderr/error sanitisation at the user boundary. |
| `src/runtime/job.ts` (162) | **KEEP** | The Windows Job Object (containment + kill-on-close). |
| `src/runtime/process.ts` (342) | **KEEP + SIMPLIFY** | Spawn + the Job Object + the POSIX group + the kill escalation stay; drop the pid-identity/enumeration/snapshot extras (`alive`/`groupAlive`/`within`). → ~230 LOC. |
| `src/runtime/home.ts` (396) | **REMOVE** | The user's real `~/.vibe`: no generated homes, no tool policy tables (`VIBE_TOOLS`), no env scrub, no trust-file deletion. The `credentialMode` check (~15 LOC) moves into config.ts as the launch validation. |
| `src/runtime/locate.ts` (129) | **KEEP** | Find the official runtime (option → `VIBE_ACP_PATH` → PATH → `~/.t3/tools/mistral-vibe/<newest>` → uv tool dir); never downloads. |
| `src/runtime/cleanup.ts` (23) | **KEEP** | `withCleanup`. After the Phase B review round the helper lives beside its one caller in `src/catalog.ts` and this module is gone. |

Tests: `test/admission`, `test/lib`, `test/fake/hang|idle|tree`, `test/redact`,
`test/locate`, `test/home`, `test/permission` (the wire-shape block), `test/process`,
`test/policy`, `test/plugin` (the ingress blocks) — REMOVE or rewrite; the fake agent,
`test/teardown`, `test/turn`, `test/managed`, `test/catalog` — adapt (persistent
sessions, native tool calls, permission relay, no marker, no transcript). ~1,700-2,000
LOC.

**Estimated minimal adapter: ~2,400-2,500 production LOC / 14 files** (from 3,912 / 15),
plus rewritten tests. This is a measurement after cleanup, not a goal pursued at the
cost of guards.

## 9. Minimal adapter proposal

Components (in dependency order):

1. **`acp/sessions.ts`** — the registry: `Map<opencodeSessionId, {acpSessionId, client, cwd}>`, one persistent Vibe session per OpenCode session, the child spawned lazily and kept alive across turns, the Job Object assigned before the first ACP byte, the divergence check (the transcript hash), the fallback (end the session + seed a new one with the transcript), and the terminal paths (crash → respawn + `session/load`).
2. **`acp/turn.ts`** — the turn runner: one prompt per turn (the latest user message; the title/compaction kinds in their own tool-less ACP session in the same child), `controls` (model, thinking, mode), the stream mapping, cancel, fence, teardown.
3. **`acp/permission.ts`** — the generic relay: `map` → asserts → `decide` via `ctx.permission.assert` → `answer` (`allow_once` only; `reject_once`; `cancelled`).
4. **`acp/client.ts`** — as today.
5. **`model/*`** — convert + language-model + prompt (the fallback) + redact, as today minus the binding ingress.
6. **`runtime/*`** — job, process (simplified), locate, cleanup; `credentialMode` in config.
7. **`plugin.ts` + `config.ts` + `catalog.ts`** — the entry, ids, discovery, minus the handoff headers and the worker policy.

Flow: `model.request` (kind) → the mapping lookup → `doStream` → the session's turn →
`session/prompt` (the latest user message only) → ACP → stream back (text, reasoning,
tool-call once + result, usage) → finish → teardown (the child stays for the next turn).

## 10. Security tradeoffs (owner decisions)

1. **Permission relay, single generic action.** Every Vibe ask →
   `ctx.permission.assert({action: "vibe", resources, save: undefined})`. OpenCode's
   rules evaluate the generic action; the user approves in the OpenCode UI. **Tradeoff**:
   OpenCode's per-tool rules (`read`/`shell`/`webfetch` allow-deny *patterns*) do not
   reach Vibe's native tools — one ask per Vibe ask, `allow_once` is per call (an
   OpenCode "allow" never auto-answers the next call for the same tool), and a "vibe"
   allow is Vibe-wide. Full OpenCode parity would require the second permission engine
   the SPEC explicitly rejects (X §3).
2. **The plugin never answers `allow_always`/`allow_always_permanent`.** A permanent
   answer would persist a Vibe grant into the user's `~/.vibe/config.toml` via
   `_persist` (`set_field_or_warn`, _unified_permissions.py:896-926) — mirroring T3
   (adapter.ts:1783-1795 "allow-always can persist beyond the session"). In-memory
   session grants at most.
3. **Vibe's native auto-approvals stay silent** (never reach the client): inside-workdir
   `read_file` (ALWAYS by default) and bash-allowlisted commands (even in `ask` mode)
   never prompt; `process.output/write/list/stop` and scratchpad reads are ungated by
   design. **Tradeoff**: OpenCode cannot see or gate those calls. Mitigations: (i)
   document plainly; (ii) an opt-in `VIBE_TOOLS` env pin ([tools.read_file]
   permission="ask", an empty bash allowlist) — but that overrides user-managed settings
   (owner decision 3 prohibits *automatic* overwriting; an opt-in pin is a documented
   flag, not automatic); (iii) the README states that OpenCode rules do not reach Vibe's
   native tools.
4. **Persistent sessions with the user's real `~/.vibe`.** The child inherits the user's
   config (their model/thinking defaults), and `set_config_option("model")` persists
   `active_model` into `$VIBE_HOME/config.toml` — which **is** the user's config.toml
   when VIBE_HOME is the user's home; races are fingerprint-patched (no corruption), but
   the persisted `active_model`/`thinking` can flip between concurrent sessions sharing
   the home. **Tradeoffs**: (a) accept it — T3 does (the model is always re-set per turn
   before prompting, so a flip is corrected on the next turn; document it); (b) a
   plugin-owned VIBE_HOME per OpenCode session (the home.ts machinery minus the tool
   policy tables) — isolation without the config manager, but the user's skills/MCP/auth
   live in the real home.
5. **The Job Object stays** (containment; kill-on-close for crash safety). Cancellation:
   `session/cancel` → bounded wait → accept the bounded orphan (documented) OR terminate
   the job + respawn + `session/load` to recover the session. Killing only vibe-acp's
   descendants while keeping it alive is impossible (§6).
6. **Utility requests**: title/compaction in a tool-less separate ACP session in the
   same child, or the README recommends a different small_model. No transcript sync
   beyond the divergence fallback (owner decision 5).
7. **What is removed from the current src/**: the transcript prompt (as the happy path),
   the admission marker + durable storage gate, the file-resource mapping + wire
   validation + the lstat classification, the generated homes + the `VIBE_TOOLS` env
   policy, the utility-turn rejection paths, the per-request handoff headers, the
   per-session home generation, the trust-store hashing. Each removal is a SPEC §9
   condition that no longer binds because the transcript seed no longer exists. The
   divergence check (the transcript hash comparison) stays — it is the marker's
   mechanism, minus the durable storage.
