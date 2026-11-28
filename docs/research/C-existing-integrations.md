# C — Existing integrations (research)

Research sub-agent output. Analyzes three already-cloned upstream repos for
reusable code toward the standalone OpenCode V2 plugin
(`vibe-acp` 3.1.4 over ACP, OpenCode owns tools/permissions, park-and-resume
for Vibe tool calls). Nothing in this file commits us to copying workarounds.

Claim markers: `[VERIFIED-SOURCE]` (file:line @ repo SHA), `[DOCUMENTED]`
(repo's own README/ADRs — claims about themselves), `[INTERNAL/EXPERIMENTAL]`,
`[UPSTREAM-CLAIM]`, `[NEEDS-RUNTIME-CHECK]`.

## 0. Repos — SHA, version, license

| Repo | Path | Recorded SHA | Version | License | ACP client SDK | MCP SDK |
|---|---|---|---|---|---|---|
| pi-mistral-bridge | `.upstream/pi-mistral-bridge` | `84a47ec596747c9821d32e67f543e4933b8955e5` (merge of release/0.1.3, 2026-11-27) | 0.1.3 | Apache-2.0 (0.1.0 was MIT) | `@agentclientprotocol/sdk` ^2.9.1 | `@modelcontextprotocol/sdk` ^1.32.2 |
| opencode-claude-code-acpbridge | `.upstream/opencode-claude-code-acpbridge` | `1635c30c2588f1e401319cda27de096c40a53ba6` (release bump 0.14.0, 2026-11-27) | 0.14.0 | MIT | see §2 | n/a |
| t3code | `.upstream/t3code` | `9762a3c2195e04678661fc6a6c73d364e3911d46` (2026-11-28) | monorepo (private) | see LICENSE (T3 Tools Inc.) | see §3 | n/a |

All SHA/version values [VERIFIED-SOURCE] via `git log -1` + `package.json` at
the recorded SHAs, session date 2026-11-28.

## 1. pi-mistral-bridge (@anierbeck/pi-mistral-bridge 0.1.3, Apache-2.0)

A Pi extension that exposes Mistral Vibe models inside Pi by driving the
user's installed `vibe-acp` over ACP. Pi owns the agent loop and every tool
call; Vibe's tool calls are parked and executed by Pi through a loopback MCP
bridge. [DOCUMENTED] (README.md @84a47ec).

### 1.1 Provider mode

- Registers a Pi provider (default name `mistral-bridge`) via
  `pi.registerProvider`; model list = whatever `vibe-acp` reports, never
  hardcoded; re-registered wholesale on background refresh (30 min default).
  [DOCUMENTED] (README "The two modes"; src/models.ts:38-41 @84a47ec).
- One `vibe-acp` process per model alias, pooled, lazily spawned, reaped after
  idle (10 min), killed on dispose and on process exit.
  [VERIFIED-SOURCE] (src/acp-client.ts `VibeProcessPool` @84a47ec).
- Model selection is per-process env `VIBE_ACTIVE_MODEL=<alias>` — never
  `session/set_config_option {configId:"model"}`, which (by source reading of
  vibe-acp) persists into the user's `~/.vibe/config.toml`. [DOCUMENTED]
  (src/vibe-protocol.ts VIBE_ENV.ACTIVE_MODEL comment @84a47ec; spike doc §e).

### 1.2 ACP client implementation

- SDK: `@agentclientprotocol/sdk` 2.9.1; API is
  `acp.client({name}).onRequest(...).onNotification(...).connect(ndJsonStream(out,in))`.
  Note: SDK 2.9.1 no longer exports `ClientSideConnection`. [DOCUMENTED]
  (src/acp-client.ts VibeAcpProcess.start; spike doc surprise #9).
- `initialize` handshake sends honest `clientInfo {name:"pi-mistral-bridge",
  version}`, capabilities `fs: {readTextFile:false, writeTextFile:false}`,
  `terminal: false` — so Vibe never calls back into the client except
  `session/request_permission`. [VERIFIED-SOURCE] (src/acp-client.ts:~918-930 @84a47ec).
- Unknown extension notifications (e.g. `_config/changed`) are explicitly
  ignored; a wildcard `onRequest('*')` answers `methodNotFound`. [VERIFIED-SOURCE]
  (src/acp-client.ts VibeAcpProcess.start @84a47ec).
- Env sanitization before spawn: drop every inherited `VIBE_*` except
  `VIBE_HOME`; then layer `VIBE_DEFAULT_APPROVAL_POLICY=ask`,
  `VIBE_ENABLE_AUTO_APPROVE=false`, `VIBE_ACTIVE_MODEL=<alias>`,
  `VIBE_ENABLED_TOOLS=["<server>_pi__*"]`, `VIBE_MCP_SERVERS=[…streamable-http,
  static bearer auth…]`. [VERIFIED-SOURCE] (src/vibe-protocol.ts
  sanitizeInheritedEnv / buildProviderProcessEnv @84a47ec).
- Error taxonomy: `auth` | `quota` | `aborted` | `crashed` | `protocol`,
  classified by regex over the JSON-RPC error message; quota errors get a
  stable prefix `Mistral Vibe quota exceeded`, auth errors hint
  `vibe-acp --setup`. [VERIFIED-SOURCE] (src/acp-client.ts classifyAcpError @84a47ec).
- Crash handling: child exit marks every session dirty and fails pending
  requests via the EOF path; the connection is deliberately NOT closed
  locally (would drop buffered updates). [VERIFIED-SOURCE] (src/acp-client.ts
  markDead @84a47ec).

### 1.3 MCP bridge (host tools → Vibe)

src/mcp-bridge.ts @84a47ec [VERIFIED-SOURCE] unless noted:

- Transport: MCP **streamable-HTTP** server, `127.0.0.1` only, random port,
  per-session random bearer token, constant-time token compare, auth checked
  before reading the body, 4 MiB body cap with 413+drain.
- **Stateless per call**: Vibe opens a FRESH MCP session for every tool call
  (initialize → notifications/initialized → tools/call), so the bridge builds
  a new SDK server + `StreamableHTTPServerTransport` per POST with
  `sessionIdGenerator: undefined`.
- Tool exposure: `tools/list` mirrors the current host tool set as
  `pi__<name>` with the host tool's JSON schema (`type:"object"` forced).
- **Park-and-resume**: `tools/call` parks the call and the HTTP response is
  held open; `deliverResults()` resolves it with an MCP tool result (text +
  image content pass through). Batching: calls within a 100 ms quiet window
  are grouped into one batch (observed Vibe parallel calls arrive ~10-15 ms
  apart).
- **De-dup (workaround — do not copy blindly)**: `callId = sha256(turn |
  tool | canonicalJson(args))`. An identical repeat while parked joins the
  same pending call; an identical repeat after resolution in the same turn
  returns the cached result. Rationale: Vibe retries timed-out/cancelled
  calls while the server-side handler keeps running, so duplicates must not
  re-execute. Critique below (§1.5).
- **Pre-emptive timeout (workaround)**: parked call unresolved after
  `toolPreTimeoutMs` (55 s, capped at 60 s) is answered with an isError text;
  late `deliverResults` ignored. Critique below.
- `releaseParked(reason)` answers all parked calls with an error when the
  host turn is abandoned (steering/rebuild) so stale results never land in
  the new stream.
- `newTurn()` bumps the per-turn scope and clears the resolved cache.

### 1.4 Session mapping host ↔ Vibe

src/session-map.ts @84a47ec [VERIFIED-SOURCE]:

- Map key: Pi session id from provider options; fallback = sha256(system
  prompt + first user message) for sessionless callers.
- Per-session state: acpSessionId, modelAlias, digest+length of the sent
  message prefix, system-prompt digest, pending tool batch, dirty flag.
- Three turn flows (`decideFlow`):
  1. `continueToolResults` — trailing messages are exactly the toolResults for
     the pending parked batch → `mcpBridge.deliverResults`, keep streaming the
     SAME parked ACP prompt. This is the park-and-resume core.
  2. `delta` — sent prefix digest unchanged + only new user messages → send
     only the delta over the same ACP session.
  3. `rebuild` — dirty/model switch/system prompt change/history divergence →
     new ACP session, prompt = system prompt + HISTORY_PREAMBLE + plain-text
     transcript.
- History is synced by replaying a text transcript, not by ACP
  session/load. ADR-0003 documents this delta-with-rebuild-fallback design.

### 1.5 Documented runtime experiments and limitations

All from [DOCUMENTED] (README, docs/research/2026-11-24-vibe-acp-surface.md
@84a47ec — the repo's own spike doc, evidence graded there):

- **60 s hard per-turn tool budget.** vibe-acp enforces a hardcoded
  `settings.tools.programmatic.max_elapsed_ms = 60_000` baked into every
  session (`vibe/app_server/_runtime.py:2226` of the vibe-acp source).
  A paid run held a tool 75 s: both parallel calls failed at exactly 60 000 ms
  with `tool_timeout` "ran for the program's whole time budget of 60000 ms and
  was cancelled". Per-server `tool_timeout_sec` (env `VIBE_MCP_SERVERS`,
  verified to parse and be discovered) does NOT extend it. No ACP knob exists.
  [INTERNAL/EXPERIMENTAL] (their paid run, n=1 prompt, parallel pairs only).
- **Vibe retries timed-out calls.** In that run the model re-issued the same
  pair twice more (6 tool calls total over ~232 s) and kept answering
  `wait`-style; server-side MCP handlers kept running past the client-side
  cancel (`tool_exec_end` ~15 s after cancel). → duplicate execution risk;
  their dedup-by-args exists because of this. [INTERNAL/EXPERIMENTAL].
- **Permission requests**: MCP tools default to ASK; `session/request_permission`
  carries only `toolCallId`; the client maps it via the preceding
  `tool_call`'s `_meta.tool_name` (`mcp_<server>.pi__<tool>` on 3.1.4). Builtins
  under `VIBE_ENABLED_TOOLS=[…globs…]` are denied by policy WITHOUT any
  permission request (`tool_denied`, `approvalSource:"never"`) but their
  definitions stay visible to the model. [INTERNAL/EXPERIMENTAL] (paid prompt 2).
- **`session/cancel` while a permission request is pending HANGS vibe-acp
  3.1.4.** Paid prompt 3: cancel sent 3 s after the request; no agent→client
  message for ~4 min; prompt id never resolved; process had to be killed.
  Contradicts the 3.0.2 source expectation. → the bridge always answers
  permission requests immediately, plus a 5 s abort watchdog that kills the
  child and marks the session dirty. [INTERNAL/EXPERIMENTAL] (n=1) /
  [DOCUMENTED] (workaround design ADR-0006).
- **No per-session tool switch over ACP**: `session/new` drops `_meta` and
  unknown fields; `enabled_tools` exists in SessionOptions but ACP never sets
  it. Env allowlist `VIBE_ENABLED_TOOLS` (globs over published display name
  `{server}_{tool}`) is the only file-free switch — per process, not per
  session. [DOCUMENTED] (spike §1/§d, verified by config-load + Stage-1 runs).
- **Model list is dynamic** (remote catalog, aliases changed between runs one
  minute apart); metadata thin (alias=value, display name, API id=description;
  no context window/capability flags). `usage_update.size` gives the active
  model's context window right after `session/new`. [INTERNAL/EXPERIMENTAL].
- **`session/set_config_option {configId:"model"|"thinking"}` persists** into
  the user's `config.toml` (source-derived only, deliberately never executed).
  Hence the `VIBE_ACTIVE_MODEL` env approach. [UPSTREAM-CLAIM] (source reading
  of vibe-acp, not wire-verified).
- **Parallel tool calls confirmed** (3 calls within ~12 ms, one step); batching
  window of ~100 ms would group them. n=1 sample. [INTERNAL/EXPERIMENTAL].
- **System prompt only extendable** over ACP; Pi's prompt travels as text in
  the first `session/prompt`. [DOCUMENTED].
- **Tool-discovery pseudo-tool**: unified harness runs
  `search_tool_functions`-shaped steps ("Searching for relevant tools") before
  first MCP tool use — ~2 extra LLM steps; must not be mistaken for host tool
  calls; the bridge filters by `_meta.tool_name` prefix. [INTERNAL/EXPERIMENTAL].
- **Rebuild tool-call imitation**: after a history rebuild, models sometimes
  emit tool calls as literal text imitating the transcript's
  `[tool pi__<name> {…}]` rendering; turn ends `stopReason:"stop"`, nothing
  failed. Mitigation: HISTORY_PREAMBLE "never write a tool call as text" +
  non-imitable record format (commit 2a7b3ea, unit-tested only, not
  integration-verified). [INTERNAL/EXPERIMENTAL]
  (docs/research/2026-11-27-rebuild-tool-call-imitation.md @84a47ec).
- **Usage**: `session/prompt` response carries unstable `usage`
  `{totalTokens, inputTokens, outputTokens, cachedReadTokens?}` (read via a
  pinned key, not in SDK 2.9.1 stable types); `usage_update` notifications
  carry `used/size/cost/_meta.{promptTokens,completionTokens,cachedTokens,
  totalTokens,steps}`. Bridge forces cost 0 and surfaces Vibe's cost separately.
  [VERIFIED-SOURCE] (src/vibe-protocol.ts PROMPT_RESPONSE_USAGE, USAGE_UPDATE_META
  @84a47ec) / [INTERNAL/EXPERIMENTAL] (wire shapes).

### 1.6 Critical evaluation of the workarounds (we will NOT copy blindly)

- **Arg-based dedup (`sha256(turn|tool|args)`)** — justified by observed Vibe
  retry behavior, but it is semantic overreach: two genuinely-identical calls
  within one turn that the model intends to re-execute (e.g. "re-run bash ls
  to see the new file") return a stale cached result. For OpenCode, better
  options: let OpenCode's own tool-call id/path dedup handle it, or dedup
  only while parked (join) and not after resolution (no result cache), or key
  on Vibe's `toolCallId` where available. Note their `callId` is their own
  synthetic id — the MCP request does not carry Vibe's ACP toolCallId, which
  is itself a design choice to re-examine: we could thread the ACP toolCallId
  through the MCP request `_meta` instead.
- **55 s pre-emptive timeout** — a direct consequence of the 60 s wall. It
  converts a hang into a clean error result, but any host tool legitimately
  slower than 55 s (builds, test suites) fails the turn. For OpenCode we
  should verify the 60 s budget still exists on our vibe-acp version and,
  before accepting it, check whether the budget applies to MCP calls issued
  while the ACP prompt is parked in our exact flow (their evidence: it does,
  but n=1). Long tools will need async patterns (background exec + a
  "check later" follow-up turn), not a raised timeout.
- **Always-answer permissions + kill watchdog** — sound and directly
  reusable: an unanswered `session/request_permission` hangs `session/cancel`
  (their paid prompt 3). The watchdog kill + dirty-rebuild is a blunt but
  effective last resort.
- **Env allowlist instead of an ACP tool switch** — correct given vibe-acp's
  ACP surface (no per-session switch); keep, but re-verify per version since
  the unified harness is native (.so) and could change.
- **One process per model alias + env model selection** — sound; avoids the
  `set_config_option` persistence side effect. We need the same for OpenCode
  (per-session model → per-session or per-model process).

Status of repo 1 analysis: DONE, written above. Next: opencode-claude-code-acpbridge.

## 2. opencode-claude-code-acpbridge (0.14.0, MIT)

OpenCode plugin + model provider that bridges Claude Code (via
`@agentclientprotocol/claude-agent-acp`) into OpenCode: Claude reasons, OpenCode
owns tools/permissions/TUI. **Targets OpenCode V2 only** — requires
`>=2.0.14`, uses `Plugin.define`, `plugins[]` config, `provider.transform` /
`agent.transform` / `session.hook` APIs; tested with OpenCode 2.1.1.
[VERIFIED-SOURCE] (package.json engines + README banner @1635c30).

### 2.1 SDKs

- ACP client SDK: `@agentclientprotocol/sdk` **^0.14.1** — uses
  `ClientSideConnection`, `ndJsonStream`, `PROTOCOL_VERSION` exported directly.
  Note: DIFFERENT major lineage from pi-mistral-bridge's 2.9.1 (which dropped
  `ClientSideConnection` for `client().connect()`). Two incompatible client APIs
  exist in the wild; check which one our OpenCode V2 pins. [VERIFIED-SOURCE]
  (package.json, src/plugin/discover.ts:8, src/provider/model.ts:~2116 @1635c30). [NEEDS-RUNTIME-CHECK]
- AI SDK: peer `@ai-sdk/provider` ^3.0.0, `ai` ^6.0.0; adapter is
  `@mcpc-tech/acp-ai-provider` ^0.3.9 for the plain-chat path, plus its own
  `ACPOrchestratorModel implements LanguageModelV3` (`specificationVersion:
  "v3"`). [VERIFIED-SOURCE] (package.json, src/provider/factory.ts:7,105,457 @1635c30).
- No `@modelcontextprotocol/sdk` dependency at all: the internal MCP host is
  hand-written (a raw localhost TCP server speaking newline-delimited JSON,
  src/acp/mcp-host.ts) and the agent-spawned stdio runtime (mcp-runtime.ts)
  translates it to real MCP stdio for the agent. [VERIFIED-SOURCE].

### 2.2 OpenCode provider registration (V2)

- `Plugin.define` (src/plugin/index.ts:183 @1635c30): on setup, runs a
  short-lived discovery ACP connection (spawn agent → initialize →
  session/new → read models/modes/promptCapabilities → kill), caches it 1 h in
  `~/.acp-model-provider/discovery.json`, then registers the provider via
  `ctx.provider.transform(editor => editor.add({info: {…, package:
  "aisdk:<npmSpec>", settings}, models}))`. If the user already declared a
  provider with the same id, it keeps the user's. [VERIFIED-SOURCE]
  (src/plugin/index.ts:224-253 @1635c30).
- Model metadata (context, cost, modalities) filled from models.dev catalog +
  OpenCode's own cache; effort exposed as V2 model variants `provider/model#variant`.
  [DOCUMENTED] (README).
- One orchestrator model instance per agent-config JSON, shared across model
  ids: `ACPModelView` wraps it and applies the per-model id live via
  `session/set_model` (claude-agent-acp >= 0.99 config option) — no new
  process per model. [VERIFIED-SOURCE] (src/provider/factory.ts:179-207 @1635c30).

### 2.3 AI SDK adapter (LanguageModelV3)

- `ACPOrchestratorModel.doStream(options)` is the entry (src/provider/model.ts:493
  @1635c30); `doGenerate` collects the stream. Emitted parts:
  `stream-start`, `text-start`/`text-delta`/`text-end` (from
  `agent_message_chunk`), reasoning blocks (from `agent_thought_chunk`,
  thinking display config), `tool-input-start`/`tool-input-delta`/
  `tool-input-end`/`tool-call` (from the MCP host's deferred calls), and ONE
  `finish` per step — `finishReason: {unified: "tool-calls", raw: "tool_use"}`
  when tools were emitted, `{unified:"stop"|"length", raw: resp.stopReason}`
  otherwise. OpenCode rejects a second finish in a step. [VERIFIED-SOURCE]
  (src/provider/model.ts:1526-1533,1655-1668 @1635c30).
- Usage mapping: reports the CURRENT CONTEXT SIZE (from `usage_update.used`)
  split into cache-read/no-cache ratios of the turn totals — not the turn
  totals, which inflated context N-fold and triggered premature compaction.
  Zero-context edge case: reports `inputTokens.total: 1` so OpenCode keeps the
  step as anchor. [VERIFIED-SOURCE] (src/provider/model.ts usageNow:1627-1648 + comment @1635c30).
- The AI SDK is stateless: OpenCode resends the FULL prompt every doStream; the
  orchestrator diffs it against what the persistent ACP session has seen
  (history fingerprint, src/provider/history.ts: legacy keys + "anchors"
  shadow mode) and sends only the delta; OpenCode's own last assistant message
  is recognized and skipped; other-model turns are wrapped in
  `<other_model_turn>`. [VERIFIED-SOURCE] (src/provider/model.ts header
  comments:1-35 @1635c30).

### 2.4 Tool lifecycle (the park-and-resume equivalent)

- Internal MCP server (TCP, 127.0.0.1, random port) + spawned stdio runtime
  (`node mcp-runtime.js`, `ACP_TOOL_HOST_PORT` env) registered as the ACP
  session's single MCP server `opencode`. `tools/list` serves OpenCode's tool
  list; each `tools/call` is minted a fresh `toolCallId` (`acp_<n>` with a
  random-nonce prefix per host) and DEFERRED — the MCP response is not sent
  until the provider resolves it. [VERIFIED-SOURCE] (src/acp/mcp-host.ts:45-52,79-89,154-165 @1635c30).
- The deferred call is emitted to OpenCode as `tool-call` stream parts and the
  step is closed with `finish(tool-calls)`. The NEXT `doStream` call carries
  OpenCode's tool results; the orchestrator recognizes a "continuation" call
  (deferred tool ids / bridged permission) and resolves the deferred MCP
  request with the real result, resuming the SAME ACP prompt. Calls arriving
  while no stream is attached are queued, never dropped. [VERIFIED-SOURCE]
  (src/provider/model.ts:1-35,559-641,1592-1601 @1635c30).
- Parallel read-only tools: `readOnlyHint` annotations + a 40 ms batch window
  (`toolBatchMs`) group sibling calls into ONE step. [VERIFIED-SOURCE]
  (src/acp/mcp-host.ts:17, src/provider/model.ts addStepItem:1630 @1635c30).
- `notifyToolsChanged()` pushes `tools/list_changed` so a live session can pick
  up a new tool set without a replay. [VERIFIED-SOURCE] (src/acp/mcp-host.ts:54-60 @1635c30).
- Tool-call cancellation: `cancelCall` from the runtime removes queued calls;
  already-emitted ones stay pending so the continuation is still recognized.
  [VERIFIED-SOURCE] (src/provider/model.ts onToolCancelled:1581 @1635c30).

### 2.5 Session management

- Persistent registry `~/.acp-model-provider/sessions.json`: OpenCode
  sessionID → {acpSessionId, sentHistoryLen, lastUsage, convKey, idPrefixes,
  cwd, sentHash, checkpoints, previous[]}. Resume across restarts via
  `unstable_resumeSession`; reverts fork via `session/fork` +
  `resumeSessionAt` (smartRevert); idle sessions evicted (TTL 15 min, max 6
  live). [VERIFIED-SOURCE] (src/plugin/sessions.ts:8-60, src/provider/model.ts:865,1083-1094 @1635c30).
- Note: uses `unstable_resumeSession` / `session/fork` — Claude-agent-acp
  capabilities; whether vibe-acp supports load/fork is documented (it
  advertises `sessionCapabilities {list, fork, close}`) but untested by us.
  [NEEDS-RUNTIME-CHECK].

### 2.6 Permission bridge

- Claude's native tool permission requests (`requestPermission` over ACP) are
  turned into OpenCode's `question` tool call → TUI dialog; rules from
  `agents.<name>.permissions` are evaluated first, fail-closed; "Always
  allow" stored in `~/.acp-model-provider/always.json`. [VERIFIED-SOURCE]
  (src/provider/model.ts onRequestPermission:1722, src/plugin/bridge-rules.ts @1635c30).
- `ctx.permission.hook("evaluate", …)` (V2 API) settles rules without a
  dialog; subagent permission denials answer with a reason instead of
  hanging. [VERIFIED-SOURCE] (src/plugin/index.ts:392 @1635c30).

### 2.7 Hooks / lifecycle in the plugin

- `ctx.provider.transform` (register provider), `ctx.agent.transform` (inject
  one `claude-<mode>` agent per ACP mode), `ctx.session.hook("context" |
  "compaction" | "generate")` (route primary/compaction/generate prompts to
  the live warm session), `ctx.session.hook(title)` (title from first message,
  no model call), `ctx.tool.hook("execute.before")` (subagent handling).
  [VERIFIED-SOURCE] (src/plugin/index.ts:343-377,498 @1635c30).
- `session.revert.*` → clearLink (drop the session registry entry).
  [DOCUMENTED] (README architecture map @1635c30).

### 2.8 What is Claude-Code-specific vs reusable for any ACP agent

Claude-Code-specific (do NOT copy for Vibe):
- All of `src/acp/claude-config.ts` (CLAUDE_CONFIG_DIR isolation, credentials
  linking, settingSources, ANTHROPIC_MODEL, CLAUDE_CODE_* env, autocompact
  override, system-prompt preset/billing).
- The permission bridge to OpenCode's `question` tool and bridge-rules
  (Claude Code permission semantics; Vibe uses ACP
  `session/request_permission` with optionIds — closer to pi-mistral-bridge's
  approach).
- The `<other_model_turn>` wrap / billing-classifier logic.
- `unstable_resumeSession` / `resumeSessionAt` fork semantics (Claude
  transcripts).

Reusable for any ACP agent (the core value of this repo for us):
- The **plugin skeleton**: `Plugin.define` + `provider.transform` +
  `agent.transform` + `session.hook` + `tool.hook` wiring on OpenCode V2
  (src/plugin/index.ts), including the provider-register-inflight memoization
  guard for parallel reloads. [VERIFIED-SOURCE].
- The **LanguageModelV3 orchestrator shape**: one persistent connection per
  provider config, per-model views, delta-diffing of the stateless full-prompt
  against a stateful ACP session, continuation recognition via deferred tool
  ids, queued-items-between-streams pattern, one-finish-per-step rule,
  context-size usage mapping, steer/abort handling (src/provider/model.ts,
  history.ts). [VERIFIED-SOURCE].
- The **MCP host pattern** (mcp-host.ts): loopback listener + deferred
  `tools/call` + minted toolCallId + `notifyToolsChanged`. NOTE for Vibe:
  vibe-acp only accepts streamable-HTTP MCP servers over ACP (SSE/ACP
  transports rejected; ACP `type:"http"` projected to streamable-http) —
  pi-mistral-bridge serves MCP over HTTP directly instead of stdio, so
  mcp-runtime.ts (stdio-to-TCP translation) is NOT needed for Vibe.
  [VERIFIED-SOURCE] (pi spike doc Decision 2) — re-verify against our target
  vibe-acp version. [NEEDS-RUNTIME-CHECK].
- Model discovery flow (discover.ts) — but vibe-acp model lists come from the
  `session/new` `model` config option, not the Claude-style discovery, so the
  extraction differs (use pi-mistral-bridge's `extractModelOptions`).
- Session registry shape (sessions.ts) — TTL/eviction scheme generalizes;
  vibe-acp advertises `sessionCapabilities {list, fork, close}` and
  `loadSession: true`, so resuming would go through ACP `session/load`
  (untested by us). [NEEDS-RUNTIME-CHECK].

Status of repo 2 analysis: DONE. Next: t3code.
