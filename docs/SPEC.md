# Specification: `vibe-agent` — native Mistral Vibe provider for OpenCode V2

Status: **v0.2 (2026-11-28), architecture A (MCP-only) approved by the owner.** Supersedes v0.1.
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
| `src/bridge/invocations.ts` | invocation table: announcement ↔ MCP request binding, state machine (§7) |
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

Generated `config.toml` (research J Q1–Q3, Q8):
```toml
enabled_tools = ["opencode_*", "search_tool_functions", "run_typescript"]
enable_subagents = false
enable_background_processes = false
include_project_context = false
enable_auto_approve = false            # removes any yolo/bypass policy; per-tool permissions still apply
bypass_tool_permissions = false
system_prompt_id = "opencode"          # VIBE_HOME/prompts/opencode.md; a missing file fails config load (no silent fallback)
auto_compact_threshold = <highest allowed>   # OpenCode compaction leads
[tools.bash]        { permission = "never" }   # belt: Rust builtins are also denied by mode when the catalogue offers none of their sources
[tools.read_file]   { permission = "never" }
[tools.write_file]  { permission = "never" }
[tools.edit]        { permission = "never" }
[tools.opencode_<name>] { permission = "always" }   # one table per bridged tool; OpenCode is the only gate
```
- Filesystem builtins stay model-visible (#1552) and are refused at call time ("Tool call denied by permission policy.",
  `permission_denied`). Vibe app tools and other catalogue tools are filtered out entirely.
- Project overrides: the session cwd is never trusted (fresh `trusted_folders.toml`), so `<cwd>/.vibe/config.toml`,
  project prompts/skills/agents/tools and AGENTS.md are not loaded; `include_project_context = false` is belt and braces.
- ACP client: no `fs`, no `terminal`, no elicitation. Any `session/request_permission` for a non-bridge tool → `reject_once`
  and a log entry. A request for a bridge tool (should not occur with `always`) → `allow_once` (never an "always" option).
- Release gate G5 (live): denial of all native tools, hostile workspace `.vibe/config.toml` + AGENTS.md ignored, hostile `VIBE_*` env ignored.

## 6. Model and reasoning discovery

As v0.1: discovery process in a separate `discovery` home, `session/new` in an empty temp dir, one `set_config_option(model)`
to load the remote catalog, then per model its `thinking` options. Cached in `ctx.storage`, background refresh, `provider.reload()`
on change. Never hardcoded. `variants` = advertised thinking levels exactly. Model/thinking applied per session with
`set_config_option` only on change, at a turn boundary (writes land only in the session's own home, P1).

## 7. Tool bridging, invocation identity and recovery [D]

### 7.1 Tool surface
At process start the bridge publishes the session's OpenCode function tools (the `tools` of the current `doStream`)
under identifier-safe names (`opencode_<name>` display names; route `mcp_opencode.<name>`) with a reversible map back to
OpenCode's exact tool name. Vibe ignores `tools/list_changed` (#1240) and the permission table is keyed by name, so a
changed tool set is applied by restarting the process at a clean boundary (§8). A call to a name not in the map → MCP
`isError` "This tool is no longer available." (claude-agent behaviour), never executed.

### 7.2 Identity
- MCP `tools/call` carries no invocation id (fresh MCP session per call, no `_meta`) [V, J Q4]. Names and arguments are
  **never** an identity.
- ACP announces every action before its MCP request: `session/update` `tool_call` with `toolCallId = effect-<uuidv5>`
  (deterministic Core action id), `_meta.tool_name = "mcp_opencode.<name>"`, `rawInput` [V, P3 log; J Q4/Q5].
- **Invocation id = the ACP `toolCallId`.** It is also the OpenCode `toolCallId` we emit, so OpenCode history, our record and Vibe share one id.
- Binding: an incoming MCP request is bound to the oldest *announced, unbound, unsettled* bridge action of the same tool
  whose `rawInput` deep-equals the request arguments. Announcement order is program order, so identical concurrent calls
  bind deterministically in that order; each still gets its own id and its own OpenCode execution.
- A request that arrives before its announcement (two channels) waits for the announcement event; no timer. If the Vibe
  turn ends, or an announcement for that action settles, without a binding → the request is answered `isError` and never executed.
- An announcement whose id already has a **committed OpenCode outcome** in the record (replay after resume / checkpoint
  restore) is never re-executed: its MCP request gets the recorded result. An id with an emitted but **uncommitted** outcome → fail closed (`isError`: "outcome unknown; not re-executed").

### 7.3 Invocation states
`announced → bound → emitted (tool-call part sent to OpenCode) → committed (tool-result seen in a later doStream) → delivered (MCP response written)`;
side exits: `abandoned-by-vibe` (HTTP request closed / announcement settled failed before delivery), `cancelled` (OpenCode abort).

### 7.4 Step boundary (batch boundary)
The current `doStream` finishes with `finishReason: tool-calls` when at least one invocation is `bound` and every
announced, unsettled bridge action is bound (all calls of the program round have arrived). All bound invocations are
emitted together, so OpenCode runs a parallel round in one step. Text/reasoning deltas stream as they arrive; there is no timer anywhere in this rule.

### 7.5 Results
The next `doStream` collects `tool-result` parts by `toolCallId` only (claude-agent `ToolResult.collect`). Each resolves its
invocation exactly once → MCP response (OpenCode error → `isError: true` with OpenCode's text; denial/abort → OpenCode's text
verbatim). Duplicates: ignored after the first. Unknown ids: ignored.

### 7.6 Vibe abandonment (the cumulative 60 s budget) — OpenCode stays authoritative
Vibe runs bridged tools inside `run_typescript` programs whose **cumulative** budget is 60 s across all awaited calls and
approval waits [V, P3, #1692]. When Vibe closes the HTTP request of an `emitted` invocation:
1. The invocation becomes `abandoned-by-vibe`. **A Vibe timeout is never taken as proof the operation did not run.**
2. The provider immediately sends `session/cancel` for the Vibe turn and stops forwarding that turn's further output; any
   further bridge request in that turn is answered `isError` and not executed (prevents a retry acting on the false timeout).
3. OpenCode keeps executing; its committed result is authoritative. The next `doStream` (which carries the results) starts a
   new Vibe prompt that states the host outcome of each abandoned call ("The host completed `<tool>` (`<id>`) after your
   program's budget expired; this is its result: …; do not repeat it"), and Vibe continues from there.
4. An abandoned invocation that was never emitted was never executed by OpenCode; nothing to reconcile.
`session/load` is used only when the record has no invocation in `bound`/`emitted`/`abandoned-by-vibe`; otherwise the
session is rebuilt `fresh` from OpenCode history (§8). This removes checkpoint replay of pending operations (#1231) from the
recovery path; §7.2's committed-id check stays as defence.

### 7.7 Cancellation and late approvals
- `abortSignal` (OpenCode interrupt) → `session/cancel`, drain Vibe updates until the prompt returns, then settle every parked
  MCP request with `isError` "Cancelled by user." (claude-agent order: interrupt-and-drain first). Outcomes come from OpenCode
  history; nothing is replayed. A `toolAborted` result starts a fresh Vibe turn on the next request.
- Permission prompts belong to OpenCode's tool execution; a late answer simply makes the OpenCode execution finish late,
  which §7.6 handles. The provider never answers or synthesises OpenCode approvals.

### 7.8 Documented limitations
- Bridged calls share one cumulative 60 s program budget, including OpenCode permission waits. Past it, the Vibe turn is
  interrupted and resumed with the authoritative result (§7.6): correct, but slower and more tokens.
- Long commands must use OpenCode's managed background shell (`shell` with `background: true`), which returns at once and
  wakes the session on completion. Foreground `shell` waits up to 120 s before self-backgrounding, i.e. past Vibe's budget.
- `subagent` delegation is unaffected (always background).
- Tool discovery costs extra model requests on first use (`search_tool_functions`, P3).

## 8. System prompt, sync, kinds, resume

- `prompts/opencode.md`: short neutral prompt — tools come from the host, use `background: true` for long shell commands,
  host instructions arrive in `<opencode-system>` blocks. OpenCode system messages go as the first block of the first prompt
  and again when their fingerprint changes. Prompts never start with `/`.
- Record in `ctx.storage` per OpenCode session: `{ vibeSessionID, homeID, groups:[hash], systemHash, toolsHash, invocations:{id→state, committedResult?} }`.
- Sync (claude-agent `fingerprint/decide`): `continue` (pending results only), `catch-up` (unseen groups), `changed` / `fresh`
  (new Vibe session, history rendered as one user message). Tool-set or system change → process restart at a clean boundary.
- Kinds: `primary` as above; `title`, `generate`, `compaction` in disposable throwaway sessions without tools, deleted afterwards.
- Restart after OpenCode restart: respawn with the same home; `session/load` + `catch-up` only at a clean boundary (§7.6), else `fresh`.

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
| R2 | After a Vibe timeout, OpenCode's committed result is authoritative; a timeout is never treated as non-execution (§7.6) | M |
| R3 | Invocation identity separates repeated calls from transport replay; no dedupe by name+args; ambiguous recovery fails closed without repeating side effects (§7.2) | M |
| R4 | Cancellation and late approvals keep OpenCode semantics (§7.7) | M + L (G7) |
| R5 | Unchanged OMO parent + Vibe-backed child: dispatch, `shell(background:true)`, completion wake; child outlives 60 s; each wake delivered once | **L gate G6** |
| R6 | Mixed parallel calls, late result, reconnect after dispatch, cancel while awaiting approval, reload with a running child: no repeated side effects, stale approvals, orphans, or resumed history contradicting OpenCode | M + **L gate G7** |
| R7 | Cumulative 60 s limit and the background-shell requirement documented (README, §7.8) | review |

Live gates: G5 (denial/overrides), G6 (OpenCode + OMO end-to-end, R5), G7 (Windows lifecycle: R4/R6 on the real runtime, orphan check, `~/.vibe` hash). Release stops for the owner's external acceptance.
