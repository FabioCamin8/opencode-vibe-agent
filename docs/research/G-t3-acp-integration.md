# G. T3 Code's ACP integration as a reference for an OpenCode V2 provider plugin (research)

Researched against the T3 Code source clone `.upstream/t3code`, branch `main`,
commit `2e023e157f1e22b41fa9f8edbb5e5521d8e5383f` (origin/main after
`git fetch origin` on 2026-11-28; HEAD branch confirmed `main` via
`git remote show origin`). The clone was checked out detached to that commit
for reading only. All paths below are relative to the repo root and cite that
commit unless noted. Issues read via `gh issue view -R pingdotgg/t3code`.

Scope: T3 Code (pingdotgg/t3code) is the host app: it owns the session, the UI,
process lifecycle, and orchestration. It consumes ACP agents as **model
providers** through a generic adapter (`acpRegistry` driver) plus per-agent
"flavors". Mistral Vibe is already a recognized registry/local agent there
(`isVibe`, `mistral-vibe`).

## 1. The generic ACP provider adapter: spawn, initialize, session/new, options [VERIFIED-SOURCE]

**Architecture.** Three layers:
- `packages/effect-acp/src/client.ts` — generic ACP client (JSON-RPC over
  stdio), protocol v1/v2 negotiation. `client.ts:699-702`: default clientInfo
  `{ name: "t3-code", version: "unknown" }`; `client.ts:714-716` forwarding of
  `clientCapabilities`/`clientInfo` in the negotiating initialize request.
- `packages/provider-acp/src/server/AcpSessionRuntime.ts` — per-thread agent
  process + one ACP session lifecycle (spawn, initialize, session/new,
  prompt, cancel, client-request handlers).
- `packages/provider-acp/src/server/adapter.ts` (12,335 lines) — `AcpAdapterV2`:
  projects ACP sessions into T3's orchestration-v2 model; agent "flavors"
  (`AcpAdapterV2Flavor`, adapter.ts:524-822) tweak behavior per agent.

**Process per thread.** One agent process + one ACP session per T3 thread.
`openSession` (adapter.ts:2556) → `startAcpRuntime(input.threadId,
input.initialNativeThreadId)` (adapter.ts:9176, 9196) → `spawnAcpRuntime`
(adapter.ts:8914-8931) closes any previous runtime scope and builds a fresh
`AcpSessionRuntime` from `flavor.makeRuntime(makeRuntimeInput(...))`. The spawn
command comes from the registry catalog resolution
(`packages/provider-acp-registry/src/server/adapter.ts:143-193`,
`makeAcpRegistryRuntime` → `catalog.resolve(settings, cwd, environment)` →
`resolved.spawn`), with binary / pinned-npx / pinned-uvx distributions
(`AcpRegistrySupport.ts:439-456`). Spawn is a raw child process
(`ChildProcessSpawner`, `AcpSessionRuntime.ts:1545-1568`) with process-group /
cgroup ownership tracking for teardown (`AcpSessionRuntime.ts:1570-1640`,
`wrapCommandForLinuxCgroup`:277, Windows taskkill:1049-1053).

**clientInfo.** Hardcoded `clientInfo: { name: "t3-code", version: "0.0.0" }`
(adapter.ts:3542).

**clientCapabilities.** Built in `makeRuntimeInput` (adapter.ts:3533-3541):
- `fs.readTextFile` / `fs.writeTextFile`: true only when
  `flavor.clientFileSystem` / its `writeTextFile` are set. In `origin/main`,
  only the Antigravity adapter sets `clientFileSystem`
  (apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts:290). The
  `acpRegistry` flavor (used for mistral-vibe) does NOT → both false.
- `terminal`: true only when `clientTerminals` was provided; in origin/main
  only Devin gets it (provider-acp-registry/src/server/adapter.ts:424-429).
- `elicitation: { form: {} }` (+ `url: {}` when the flavor handles URL
  elicitation) — always advertised (adapter.ts:3537).
- Defaults merged in `AcpSessionRuntime.ts:1891-1906`: fs false unless
  overridden, `session: { notices: {}, compaction: {} }` so ACP v1 agents send
  session notices/compaction updates.

**initialize/session/new sequence** (`AcpSessionRuntime.startOnce`,
AcpSessionRuntime.ts:2393-2524):
1. `initialize` with startup timeout (2328-2343).
2. If auth required: `authenticate` with the configured/first agent-managed
   method; headless-incompatible methods (env_var/terminal) fail startup
   (2409-2452).
3. `session/new` with `{ cwd, mcpServers, additionalDirectories? }`
   (2466-2472); resume paths use `session/load` (2434-2442) or
   `session/resume` (2443-2456) with the same shape.
4. Response `configOptions` seed the model/mode/config state (2518-2520).

**MCP server selection** (`sessionMcpServers`, AcpSessionRuntime.ts:2379-2391):
the server flavor is chosen by the AGENT's advertised
`agentCapabilities.mcpCapabilities` — `acp` > `http` > stdio. So a Vibe that
advertises only stdio MCP gets the stdio bridge.

**Model/mode/config options** [VERIFIED-SOURCE]:
- Descriptors come from `configOptions` in the session/new|load|resume
  response and from `config_option_update` notifications, normalized in
  `packages/provider-acp/src/server/sessionConfig.ts:1-156` (max 16 options /
  64 choices); modes from `parseSessionModeState` (runtimeModel.ts) and
  `current_mode_update` notifications.
- Per turn, the requested model/mode/config selection is applied before
  prompting: `runtime.setConfigOption(option.id, value)` (adapter.ts:9437-9459,
  9512, 9542) or `runtime.setSessionModel(model)` (adapter.ts:9333);
  adapter.ts:532-538: "The agent may run another model than session/new
  reports, so the model is always written" (Copilot `alwaysSetModel`).
- Vibe already has a special case: `sessionConfig.ts:34-36` — "Mistral Vibe 3.1
  sends its reasoning level under `thinking`, a category ACP reserves but never
  defined" → `isAcpThoughtLevelOption` treats `category === "thinking"` with
  `type === "select"` as a thought-level option.

## 2. Native agent tools vs client fs/terminal methods [VERIFIED-SOURCE]

**Vibe keeps its native tools.** Because the registry flavor advertises
`fs: false, terminal: false` to generic agents (adapter.ts:3535-3538 + absence
of `clientFileSystem`/`clientTerminals` in provider-acp-registry/src/server/adapter.ts),
an agent like vibe-acp is told the client has no filesystem and no terminal, so
its own native `read_file/write_file/edit/bash` remain the only file/execute
path. T3 never proxies or re-implements the agent's native tools; it renders
their `tool_call` updates and applies permission policy on top (§3).

**T3's client method implementations exist but are flavor-gated:**
- `fs/read_text_file`, `fs/write_text_file`: wired in
  `wireAcpRuntimeHandlers` (adapter.ts:8438-8453) →
  `flavor.clientFileSystem.readTextFile(request, policy.cwd)` (Antigravity
  only). [INFERRED] These use T3's own FS access, not a sandbox.
- `terminal/create|output|wait_for_exit|kill|release`:
  `wireAcpRuntimeTerminalHandlers` (adapter.ts:8321-8329) →
  `packages/provider-acp/src/server/clientTerminals.ts`:
  - `create` spawns via `ChildProcessSpawner` (clientTerminals.ts:126-152);
    Devin sends shell source, run through the user's POSIX shell
    (`shellCommands`:117-123, 190-196).
  - No wall-clock timeout: a terminal runs until it exits or is killed. Output
    is a byte-capped ring buffer (default 4 MB, max 8 MB, :24-26; truncation
    from the start per ACP spec, UTF-8 boundary-aware :52-79). Global limits:
    16 live / 64 unreleased / 32 retained terminals, 16 MB total output (:20-23).
  - Streaming: `terminal/output` returns the snapshot so far;
    `terminal/wait_for_exit` awaits the exit Deferred; `terminal/kill` kills
    (`forceKillAfter` 5 s default :170); `terminal/release` drops it (retained
    snapshots survive for embedded content :100-102).
  - `terminal/create` is additionally gated by T3's execute permission policy
    (`guardClientTerminalCreate`, adapter.ts:8301-8318;
    `acpClientExecuteDisposition`, clientPolicy.ts:335-337).

## 3. Permissions: session/request_permission [VERIFIED-SOURCE]

Wired in adapter.ts:8470-8642 (`targetRuntime.handleRequestPermission`):
- **Disposition** = `acpPermissionDisposition(policy, request)`
  (clientPolicy.ts:289-293). Inputs: T3's per-thread runtime policy
  (`runtimeMode`: "approval-required" | "auto-accept-edits" | "auto" |
  "full-access", packages/contracts/src/providerPolicy.ts:24-29, default
  "full-access"; `approvalPolicy` override; `sandboxPolicy`;
  `workspace.extraRoots`).
  - read/search/think kinds: always allowed (clientPolicy.ts:197-209).
  - approval-required (or approvalPolicy != never): everything mutating is
    "ask" (clientPolicy.ts:190-192, 265-266).
  - auto-accept-edits: edits are allowed only when every changed path stays
    inside cwd/writableRoots/extraRoots, else "ask"
    (clientPolicy.ts:272-283, `acpMutationStaysInWorkspace`:222-262 with
    symlink-aware canonicalization:60-92).
  - full-access / "auto" (without approvalPolicy): "allow".
- **allow** → auto-answer with `selectAutoApprovedPermissionOption`
  (adapter.ts:1783-1789): prefers the agent's `allow_once` option, falls back
  to `allow_always` ("Prefer allow-once; allow-always can persist beyond the
  session", adapter.ts:1784) — T3 deliberately avoids triggering agent-side
  persistence. **deny** → `reject_once` (adapter.ts:1778-1780).
- **ask** → `beginApprovalRequest` surfaces a card in T3's UI
  (`requestUserInputWithAdmission`); the answer Deferred resolves to
  accept / acceptForSession / cancel (adapter.ts:8592-8632); T3 maps
  `acceptForSession` → the agent's `allow_always` when offered
  (adapter.ts:8615-8622) and records an in-memory grant
  (`clientPolicyGrants.recordApproval({toolKind, scope: "turn"|"session"})`,
  clientPolicy.ts:313-334). Grants are in-memory, turn/session scoped only;
  T3 does not persist ACP permission rules itself [VERIFIED-SOURCE — no
  persisted-rule store found under packages/ or apps/server; agent-side
  `allow_always` (e.g. Kiro workspace rules) is the agent's own persistence,
  adapter.ts:8618-8624 comment].
- Permission options may be filtered per agent
  (`flavor.answerablePermissionOptions`, e.g. Devin:
  provider-acp-registry/src/server/adapter.ts:311-314); some prompts become
  free-text questions via `flavor.extractPermissionQuestion`
  (adapter.ts:8482-8496).
- MCP-tool-call approvals arrive as elicitation forms
  (`codex_approval_kind: "mcp_tool_call"` or request id
  `mcp_tool_call_approval_*`) and are answered by the same policy:
  `acpMcpToolApprovalElicitationDisposition` (clientPolicy.ts:295-333;
  handler adapter.ts:8646-8702).

[INFERRED] The user question's "mode=auto-approve" option does not exist under
that name; the equivalent is T3's `RuntimeMode` ladder above ("auto" and
"full-access" auto-approve; sandbox+approval-required gate).

## 4. T3's own tools injected into ACP agents; async delegate wake [VERIFIED-SOURCE]

**Injection** (`acpMcpContext`, adapter.ts:1197-1252; transport chosen per
agent by `sessionMcpServers`, AcpSessionRuntime.ts:2379-2391):
- Default: one stdio MCP server named `t3-code` launching T3's own Node binary
  with args `acp-mcp-bridge` (adapter.ts:1215-1235), env
  `T3_ACP_MCP_ENDPOINT` + `T3_ACP_MCP_AUTHORIZATION` pointing at T3's
  authenticated per-thread MCP HTTP endpoint (`McpProviderSessionConfig`,
  provider-core/src/server/mcpSession.ts:25-43; sessions registered via
  `McpProviderSessions`). The bridge is a stdio→HTTP proxy child.
- ACP-native agents: `{ type: "acp", name: "t3-code" }` — tool calls come back
  over ACP `mcp/*` client requests, bridged by
  `packages/provider-acp/src/server/mcpOverAcpBridge.ts` (handlers wired at
  adapter.ts:8336-8357; 16 connections, 8 MB messages, 5 s disconnect
  timeout:22-25).
- HTTP agents (Copilot CLI, Windows "Command Code" quirk): direct
  `{ type: "http", url, headers: Authorization }`
  (provider-acp-registry/src/server/adapter.ts:265-269, 331-336).
- Every process the agent spawns inherits `T3CODE_THREAD_ID`,
  `T3_ACP_MCP_ENDPOINT/AUTHORIZATION/NODE/ENTRYPOINT`, and on Windows
  `T3_ACP_MCP_CALL` = a generated `acp-mcp-call.cmd` launcher
  (adapter.ts:1157-1180, 1237-1250) — so an agent with no MCP support at all
  can still call T3 tools as one-shot terminal commands
  (`ELECTRON_RUN_AS_NODE=1 ... acp-mcp-call <tool> '{...}'`), one short-lived
  process per call.
- Tool listing for deferring clients: only `orchestrator_capabilities`,
  `delegate_task`, `task_status`, `tool_search` are listed directly; everything
  else via `tool_search` (apps/server/src/mcp/McpToolExposure.ts:9-21).

**Blocking profile of T3's orchestrator MCP tools** [VERIFIED-SOURCE]:
- `delegate_task` mode `async`: dispatches `delegated_task.request` and returns
  the task id immediately (`readTask`, OrchestratorMcpService.ts:3125).
- `delegate_task` mode `wait`: blocks, but capped at
  `MAX_WAIT_TIMEOUT_MS = 45_000` (default 30_000) —
  OrchestratorMcpService.ts:150-151, 2158-2162; on timeout it returns
  `{waitTimedOut: true, taskId, childThreadId}` and upgrades the wake policy to
  `completionWake: "always"` so the result still reaches the parent
  (OrchestratorMcpService.ts:2151-2212, `upgradeWake`).
- `t3_thread_wait`: same 30 s default / 45 s max (OrchestratorMcpService.ts:3870-3871).
- `request_secret` is the one long-blocker by design (human answers a card):
  default 10 min, max 60 min (OrchestratorMcpService.ts:152-153, 2811-2813).

**Async completion wake = a NEW user message on the parent thread.**
1. Async delegate dispatches with `completionWake: "always"` vs `"settled_only"`
   for wait mode — OrchestratorMcpService.ts:3106-3107 ("Async delegations wake
   the parent on every child terminal; wait delegations deliver through the
   blocking tool call").
2. On child terminal state, `offerChildTaskDeliveries` →
   `offerDelegatedCompletionDelivery` (apps/server/src/orchestration-v2/Orchestrator.ts:2229-2246,
   2159-2243) → `continuationRequests.offer({..., delivery: "message_text",
   delegatedCompletion: {parentRunId, generation, messageId}})`
   (Orchestrator.ts:2232-2242); claimed/delivered via
   `acceptDelegatedCompletionDelivery` (Orchestrator.ts:2262-2352).
3. `packages/provider-core/src/server/ProviderContinuationRequests.ts:23-58`
   is a plain unbounded queue (offer/take).
4. **The injection site**: the worker in
   `apps/server/src/orchestration-v2/ProviderContinuationService.ts:178-198`
   dispatches `threads.dispatch({ type: "message.dispatch", threadId,
   messageId: delivery.messageId, text: delegatedCompletionText(...),
   dispatchMode: { type: "queue_after_active" }, createdBy: "agent",
   creationSource: "server", delegatedCompletion: {...} })`. The text is
   `delegatedCompletionText` (ProviderContinuationService.ts:22-27):
   "Delegated task X reached a terminal state. Use task_status with taskId X to
   read the result." Generic background wakes use
   `CONTINUATION_MESSAGE_TEXT = "Background task completed."`
   (ProviderContinuationService.ts:20, 249-262). `message.dispatch` queues a
   new run on the parent thread, which the provider adapter turns into the next
   `session/prompt` — i.e. the completion arrives as a new user turn in the
   parent's existing ACP session.

## 5. Long-running work and cancellation [VERIFIED-SOURCE]

- **session/cancel**: `AcpSessionRuntime.cancel` (AcpSessionRuntime.ts:2631-2670)
  sends `session/cancel` (with optional `cancelMeta`), waits until the prompt
  is queued (agents drop a cancel that arrives before their prompt), then
  awaits prompt completion up to `cancelTimeout` (default 15 s,
  AcpSessionRuntime.ts:92). On timeout the runtime is retired:
  `child.kill({forceKillAfter: "1 second"})` (AcpSessionRuntime.ts:2655-2670,
  2536-2541). Flavor `interruptPromptOnCancel` (default false,
  adapter.ts:3532) interrupts the local prompt fiber before writing the cancel
  (Grok wedge); `cancelAfterPromptStarts` holds the cancel until the prompt
  visibly starts (Kiro 2.27.1 drops early cancels), adapter.ts:761-768.
- **Interrupt semantics**: a Stop/interrupt marks the turn interrupted;
  agent tool calls that then report failure are projected as "interrupted",
  not failed (adapter.ts:1753-1759, 8181, 9681-9695).
- **Crash handling**: process exit → `onTermination` →
  `handleRuntimeTerminationAtGeneration` (adapter.ts:3543-3544): open agent
  requests cleared, open native children marked failed, the turn finalized as
  `transport_error` (adapter.ts:3470-3493). `restartRuntimeAfterTeardownIfRequired`
  (adapter.ts:10369-10400) respawns a fresh agent process for the next turn and
  resets session state (fresh `session/new`; resume only via the thread's saved
  native id). Flavor knobs `restartRuntimeAfterInterrupt`,
  `restartRuntimeAfterPromptError`, `restartRuntimeOnEveryInterrupt`,
  `terminateRuntimeProcessGroupOnInterrupt` (adapter.ts:772-777) and
  `promptInactivityTimeout` (adapter.ts:770-772, replaces a wedged agent) tune
  this per agent. Startup RPCs are wrapped in `withStartupTimeout`
  (AcpSessionRuntime.ts:1416-1432).
- **Detached work**: `enablePostSettleContinuation` +
  `deferFinalizeForBackgroundWork` (provider-acp-registry adapter.ts:316-324)
  keep a settled turn open briefly so agents that reply on the root session
  after background work (Antigravity, Hermes) still wake the parent; for such
  agents `wakeOnDetachedRequest` starts a continuation when a native request
  arrives after settlement (adapter.ts:789-792). Generic agents rely on the
  orchestration-level wake of §4.

## 6. Workarounds for client-side MCP timeouts (the 60 s class) [VERIFIED-SOURCE]

T3 designs its injected tool surface so no MCP tool call outlives a harness
request timeout:
1. `delegate_task` async returns a task id immediately; the result is delivered
   later as a new user turn (§4). This is the primary "keep MCP calls short"
   mechanism.
2. Blocking waits are hard-capped below every known client timeout:
   `MAX_WAIT_TIMEOUT_MS = 45_000` (delegate_task wait, t3_thread_wait), chosen
   explicitly to sit "below the reported Cursor ~60-second and Pi ~300-second
   client timeouts" (maintainer comment on issue #35714; fix PR #15622).
3. `tool_search` deferred listing keeps the tool list small for agents that
   re-send schemas (McpToolExposure.ts:9-21); `deferMcpTools` /
   `deferred-proxy` modes (adapter.ts:565-572, 1149-1152).
4. For MCP-less agents, tools are reachable as one-shot terminal commands
   (`acp-mcp-call`, adapter.ts:1157-1180) — each call a fresh short process,
   so only the agent's own terminal tool timeout applies.
5. T3 does NOT stream long MCP tool results across calls to dodge a budget;
   instead oversized outputs are kept server-side and re-read by id
   (`McpProviderSessions` kept tool results, McpProviderSessions.ts:11-14).

## 7. GitHub issue #30006 [DOCUMENTED]

`[Bug]: delegate_task with mode: "wait" triggers continuous 30s polling loop in
cell-based agent harnesses` — filed by vedmalex 2026-11-15, at commit
`13fa924e`, state CLOSED, 0 comments.

- Asks/reports: under Codex `exec` (30 s execution slices), `delegate_task
  {mode:"wait", timeoutMs:1800000}` turned the parent into a poll loop — the
  wait exceeded the slice, the harness returned a running cell id, and the
  model called `wait` every ~30 s for 12 minutes (~25 round trips, ~19M
  cumulative prompt tokens in one turn; 200k-token history resent per tick).
- Root cause claimed: the orchestration instructions say "Do not poll it", but
  `OrchestratorMcpDelegateTaskInput` documented `mode:"wait"` and
  `OrchestratorMcpService.ts` allowed waits up to 60 min (default 10 min) —
  longer than any harness execution slice.
- Decision/outcome: current `main` caps waits at 45 s max / 30 s default
  (OrchestratorMcpService.ts:150-151) and returns
  `{waitTimedOut: true, taskId, childThreadId}` with the child still running
  (OrchestratorMcpService.ts:2151-2212) — the issue's suggested fix #2 (bound
  or coerce waits below harness timeouts), implemented by PR #15622 for the
  directly-related #35714 ("delegate_task mode wait outlasts Cursor's ~60s MCP
  timeout", CLOSED, 2 comments; maintainer: repeating the call now returns
  taskId/childThreadId after at most 45 s with `waitTimedOut: true`, below the
  Cursor ~60 s and Pi ~300 s client timeouts; the child continues and the wake
  still fires).
- The issue's fixes #1/#3 (remove/deprecate `mode:"wait"`, instruction
  changes) were NOT adopted: `mode:"wait"` still exists; the tool result tells
  the caller the wait timed out and the wake will deliver the result.

## 8. What an OpenCode V2 provider plugin could reuse vs what needs T3 [VERIFIED-SOURCE/INFERRED]

**Reusable by a plugin that only wraps vibe-acp as a provider** [INFERRED from
§1-2 unless noted]:
- Capability advertisement: `clientInfo {name, version}`; `fs: false,
  terminal: false` is the load-bearing choice that keeps Vibe on its native
  tools (adapter.ts:3533-3541); `elicitation: {form: {}}` and v1
  `session: {notices, compaction}` when renderable (AcpSessionRuntime.ts:1891-1906).
- `session/new {cwd, mcpServers}`; pick MCP transport from the agent's
  advertised `mcpCapabilities` (AcpSessionRuntime.ts:2379-2391); re-send
  mcpServers on every load/resume (AcpSessionRuntime.ts:144 comment).
- Model/mode/config selection via `configOptions` +
  `session/set_config_option` before each prompt (adapter.ts:9437-9459);
  Vibe's `thinking` category quirk (sessionConfig.ts:34-36).
- Cancel: `session/cancel` after the prompt is queued, bounded wait (15 s),
  kill the process on timeout (AcpSessionRuntime.ts:2631-2670).
- Crash handling: process exit ⇒ finalize the turn as failed, respawn next
  turn (adapter.ts:3470-3493, 10369-10400).
- Vibe-specific extras already known to T3: `_session/retrying` extension
  notification with code -31001 rate-limit mapping
  (provider-acp-registry/src/server/adapter.ts:80-134).

**Depends on T3 owning the whole session** [INFERRED]:
- The async delegate wake (§4) is an app-server feature: it needs the
  orchestration event store, a per-thread MCP endpoint, child thread
  management, and `message.dispatch` into the parent thread. An OpenCode
  provider plugin sees only `session/prompt`/updates; the wake must come from
  the OpenCode host (or the plugin ends the turn and the host re-prompts).
- Permission cards, elicitation forms, and approval grants are rendered by
  T3's UI and answered through its orchestration state; the allow/ask/deny
  mapping itself is reusable logic (clientPolicy.ts:186-293) against
  OpenCode's own permission modes.
- Process-group/cgroup teardown and `terminal/*` implementations are host
  concerns; OpenCode's plugin API would not expose process ownership.
- `deferMcpTools`/`tool_search` only matter when the host also hosts the MCP
  endpoint; if OpenCode injects tools as MCP servers (our PoC), the T3-equivalent
  design is: keep every injected tool call < 60 s, return task ids for long
  work, and deliver completion as a new user turn.

## Summary (10 lines)

1. T3 spawns one agent process + one ACP session per thread; registry agents resolve to pinned binary/npx/uvx spawn commands.
2. Initialize sends `clientInfo {name:"t3-code"}` and minimal capabilities: `fs:false, terminal:false` for generic agents (only Antigravity/Devin enable fs/terminal), `elicitation:{form:{}}` always.
3. Because fs/terminal are false, Vibe keeps its native tools over T3; T3's `terminal/*`/`fs/*` client implementations exist but are flavor-gated (terminals: no timeout, byte-capped ring buffer, kill with 5 s force).
4. `session/new {cwd, mcpServers}`; MCP transport (acp > http > stdio) chosen from the agent's advertised `mcpCapabilities`; model/mode/config applied per turn via `set_config_option`.
5. Permissions: policy-driven allow/ask/deny from `RuntimeMode`+sandbox; auto-approve prefers the agent's `allow_once`; asks render as UI cards; grants are in-memory, turn- or session-scoped.
6. T3's tools reach the agent via stdio bridge, ACP mcp/*, or HTTP; MCP-less agents use one-shot `acp-mcp-call` terminal commands inheriting `T3_ACP_MCP_*` env.
7. `delegate_task` async returns a task id immediately; completion is a NEW user message dispatched into the parent thread (ProviderContinuationService.ts:178-198, text "Delegated task X reached a terminal state. Use task_status...").
8. Blocking waits are capped at 45 s (default 30 s) — deliberately below Cursor's ~60 s MCP timeout (issue #35714, fixed by PR #15622) and Codex's 30 s slices (issue #30006); the child keeps running and the wake still fires.
9. Cancel waits for the prompt to start, sends `session/cancel`, gives the agent 15 s, then kills the process; crashes finalize the turn as transport_error and respawn next turn.
10. A Vibe provider plugin can reuse the capability-advertisement, session setup, permission mapping, and cancel semantics; the async-delegate wake depends on T3 owning the thread store — under OpenCode the equivalent is: keep injected tool calls short, return handles, and let the host deliver completion as a new turn.
