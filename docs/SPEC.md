# Specification: `vibe-agent` — native Mistral Vibe provider for OpenCode V2

Status: **v0.3 (2026-11-28), architecture A (MCP-only) approved by the owner.** v0.3 applies Oracle review 3 (`docs/reviews/2026-11-28-oracle-spec-v0.2.md`): delivery-based identity with generation fencing, frozen-cohort step boundary, generation quarantine and reconciliation, OpenCode stop dominance, Vibe-internal operations exception.
Evidence: `docs/research/A–K`, `docs/POC.md` (P1–P3, N1–N3), reviews in `docs/reviews/`.
Markers: **[V]** verified in source or runtime, **[R]** needs runtime confirmation (a release gate in §17), **[D]** design decision.

## 1. Goal and non-goals

A standalone OpenCode V2 plugin that registers provider `vibe-agent`. Its models are served by the **official
`vibe-acp` runtime** over ACP and authenticated by the official Vibe login. Any OpenCode or OMO Slim agent can use
`"model": "vibe-agent/<model>", "variant": "<thinking>"` like any other provider. Functional reference: OpenCode's
built-in `claude-agent` provider (`packages/core/src/plugin/provider/claude-agent`, MIT); research K.

**OpenCode is the authoritative owner of execution, permissions and the session lifecycle.** Vibe is used for inference
and its own tool-calling loop only; every tool it can successfully call is an OpenCode tool executed by OpenCode.

Non-goals: new harness, generic ACP framework, HTTP/OpenAI proxy, forwarding LLM, own DB/daemon, patching Vibe,
calling api.mistral.ai directly, V1 support, Vibe-native tool execution (hybrid), T3-style full agent, any change to
OMO Slim, a separate delegation mechanism.

## 2. Confirmed OpenCode interfaces (v2.4.2 @ fc31a485) [V] — research A, K

- SDK `@opencode/plugin@2.4.2`, `@ai-sdk/provider@3.0.8` `LanguageModelV3`, streaming only.
- Public `Context`: `provider.transform(e => e.add({info, models}))` / `provider.reload()`; `aisdk.hook("sdk", …, {providerID})`
  supplying `languageModel(modelID)`; `session.hook("model.request" | "context" | "retry", …, {providerID})`;
  `event.subscribe` (`session.execution.succeeded|failed|interrupted`, `session.deleted`); `storage` (per-plugin KV).
- `info.package = "aisdk:<our package>"`; `variants` = the thinking levels Vibe advertises (unknown variants are rejected by core).
- A `tool-call` part that is not `providerExecuted` is executed by OpenCode: it runs the tool's own `permission.assert`
  (rules, `ask` prompts, `external_directory`), executes, records the result; the next `doStream` prompt carries the
  `tool-result` (flags `toolError` / `toolAborted` set through the `context` hook as claude-agent does).
- The `retry` hook answers `{ retry: false }` (as claude-agent): OpenCode never replays a step, so a tool result is never delivered twice by a retry.
- `subagent` is always background (returns `{sessionID, status:"running"}`, completion via synthetic message + wake). `shell(background:true)` returns at once and wakes the session on completion; foreground `shell` self-backgrounds after 120 s.

## 3. Architecture and ownership

```
OpenCode core ──doStream──▶ VibeLanguageModel ──▶ SessionManager (one per OpenCode session)
   ▲ permissions + execution        │                 │ ACP client (official SDK) over stdio
   │ history (canonical)            │                 ▼
   │                                │           vibe-acp(.exe)  VIBE_HOME = plugin-owned, per session
   └── tool-result in next doStream ◀── Bridge (MCP streamable-http, 127.0.0.1, per-session route + bearer) ◀── tools/call
```

| Module | Responsibility |
|---|---|
| `src/plugin.ts` | define plugin; provider, aisdk/session hooks, event subscriptions; dispose kills all children |
| `src/runtime/locate.ts` | find `vibe-acp`: option `binary` → env `VIBE_ACP_PATH` → PATH → `~/.t3/tools/mistral-vibe/<newest>/<platform>/vibe-acp(.exe)` → uv tool dir. Never downloads. |
| `src/runtime/home.ts` | create plugin-owned homes, generated `config.toml` + `prompts/opencode.md`; never touches `~/.vibe` |
| `src/runtime/process.ts` | spawn (no shell, `windowsHide`, args array, env scrubbed of every `VIBE_*`), stdin-EOF shutdown, `taskkill /T /F`, module-level registry |
| `src/acp/client.ts` | official ACP TS SDK client; honest `clientInfo {name:"opencode-vibe-agent", version}`; no fs, no terminal |
| `src/bridge/server.ts` | MCP SDK streamable-http server; tools = the OpenCode tools of the session at process start |
| `src/bridge/invocations.ts` | invocation table: generations, fencing, delivery ids, cohorts, quarantine, state machine (§7) |
| `src/model/language-model.ts` | `doStream`: kind routing, sync decision, prompt/continue, event → stream parts, usage |
| `src/sync/*` | fingerprint/record/decide adapted from claude-agent (MIT, attribution in `NOTICE`) |
| `src/catalog.ts` | dynamic model + thinking discovery, cached in `ctx.storage` |

## 4. Runtime, transport, authentication [V]

stdio JSON-RPC, ACP protocolVersion 1. Auth only through the official runtime (OS keyring `ai.mistral.vibe`, read by
Vibe itself; works under a non-default `VIBE_HOME`, P2). `session/new` failing with `-32000 Missing API key` → auth error
telling the user to run the official Vibe login. We never read, copy or store credentials. Honest `clientInfo`; no
spoofing of `agent_entrypoint`/client name.

## 5. Isolation and native-tool denial [D, V unless marked]

One `vibe-acp` process per OpenCode session, `VIBE_HOME = %LOCALAPPDATA%\opencode-vibe-agent\homes\<sha256(sessionID)[:16]>`
(XDG equivalent elsewhere). Child env: inherited env minus **every** `VIBE_*` variable, plus `VIBE_HOME` (the `VIBE_*`
environment layer sits above project config and could re-widen tools — research J Q2). `~/.vibe` is never read or written
by us; its hash is checked in tests and gates.

**On every launch (first or reuse)** the plugin rewrites `config.toml` and `prompts/opencode.md`, deletes
`trusted_folders.toml`, and refuses to start if the home contains `tools/`, `skills/`, `agents/`, `plugins/`, `hooks.toml`
or an `AGENTS.md` it did not write (fail closed; the user can delete the home). Generated `config.toml` (valid TOML;
research J Q1–Q3, Q8; Oracle review 3):
```toml
enabled_tools = ["opencode_*", "search_tool_functions", "run_typescript"]   # bridge display names + the two Core tools through which the model reaches them (kept in case they are catalogue-filtered)
enable_subagents = false
enable_background_processes = false
include_project_context = false
enable_connectors = false
enable_auto_approve = false             # no yolo/bypass policy; per-tool permissions still apply
bypass_tool_permissions = false
system_prompt_id = "opencode"           # VIBE_HOME/prompts/opencode.md; a missing file fails config load (no silent fallback)

[tools.bash]
permission = "never"
[tools.read_file]
permission = "never"
[tools.write_file]
permission = "never"
[tools.edit]
permission = "never"
[tools.skill]
permission = "never"

# one table per bridged tool, keyed by Vibe's display name for remote name <id> on server "opencode":
[tools.opencode_t1]
permission = "always"
```
The exact keys are checked against `vibe_schema.py` by the implementation and by gate G5; an unknown key that Vibe rejects or
ignores is a gate failure, not a silent drop. **Native denial is a call-time refusal** (`enabled_tools` excludes every native
source and each listed builtin has `permission = "never"`; Oracle review 4 #11, Paladin boundary checks). Gate G5 on 3.1.4
showed that exclusion does not hide the Rust builtins: `bash`, `read_file`, `write_file`, `edit` and `skill` stay offered to the
model, and to programs as `file_system.*`. Every call, direct or programmatic, was refused with
`approvalSource: "never"` before any allowlist resolver or permission request ([G5 evidence](gates/G5.md)).
A `[tools.bash] allowlist` is not written: Vibe's migration refills an explicit empty list and the default allowlist applies
when the key is absent, so it is never relied on. `auto_compact_threshold` is best-effort (model thresholds and clamps win);
we do not claim OpenCode always compacts first.
- Native builtins stay model-visible (#1552) and are refused at call time (observed on 3.1.4: "Tool execution denied by
  approval policy", `tool_denied`, `retryable: false`, no `session/request_permission`). Vibe app tools and other catalogue
  tools are filtered out entirely.
- Project overrides: the session cwd is never trusted, so `<cwd>/.vibe/config.toml`, project prompts/skills/agents/tools and
  AGENTS.md are not loaded; `include_project_context = false` is additional. Organisation/admin-enforced Vibe settings sit above
  local config and are **not** overridden by us; G5 checks the effective behaviour and a conflicting effective policy is a refusal.
- ACP client: no `fs`, no `terminal`, no elicitation. **Every** `session/request_permission` is answered `reject_once` (or
  cancelled if no reject option exists) and logged: bridge tools are pre-approved by `permission = "always"`, so any request is
  unexpected and fails closed (Paladin M1). OpenCode keeps the real authorization decision.
- Home integrity (Paladin H1/H2): data root must be absolute; the owned path and every launch-sensitive entry are `lstat`-checked
  and refused if a symlink/junction/reparse point; refuse a home containing `.env` (any type), `tools/`, `skills/`, `agents/`,
  `plugins/`, `hooks.toml`, a foreign `AGENTS.md` or foreign prompt files; deletion uses the same containment checks.
- Binary and env (Paladin H3): an explicit absolute `binary` option is an operator choice; automatic lookup accepts only
  canonical absolute paths (relative PATH entries skipped). Child env additionally drops interpreter/loader overrides
  (`PYTHON*`, `UV_*` that redirect the runtime, `NODE_OPTIONS`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_*`); the rest is kept
  because Vibe's keyring integration needs the normal user environment.
- Organisation/admin-enforced policy above local config cannot be verified over ACP in 3.1.4 (Paladin H4): documented as an
  unsupported deployment; G5 checks effective behaviour on this machine.
- **Vibe-internal orchestration operations that still run inside Vibe** (no workspace, shell or network access):
  `search_tool_functions` (tool discovery), `run_typescript` (the program runner through which every bridged call goes) and
  `self.sleep` (Core builtin, capped at 30 s by the hardcoded `max_sleep_ms`, not configurable; harness/core/src/core/tools/resolved/self_tools.rs:26-45).
  These are listed as an explicit exception for **owner approval**; no supported switch denies them in 3.1.4.
- Release gate G5 (live): denial of all native tools, hostile workspace `.vibe/config.toml` + AGENTS.md ignored, hostile `VIBE_*` env ignored, reused home re-sanitised.

## 6. Model and reasoning discovery

As v0.1: discovery process in a separate `discovery` home, `session/new` in an empty temp dir, one `set_config_option(model)`
to load the remote catalog, then per model its `thinking` options. Cached in `ctx.storage`, background refresh, `provider.reload()`
on change. Never hardcoded. `variants` = advertised thinking levels exactly. Model/thinking applied per session with
`set_config_option` only on change, at a turn boundary (writes land only in the session's own home, P1).

## 7. Tool bridging, invocation identity and recovery [D] (v0.3, after Oracle review 3)

### 7.1 Tool surface and names
At process start the bridge publishes the session's OpenCode function tools (the `tools` of the current `doStream`).
Three names per tool, never mixed up: OpenCode name (exact, restored in every `tool-call` part); MCP remote name = a
collision-free identifier the bridge allocates (`t1`, `t2`, … or a sanitized form of the OpenCode name, unique per
generation); Vibe display name = `opencode_<remote>` (used for `[tools.<display>]` and `enabled_tools`); Vibe route =
`mcp_opencode.<normalized remote>` (seen in ACP `_meta.tool_name`). The remote name is published raw (never prefixed with
`opencode_`, or Vibe would double the prefix). Vibe ignores `tools/list_changed` (#1240) and the permission table is keyed by
name, so a changed tool set restarts the process at a clean boundary (§8). A call to an unknown remote name → MCP `isError`
"This tool is no longer available.", never executed.

### 7.2 Generations and fencing
A **generation** = one Vibe process + one ACP session + its bridge route `/<generation-id>/mcp` + a random bearer token
passed in `session/new.mcpServers[].headers`. A request with an unknown route or wrong token gets HTTP 401/404 and is never
executed. Retiring a generation (process stop, `fresh` rebuild, quarantine §7.6) removes its route and token **before** any
new generation is admitted, so a request from a dead or quarantined generation can never reach OpenCode.

### 7.3 Identity
- Vibe's HTTP `tools/call` carries no invocation id, and ACP announcements cannot be bound to HTTP requests unambiguously
  (Oracle review 3, Blocker 1). Announcements are therefore **not** used for identity.
- Source-verified delivery semantics (Vibe 3.1.4): each bridged call is one `call_http` on a fresh MCP session; it is re-sent
  only after `MCPAuthorizationRejected` and only with a replacement authorization of a different connection revision
  (`_mcp_runtime.py` ~672-687, ~1313-1335). Static bearer headers have no replacement revision, and the bridge never rejects a
  valid token, so **within a live generation every HTTP `tools/call` is a distinct invocation issued by Vibe**, not a
  transport replay. Cross-generation replay (checkpoint restore #1231, reconnect after restart) is excluded by fencing (§7.2)
  and by never `session/load`ing a generation with outstanding work (§7.6).
- **Invocation id** = a UUID the bridge assigns at HTTP receipt, namespaced `vibe:<generation>:<uuid>`; it is the
  `toolCallId` of the emitted `tool-call` part and the key of the durable record. Name and arguments are never used to
  dedupe or to bind.
- Consequence: every HTTP request of a live, unquarantined generation is executed by OpenCode exactly once; none is
  suppressed as a "duplicate". A model that deliberately repeats a call gets a second execution, as with any provider.
- ACP `tool_call` / `tool_call_update` for `mcp_opencode.*` are used only for display-free bookkeeping (logging, detecting
  that Vibe gave up) and never to decide execution.
- The durable record stores `dispatch intent` before a `tool-call` part is emitted; a crash between that write and the
  OpenCode result leaves the invocation `unknown` until OpenCode history resolves it (§7.6).

### 7.4 Invocation states
`received → emitted (tool-call part sent; intent persisted) → committed (tool-result seen) → delivered (MCP response written)`;
side exits: `abandoned-by-vibe` (HTTP request closed before delivery), `cancelled` (OpenCode stop), `rejected`
(quarantined/retired generation, unknown tool; never executed), `unknown` (crash after intent). Transport state, Vibe
delivery and host disposition are separate fields; an MCP response write does not prove Vibe accepted it.

### 7.5 Step boundary = frozen cohort
Under the session lock, when an active `doStream` sees ≥1 `received` invocation it freezes the cohort = all invocations
`received` at that instant, emits them as `tool-call` parts and finishes with `finishReason: tool-calls`. Invocations received
later queue for the next active `doStream`, which first delivers the previous cohort's results to Vibe and then emits the
queued ones (and finishes again if any). Progression depends on nothing in the future (no announcements, no timers, no
silence). Documented consequence: a parallel Vibe round may span several OpenCode steps (affects step limits and when
approvals are asked). If no `doStream` is active, received invocations wait in the queue.

### 7.6 Loss of a request, quarantine and reconciliation — OpenCode stays authoritative
Two Vibe clocks can drop a bridged request: Core's **cumulative** program budget (60 s across the program; stops admission of
later calls) and the host's per-call `asyncio.timeout` of the whole configured budget (cuts an in-flight call; P3:
HTTP closed at 60.0 s). The plugin acts on the **actual loss of the HTTP request**, whatever the cause:
1. If the lost invocation was never emitted, OpenCode never ran it: mark `rejected`, nothing to reconcile.
2. If it was `emitted` (OpenCode may be running or have finished it): **a lost request is never taken as proof the operation
   did not run.** The session owner (not a `doStream` closure) quarantines the generation under the lock: close admission (new
   requests → `isError`, never executed), stop forwarding that generation's text/reasoning, then send `session/cancel` once and
   wait for the original prompt to return; if Vibe does not return, stop the process (stdin EOF → tree kill). The generation's
   route and token are retired before anything new is admitted.
3. If a `doStream` still owns the emitted cohort it finishes normally with `tool-calls` and its usage; Vibe's `cancelled` finish
   and stale text are suppressed. OpenCode's execution signal is never aborted and the step is never retried because of a Vibe loss.
4. Reconciliation on the next legitimate OpenCode request: every host-emitted invocation of the quarantined generation —
   including healthy siblings and already-delivered ones — is classified from OpenCode's committed `tool-result`s (authoritative).
   A **fresh** Vibe session is built from canonical OpenCode history (sync `fresh`, tool outputs rendered as data: a background job
   as accepted/running with its id, a denial as a denial, an interruption or unknown outcome as such) and the turn continues from
   there. The fresh prompt cannot resume the old TypeScript program's local state; this is documented.
5. If OpenCode history cannot establish an outcome (no later request, crash), the invocation stays `unknown`; it is surfaced in
   the rebuilt history as "outcome unknown — not repeated automatically" and nothing is reissued by the plugin.
`session/load` is used only with positive evidence of a clean boundary: the last prompt returned normally, the generation was
drained, and no invocation is `received`/`emitted`/`abandoned-by-vibe`/`unknown`. Otherwise: fence the old process, then `fresh`.

### 7.7 Results
The next `doStream` collects `tool-result` parts by `toolCallId` only (claude-agent `ToolResult.collect`). Each resolves its
`emitted` invocation exactly once → MCP response (OpenCode error → `isError: true` with OpenCode's text; denial/abort → OpenCode's
text verbatim). Duplicates ignored after the first; unknown ids ignored; results for a quarantined generation go only into
reconciliation (§7.6), never into the old Vibe program.

### 7.8 OpenCode stop dominates
- Wired signals: the active `doStream` `abortSignal` (stop during a stream), the next request's `tool-result`s (a `toolAborted`
  or missing result for a parked cohort → fence that generation and rebuild `fresh`), `session.deleted` and plugin dispose.
  `session.execution.interrupted` / `failed` carry only a session id (no public execution id, OpenCode
  `session/execution.ts:211-221`), so they are **not** used to retire work: a delayed event could otherwise hit a replacement
  (Oracle re-check 1 #3). A parked generation whose user stopped it simply stays parked until the next request fences it, or
  until Vibe drops the request (§7.6, which then quarantines it without any automatic new prompt).
- Order: close admission → `session/cancel` → drain until the prompt returns → settle parked MCP requests `isError`
  "Cancelled by user." (claude-agent order) → retire route/token. New work is rejected during drain; no parked result is fed into
  the old program.
- A user stop suppresses automatic recovery even if a Vibe loss happened first. Late OpenCode outcomes after a stop are only
  host history; the plugin waits for the next legitimate OpenCode request (a `toolAborted` result → `fresh`).
- Approvals, stored grants, cooperative stop and terminal tool results stay entirely OpenCode's. After a Vibe-only loss, an
  approval OpenCode is still waiting for may legitimately execute; its result is reconciled per §7.6.

### 7.9 Documented limitations
- Bridged calls are limited by Vibe's 60 s clocks (cumulative program budget and per-call cut), which include OpenCode
  permission waits after emission. Past them, the Vibe turn is quarantined and continued from OpenCode history (§7.6):
  correct, but slower, more tokens, and the old program's local state is lost.
- Long commands must use OpenCode's managed background shell (`shell` with `background: true`), which returns at once and
  wakes the session on completion. Foreground `shell` waits up to 120 s before self-backgrounding, i.e. past Vibe's cut.
- `subagent` delegation is unaffected (always background).
- A parallel Vibe round may span several OpenCode steps (§7.5).
- Tool discovery costs extra model requests on first use (`search_tool_functions`, P3).
- `search_tool_functions`, `run_typescript` and `self.sleep` (≤30 s) execute inside Vibe (§5, pending owner approval).

## 8. System prompt, sync, kinds, resume

- `prompts/opencode.md`: short neutral prompt — tools come from the host, use `background: true` for long shell commands,
  host instructions arrive in `<opencode-system>` blocks. OpenCode system messages go as the first block of the first prompt
  and again when their fingerprint changes. Prompts never start with `/`.
- Record in `ctx.storage` per OpenCode session: `{ generation, vibeSessionID, homeID, groups:[hash], systemHash, toolsHash, invocations:{id→{state, toolName, input, intentAt}} }`.
- Sync (claude-agent `fingerprint/decide`): `continue` (pending results only), `catch-up` (unseen groups), `changed` / `fresh`
  (new Vibe session, history rendered as one user message). Tool-set or system change → process restart at a clean boundary.
- Kinds: `primary` as above; `title`, `generate`, `compaction` in disposable throwaway sessions without tools, deleted afterwards.
- Restart after OpenCode restart: respawn with the same home (re-sanitised, §5); `session/load` + `catch-up` only at a proven clean boundary (§7.6), else fence and `fresh`.

## 9. Streaming and usage

`agent_message_chunk` → text; `agent_thought_chunk` → reasoning; bridge invocations → tool-call parts; Vibe-internal
`search_tool_functions` / `run_typescript` / compaction updates → not forwarded (debug log only); `stop_reason`
`end_turn|max_tokens|cancelled|max_turn_requests` → `stop|length|other|other`. Usage is session-cumulative in Vibe; per step we
report deltas against the snapshot at step start, per Vibe session generation; unknown fields stay undefined.

## 10. Errors and quota

Auth → auth error with login instructions; quota/rate limits (`402`/`2303`/`2304`, `_session/retrying`) surfaced verbatim;
no retries, no fallbacks, no provider switching. Process crash → current step fails; next request respawns (§8).

## 11. Windows process management

Args array, `shell:false`, `windowsHide:true`, cwd = session directory; stop = stdin EOF → wait for exit → `taskkill /pid <pid> /T /F`
if still alive. Registry at module level (survives hot re-import); plugin dispose and `process.on("exit")` stop all. No native
tool runs inside Vibe in this architecture, so N3's orphan path does not apply; orphan checks remain in the gates.

## 12. Testing strategy [D]

- **M (mocked, default)**: a scripted fake ACP agent (Node script speaking ACP JSON-RPC over stdio, issuing real MCP HTTP
  requests to the bridge) drives every rule in §7, including the §17 release conditions, deterministically.
- **P/L (live)**: only the final integration gates G5, G6, G7 that mocks can't settle. No repeat of P1–P3/N1–N3.

## 13. Open questions

1. Policy (unchanged): ACP use with all tools from the host. Owner accepted proceeding; Mistral's 2026-11-23 statement accepts ACP with third-party tools.
2. Provider id `vibe-agent` (owner may rename).

## 14–16. Acceptance, compatibility, licensing

Mission §13 + owner live-testing list (`docs/STATUS.md`), evidence class per item; `docs/COMPATIBILITY.md` vs claude-agent.
Adapted claude-agent logic carries MIT attribution in `NOTICE`. Vibe is not vendored.

## 17. Release conditions (mandatory, owner 2026-11-28; Oracle review 2)

| # | Condition | Evidence |
|---|---|---|
| R1 | Vibe-native execution denied at call time, including project-level overrides and `VIBE_*` env | M (config generation, permission client) + **L gate G5** |
| R2 | After a Vibe timeout, OpenCode's committed result is authoritative; a timeout is never treated as non-execution; the whole generation is quarantined and reconciled (§7.6) | M + L (G7) |
| R3 | Invocation identity separates repeated calls from transport replay (delivery ids inside fenced generations); no dedupe by name+args; ambiguous recovery fails closed without repeating side effects (§7.2–§7.6) | M + pinned-wire evidence in G7 |
| R4 | Cancellation and late approvals keep OpenCode semantics; OpenCode stop dominates Vibe-loss recovery (§7.8) | M + L (G7) |
| R5 | Unchanged OMO parent + Vibe-backed child: dispatch, `shell(background:true)`, completion wake; child outlives 60 s; each wake delivered once | **L gate G6** |
| R6 | Mixed parallel calls, late result, reconnect after dispatch, cancel while awaiting approval, reload with a running child: no repeated side effects, stale approvals, orphans, or resumed history contradicting OpenCode | M + **L gate G7** |
| R7 | Both 60 s Vibe clocks and the background-shell requirement documented (README, §7.9) | review |
| R8 | Vibe-internal operations that still run inside Vibe (`search_tool_functions`, `run_typescript`, `self.sleep` ≤30 s) approved by the owner, or denied by a supported switch (§5) | owner decision |

Live gates: G5 (denial/overrides/effective config), G6 (OpenCode + OMO end-to-end, R5), G7 (Windows lifecycle on the real runtime: two identical calls with distinguishable outputs, a request that is lost after emission while no doStream is active, several emitted siblings with one lost, cancel while OpenCode waits for approval, reload with a running child, orphan check, `~/.vibe` hash; OpenCode's recorded ids and outcomes compared with every actual request and continuation). Mocks alone cannot prove the order Vibe offers on the wire. Release stops for the owner's external acceptance.
