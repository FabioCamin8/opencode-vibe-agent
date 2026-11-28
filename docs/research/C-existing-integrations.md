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

## 3. t3code (@t3tools/monorepo @9762a3c)

T3 Code's shipped Mistral Vibe integration is the **generic ACP Registry
driver**: driver kind `acpRegistry`
([adapter.ts:57](/.upstream/t3code/packages/provider-acp-registry/src/server/adapter.ts)
@9762a3c). There is no `mistral_vibe` constant in contracts — the instance id
follows `defaultInstanceIdForDriver` (driver-kind string), and Vibe is detected
by `registryAgentId === "mistral-vibe"` or, for `source:"local"`, a commandPath
regex `/^(?:mistral-)?vibe(?:-acp)?(\.exe|\.cmd)?$/i`. [VERIFIED-SOURCE]
(packages/provider-acp-registry/src/server/adapter.ts:244-246, contracts/src/providerInstance.ts:119 @9762a3c).

### 3.1 Vibe-specific code in t3code (shipped, ACP path)

All [VERIFIED-SOURCE] @9762a3c unless noted:

- **Rate limit**: ACP error code `-31001` (Mistral's app rate-limit code,
  outside ACP) is mapped to failure class `usage_limit`
  (adapter.ts:74,128-135). Comment pins the observation to vibe 2.25.5.
- **`_session/retrying` extension notification** (vibe 2.25.5+): schema
  `{sessionId, category: rate_limited|server_error|timed_out|connection|unknown, detail}` →
  reported as a retryable provider failure (`usage_limit` / `provider_error` /
  `transport_error`) (adapter.ts:79-112, registerMistralVibeAcpExtensions).
  NOTE: the pi-bridge saw `_config/changed` and the 3.1.1 release notes add
  `session/retrying`; t3code documents `_session/retrying` — treat the exact
  method name as version-dependent and subscribe to both. [NEEDS-RUNTIME-CHECK]
- No other Vibe-specific logic: model/thinking/mode come from the generic
  session-config plumbing; the driver.test.ts has vibe fixtures proving the
  `thinking` select option normalizes per model
  (driver.test.ts:427-500 — "Mistral Vibe 3.1 sends its reasoning level under
  `thinking`, a category ACP reserves but never defined", sessionConfig.ts:14-16).

### 3.2 vibe-acp download / locate / spawn

- Registry source: agents are fetched from the official ACP registry
  (`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`,
  1 MiB cap, 30 s timeout, 5 min search cache); distributions `binary|npx|uvx`
  with preference order `binary, npx, uvx`; packages must pin EXACT versions;
  managed installs go to a managed root with receipts and can be uninstalled
  (AcpRegistrySupport.ts:44-56,449-473,2251-2296 @9762a3c). vibe-acp itself is
  a uvx distribution in that registry (`mistral-vibe`); the PR hides
  `mistral-vibe` from the ACP-registry list once the native provider lands
  (PR diff: `acpRegistryAgentIds: ["mistral-vibe"]`). [UPSTREAM-CLAIM] (PR diff).
- Local source: `resolveExecutable(executable, env)` resolves on PATH,
  validates it is an executable, and spawns with `shell: false` and an
  absolutized command (AcpRegistrySupport.ts resolve:2251-2296 @9762a3c).
- Spawn options (provider-acp/src/server/AcpSessionRuntime.ts:1544-1560 @9762a3c):
  `shell` comes from the resolved spawn command (Windows `.cmd` shims get a
  shell); `detached` is forced OFF on win32 ("Windows detached gives the child
  its own console, which breaks stdio pipes through `.cmd` shims; taskkill /T
  cleans up the tree there without it"); on Linux an optional cgroup wrapper
  (`T3_ACP_CGROUP_WRAPPER=1`, `ELECTRON_RUN_AS_NODE=1`) contains the tree.
- Process-tree kill: Windows → `taskkill.exe /PID <pid> /T /F` from
  `windowsSystem32Path`, exit 0 = success, otherwise a typed
  `AcpProcessGroupTerminationError` with output tail (AcpSessionRuntime.ts:1044-1090
  @9762a3c); POSIX → an ownership ledger built from process-table snapshots
  (pid+start-time identity to survive PID reuse), walking the parent/child
  graph, then phased signal termination (AcpSessionRuntime.ts:812-1041).
  Finalizers run in reverse order and reap detached work after terminating the
  agent (AcpSessionRuntime.ts:1525 @9762a3c).

### 3.3 Initialize / auth flow

- Client capabilities advertised: `fs {readTextFile:false, writeTextFile:false}`
  (overridable), `terminal:false`, plus `session: {notices:{}, compaction:{}}`
  (ACP v1 agents need the capability to send session notices/compaction),
  optional `auth` and `elicitation` capabilities and `_meta`
  (AcpSessionRuntime.ts:1891-1909 @9762a3c).
- Auth: preferred `authMethodId` from settings; otherwise the first auth
  method with `type === undefined || "agent"`; `authenticateOnAuthRequired`
  triggers `session/authenticate` on demand (AcpSessionRuntime.ts:1092-1100,159 @9762a3c).

### 3.4 Session lifecycle

- `session/new`, and `session/load`/`session/resume` (`resumeMethod:
  "load" | "resume"`) for reconnects. A `session/load` response may never
  arrive for some agents, so replay-going-quiet is treated as loaded and the
  real response is adopted later ("replay-idle"); a load that times out after
  replay idle is a typed error (AcpSessionRuntime.ts:82-122,2024-2149 @9762a3c).
- `session/load` replays history before the response names the loaded session
  (adapter.ts:2761 @9762a3c) — same shape as our planned park-and-resume
  history handling.
- Multiple sessions per connection are supported; updates are routed by
  `sessionId` (adapter.ts comment at the ClientSideConnection-equivalent
  handler @9762a3c).

### 3.5 Model / thinking / mode config options

- Config options from `session/new` are normalized into provider option
  descriptors (bounded: max 16 descriptors, 64 choices, 256/1024 char caps)
  with a synthetic `_t3/empty` id encoding empty choices and
  `ACP_SESSION_MODE_OPTION_ID = "_t3/session-mode"` (sessionConfig.ts:8-21 @9762a3c).
- Model application: the generic loop finds the `model` select option and
  calls `runtime.setConfigOption(modelOption.id, requestedModel)` — for
  vibe-acp this is the call that (per pi-bridge source reading) persists into
  the user's `config.toml`; t3code does NOT guard against that (no vibe flavor
  `applyModelSelection`). Custom model ids bypass the allowlist check and are
  validated by the agent. `setSessionModel` is used when the agent reports
  models via `sessionSetupResult.models` instead of a config option.
  [VERIFIED-SOURCE] (adapter.ts:9304-9335 @9762a3c) / persist-risk [UPSTREAM-CLAIM]
  (pi spike §e) [NEEDS-RUNTIME-CHECK].
- Thinking: `isAcpThoughtLevelOption` treats `category:"thinking"` selects as
  reasoning level and they are offered/set through the same config-option
  loop (sessionConfig.ts:14-16 @9762a3c; driver.test.ts:427-500 vibe fixtures).

### 3.6 Permission requests, cancellation, usage

- Permission requests: answered through the adapter's `session/request_permission`
  handler; a flavor `extractPermissionQuestion` can convert a request into a
  structured user question; otherwise `acpPermissionDisposition(policy, request)`
  decides from the T3 runtime policy; stale-session requests are answered
  `cancelled` immediately (never left pending — same lesson as the pi-bridge);
  tool calls are tracked so changed paths and kinds can augment the request
  (adapter.ts:8470-8530 @9762a3c).
- Cancellation: `session/cancel` does not end the agent's own MCP calls — T3
  stops them itself (`runtimeMcpBridge.stopCalls`) plus fails all pending
  runtime requests (adapter.ts:7793-7810 @9762a3c). Optional
  `cancelAfterPromptStarts` holds the cancel until the prompt is observed
  started (Kiro drops early cancels) — not set for Vibe. The pi-bridge's
  Vibe-specific cancel-hang (pending permission) is NOT specially handled in
  t3code's ACP path: worth a runtime check. [NEEDS-RUNTIME-CHECK]
- Usage: per-turn usage is read from the agent's `PromptResponse.usage`
  counters; `usage_update` also arrives after turns started with no prompt
  open; a `replyEndsWithUsageUpdate` flavor flag makes deferred finalization
  wait for the closing `usage_update` (adapter.ts:744-751,1985 @9762a3c). Not
  set for Vibe in the shipped ACP path. `usagePricing.ts` maps models to
  price tiers (apps/server/src/usage/usagePricing.ts mentions mistral).

### 3.7 MCP bridging in t3code

- T3 exposes its MCP session tools to the ACP agent via a **self-invocation
  stdio subprocess** (`acp-mcp-bridge`): `session/new` gets an mcpServers entry
  `{name:"t3-code", command: self.command, args:[...,"acp-mcp-bridge"], env:
  {ELECTRON_RUN_AS_NODE:"1", T3_ACP_MCP_ENDPOINT: <session endpoint>,
  T3_ACP_MCP_AUTHORIZATION: <auth header>}}` (adapter.ts:1207-1222 @9762a3c).
- `deferMcpTools`: `true` → exposure "deferred"; `"proxy"` →
  "deferred-proxy" which reaches the stdio and MCP-over-ACP bridges
  (adapter.ts:1152-1156,2524-2530 @9762a3c). Neither is set for Vibe in the
  shipped ACP path — Vibe gets plain MCP servers.
- `mcpOverAcpBridge.ts` implements MCP JSON-RPC tunneled over the ACP
  connection (16 connections max, 8 MiB message cap, 5 s disconnect timeout)
  (mcpOverAcpBridge.ts:9-14 @9762a3c).
- `prefersHttpMcpTransport(settings)` opts an agent into HTTP MCP; comment:
  "codex-acp 1.2.0 and pi-acp drop injected HTTP servers, so HTTP is opt-in
  per flavor", and Copilot rejects stdio MCP from the client + Windows
  cmd.exe breaks unquoted exe paths — those use HTTP (adapter.ts:264-270 @9762a3c).
- Windows MCP tool launcher: a generated `.cmd` launcher
  (`acp-mcp-call.cmd`) with `ELECTRON_RUN_AS_NODE=1` quoting workaround —
  relevant template for spawning node CLIs from a packaged Windows desktop app
  (adapter.ts:1161-1186 @9762a3c).

### 3.8 PR #31881 — the native (non-ACP) Vibe integration

`gh pr view 31881 -R pingdotgg/t3code` (checked 2026-11-28):
**OPEN, unmerged, MERGEABLE but BLOCKED** (awaiting review/checks), 52
commits, branch `feat/vibe-provider-v2`, base `main`. The local clone's main
(9762a3c, 8 commits behind origin/main) does NOT contain `packages/provider-vibe`
or `packages/vibe-app-server` — the PR is the only source. [VERIFIED-SOURCE]
(gh pr view output; local `ls packages`).

Contents [UPSTREAM-CLAIM] (PR diff + body):

- **Supersedes ACP for Vibe**: "The generic ACP Registry driver leaves gaps
  for Vibe users... Steering interrupts and restarts the active turn, Mistral
  plan usage is unavailable, and T3 MCP tool calls can fail through the ACP
  stdio bridge." The native adapter speaks Mistral's **app-server protocol**
  (JSON-RPC 2.0 over stdio, newline-delimited, camelCase pydantic aliases).
- `@t3tools/vibe-app-server`: typed client (initialize, session
  start/resume/read/list/delete/stop, turn enqueue/steer/interrupt, history,
  events, account, config, workspace trust + git checkouts, callbacks).
- `@t3tools/provider-vibe`: VibeDriver with an orchestration-v2 adapter, status
  probe, text generation. Session capabilities declared:
  `supportsMultipleProviderThreadsPerSession: false` (an app-server connection
  streams events only for its last attached session),
  `supportsModelSwitchInSession: true`, `supportsRuntimeModeSwitchInSession:
  false`, `supportsMcpTools: true`, `supportsDynamicToolCallbacks: false`.
  Approvals: command/file-read/file-change approval callbacks, native request
  ids, live-only, never from subagents. Error `-31001` → `usage_limit`;
  `account/read` billing budget surfaces as native usage limits.
  Model picker from `config/read`; model changes via `config/model/write`
  per session (the non-persisting `session_only` write the ACP path lacks).
- Sessions start in the thread's worktree; `workspace/git/checkouts` reports
  repo state natively; Vibe's own per-workspace trust decisions are used (T3
  does not auto-grant trust).
- Verification per PR body: daily-driven branch, 75 tests, Linux web client
  check on vibe 3.1.3 (worktree edits, streaming, checkpoints, restore after
  restart, approval questions, steering). Windows/Electron/iOS/Android
  unverified in that run.

Takeaway for our project: T3 — the most heavily-invested ACP harness — is
**moving Vibe off ACP to the native app-server protocol** because of steering
restarts, plan usage, and MCP-through-stdio failures. Our project is committed
to ACP (park-and-resume), so these gaps are exactly our risk register:
steering semantics over ACP, plan/usage surfacing, and MCP transport choice
(we should use streamable-HTTP loopback, not stdio, per pi-bridge + t3code
evidence).

### 3.9 ACP client SDK / MCP SDK per repo (summary)

| Repo | ACP client | MCP SDK |
|---|---|---|
| pi-mistral-bridge | `@agentclientprotocol/sdk` ^2.9.1 (`client().connect()` API) | `@modelcontextprotocol/sdk` ^1.32.2 (streamable-HTTP server) |
| opencode-claude-code-acpbridge | `@agentclientprotocol/sdk` ^0.14.1 (`ClientSideConnection`) | none (hand-written MCP over TCP + stdio runtime) |
| t3code | in-house **`effect-acp`** workspace package (Effect-based ACP client, protocolVersion 2 in tests) | none npm (own MCP-over-ACP bridge + MCP session infra in provider-core) |

Status of repo 3 analysis: DONE. Next: reuse table.
