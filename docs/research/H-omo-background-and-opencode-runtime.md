# Research H: OMO Slim background delegation and the OpenCode V2 runtime for a Vibe-backed child session

Research for the OpenCode V2 plugin that exposes Mistral Vibe (ACP runtime) as provider
`vibe-agent`. Constraint under study: every OpenCode tool call that Vibe makes through our
bridge must finish within 60 s (Vibe hard limit on MCP tool calls, see B1/G3). The owner's
workflow delegates from a parent agent to OMO Slim subagents, some running on the Vibe
provider as full OpenCode sessions. This file extends, and does not repeat, docs A and E.

**Sources.** `oc` = OpenCode v2.4.2 source at `.upstream/opencode` (tag v2.4.2, fc31a485).
`omo` = installed OMO Slim 2.2.18 at
`C:\Users\User\.cache\opencode\packages\oh-my-opencode-slim\node_modules\oh-my-opencode-slim`
(`dist/index.js` is one 48,555-line bundle; line numbers are into that file unless a separate
file is named). The installed `opencode` binary is v2.4.2 and OMO 2.2.18 ships a v2 adapter
(`omo/dist/v2/`), so the v2-host path is the live one.

Marks: `[VERIFIED-SOURCE]` read in the cited file; `[DOCUMENTED]` from shipped docs/description
strings; `[INFERRED]` inference, not directly read.

---

## 1. OMO Slim background delegation

### 1.1 Which tool starts a background task

- On OpenCode v2.4.2 the delegation tool is the **built-in `subagent` tool**
  (`oc/packages/core/src/tool/plugin/subagent.ts:22`, registered by an internal plugin at
  `subagent.ts:74-76`). OMO Slim registers **no delegation tool of its own** on v2: its v2
  adapter normalizes the host's `subagent` to the name its v1 pipeline expects (`task`),
  `agent`→`subagent_type`, `sessionID`→`task_id` (`omo/dist/v2/delegation.d.ts:1-8`;
  bridge wiring `omo/dist/index.js:47117-47125, 47399-47425`). The v1 pipeline
  (task-session-manager, job board, `task_*` tools) then manages the native child. [VERIFIED-SOURCE]
- Input schema (`subagent.ts:37-56`): `agent`, `description`, `prompt`, optional `model`
  (`"providerID/modelID"` or `"providerID/modelID#variant"`), optional `sessionID` (send a
  follow-up to an existing child). There is **no `background` argument on v2 — the tool is
  always background**: "Subagents always run in the background: the call returns immediately
  with a sessionID, and you receive a `<background-result kind="subagent">` message each time
  the child goes idle" (`subagent.ts:64-71`). [VERIFIED-SOURCE]
- `subagent` is only usable by non-primary agents as children; the parent must pass a
  permission check first (`permission.assert({action: "subagent", resources: [agent.id],
  save: [agent.id], ...})`, `subagent.ts:131-139`). [VERIFIED-SOURCE]

### 1.2 What the tool call returns and how fast

- Output schema `{ sessionID, status: "running", output: string }` (`subagent.ts:58-62`); the
  output body tells the model it will be notified and must not poll (`subagent.ts:27-35`). [VERIFIED-SOURCE]
- Execution path (`subagent.ts:104-217`): depth check → agent resolve → permission assert →
  `sessions.create({parentID, title, agent, model})` → `sessions.prompt({sessionID, text})` →
  `subagents.start(recovery)` → `return backgroundResult(child.id)`. All steps are local DB /
  bus operations; `Session.prompt` only admits the message to the inbox and calls
  `execution.wake(sessionID)` — it does **not** await the child's run
  (`oc/packages/core/src/session/session.ts:153-190`; wake at line 183). The tool call returns
  in well under a second. [VERIFIED-SOURCE]

### 1.3 How the child runs

- The child is a **real OpenCode session** (`sessions.create`, `subagent.ts:174-186`) whose
  model is `input.model ?? agent.model ?? parent.model` (`subagent.ts:171`) — any registered
  provider id works (doc E §1: no provider allowlist). [VERIFIED-SOURCE]
- Its run is driven by a **background Job** in the same process:
  `SubagentJob.start` → `jobs.start({ id: childSessionID, type: "subagent", background: true,
  run: execution.resume(childSessionID) })` (`oc/packages/core/src/session/subagent-job.ts:23-45`).
  No separate process, no SDK client call for the child itself; the job outlives the calling
  plugin context (`subagent-job.ts:48-58`). [VERIFIED-SOURCE]

### 1.4 How completion is detected

- Core detects it structurally: when the child's run loop ends (idle), the execution layer's
  `SubagentReport.prepare` builds a report from the outcome and the child's last assistant
  message (`oc/packages/core/src/session/execution/subagent-report.ts:65-135`,
  `subagent-completion.ts:41-52`). [VERIFIED-SOURCE]
- OMO additionally observes lifecycle events (`session.idle`, `session.status`, `session.error`,
  `session.deleted`) via its event router and confirms quiescence after a stop-confirmation
  grace before flipping its board state (`omo/dist/index.js:30789-30880` idle reconciler;
  event router `omo/dist/hooks/task-session-manager/event-router.d.ts`). This is bookkeeping
  for its board, not the delivery path. [VERIFIED-SOURCE]

### 1.5 How the result reaches the parent — and does it wake an idle parent?

- Core admits a **synthetic message into the parent session's inbox** with delivery `"steer"`:
  `SubagentCompletion.deliver` → `sessions.synthetic({ sessionID: parentSessionID, text:
  '<background-result kind="subagent" sessionID="…" state="…" description="…">…</background-result>',
  metadata: { source: "subagent", ... } })` (`subagent-completion.ts:58-77`;
  `subagent-report.ts:87-135`; tag rendering `oc/.../session/background-result.ts:3-5`). The
  body is the child's final assistant text (`subagent-completion.ts:13-21`). [VERIFIED-SOURCE]
- Delivery **wakes the parent**: after admitting, `deliverReport` calls `deps.wake(parentID)`
  (`subagent-report.ts:131-134`), and `Session.synthetic` itself wakes unless `resume: false`
  (`oc/.../session/synthetic.ts:44-46`). `RunCoordinator.wake` semantics: "Rings the doorbell:
  an idle key starts an execution; an active one drains again before settling"
  (`oc/.../session/run-coordinator.ts:16-17`, `wake` at 135-143). So an **idle parent
  automatically starts a new turn** with the `<background-result>` message as its input; a
  busy parent consumes it at the next boundary (steer). [VERIFIED-SOURCE]
- No toast is involved (OMO's `tui.showToast` is a no-op shim on v2,
  `omo/dist/index.js:47072-47076`). Polling (`task_status`) exists but is not required. [VERIFIED-SOURCE]

### 1.6 OMO additions on top of the native path

- **Background Job Board**: injected into the parent's context as message parts on each
  request (`injectBackgroundJobBoard`, `omo/dist/hooks/task-session-manager/board-injection.d.ts`;
  metadata key `oh-my-opencode-slim.backgroundJobBoard`). Running-task tool results are
  rewritten to a byte-stable placeholder so the provider prompt cache is not invalidated
  mid-run (`stabilizeRunningTaskParts`, same file; placeholder `omo/dist/index.js:26051-26055`). [VERIFIED-SOURCE]
- **Polling/control tools** (auto-allowed for the orchestrator only, doc E §1):
  `task_status` — instant snapshot + `possibly_stuck` guidance, no waiting
  (`omo/dist/index.js:46140-46183`); `task_result` — fetch/acknowledge a terminal result
  (45818+); `task_message` — follow-up to a running/finished child via `promptAsync`
  (45549+, shim → `s.prompt` delivery `"steer"`, 47044-47061); `task_cancel` (42848+);
  `task_revive` (45928+, re-attach + `revivedRunTracker.register` at 45998). [VERIFIED-SOURCE]
- **OMO's own push notification exists but only for revived runs**: `RevivedRunTracker`'s
  `notifyParent` sends a synthetic `<task id="…" state="completed|error">` part to the parent
  via `session.promptAsync` with retries and a 10 s transport timeout
  (`omo/dist/index.js:32282-32340`, timeout const at 32125). Normal (non-revived) completions
  rely on the core `<background-result>` path above. [VERIFIED-SOURCE]
- **orchestrator-wake** (periodic wake of an idle parent with incomplete todos, default every
  5 min, `omo/dist/index.js:19360`) is **inactive on the v2 shim**: it requires host session
  APIs `session.get/todo/children/status/promptAsync` (`omo/dist/index.js:28869`) and the v2
  shim's session object exposes none of `todo/children/status` (`47007-47075`). The config
  description says so explicitly ("inactive on the v2 shim"). [VERIFIED-SOURCE]
- **Wall-clock supervision** (`backgroundJobs.wallClockTimeoutMs`, default 0 = off) does not
  arm on v2 either: the supervisor only arms when `record.background === true`
  (`omo/dist/index.js:27158-27160`) and a v2 subagent call never carries `background: true`
  (recorded as `exactCallConfirmed && pending.background`, `31620`; `pending.background` is
  read from args at `31353`, which the v2 tool never has). [VERIFIED-SOURCE]

### 1.7 Comparison with "delegate_task returns id now; completion arrives later as a waking message"

| Aspect | T3 `delegate_task` (async) | OpenCode v2 native `subagent` (+ OMO) |
| --- | --- | --- |
| Call returns | immediately, task id | immediately, `{sessionID, status:"running"}` [VERIFIED-SOURCE] |
| Child runtime | separate agent/session | separate OpenCode session + background Job, same process [VERIFIED-SOURCE] |
| Completion delivery | new user message that wakes the parent | synthetic `<background-result>` message admitted to the parent inbox [VERIFIED-SOURCE] |
| Idle parent woken automatically | yes | yes — `wake(parentID)` starts a new execution (`run-coordinator.ts:16-17`) [VERIFIED-SOURCE] |
| Busy parent | message queued | steer delivery, consumed at next boundary [VERIFIED-SOURCE] |
| Extra channels | — | OMO board injection each request; `task_status`/`task_result` polling; revived-run push [VERIFIED-SOURCE] |

The shapes match: id now, result later as an in-band message that starts a new parent turn.
Differences: the notification is a synthetic in-band message (not a user message), the result
body is the child's final assistant text, and delivery is in-process core (no external queue).

---

## 2. Synchronous delegation

- On OpenCode v2.4.2 **no synchronous delegation tool exists**: `subagent` is always
  background and returns immediately (`subagent.ts:64-71`), and OMO adds none. A
  Vibe-hosted parent therefore never blocks on a child inside a tool call; the delegation
  call itself completes in milliseconds (§1.2). [VERIFIED-SOURCE]
- On the v1 host the old `task` tool had foreground/background semantics — OMO's board code
  still mentions "Foreground (`wait:true`) tasks block and return a terminal state"
  (`board-injection.d.ts`, `stabilizeRunningTaskParts` comment) — but that path is not
  reachable on v2.4.2. [VERIFIED-SOURCE for the comment; INFERRED that it is v1-only]
- **No config switch to force background for all delegations exists, and none is needed on
  v2** (everything is already background). OMO's `BackgroundJobsConfigSchema`
  (`omo/dist/index.js:19349-19364`) offers only `strategy`, `maxSessionsPerAgent`,
  `maxContextLines`/`readContext*`, `maxRetainedSnapshots`, `orchestratorWake`,
  `wallClockTimeoutMs`, `abortGraceMs`, `concurrency`, `waitForUserGuard` — no
  foreground/background switch. OMO only *reads* `args.background === true` on the v1 path
  (`omo/dist/index.js:31353`). [VERIFIED-SOURCE]
- One synchronous exception to know about: OMO's optional **`acp_run` tool** (only registered
  when `acpAgents` are configured, `omo/dist/index.js:47896`) blocks until the external ACP
  agent finishes (`await client.run(prompt)`, `42207-42217`) with `timeoutMs` default **0 =
  no timeout** (`19418`), and is restricted to the agent whose name matches the ACP agent
  (`42177-42179`). If a Vibe-hosted agent were ever paired with an OMO `acpAgents` entry of
  its own name, its `acp_run` calls could exceed 60 s. Not part of the default setup. [VERIFIED-SOURCE]

---

## 3. Child session as a Vibe-backed session

- When the child's model resolves to our plugin's provider, the child runs on the **same
  pipeline as any session**: the runner loop issues one model request per step through
  `LLMClient` (`oc/packages/core/src/session/runner/llm.ts:255-310`; `LLMClient` from
  `@opencode/ai/effect`, `session.ts:289`), which routes `aisdk:`-package models through the
  plugin's `LanguageModelV3` (`doc A §4.3`). Nothing child-specific exists in the request
  path — a child turn is a normal `doStream` of its own session. [VERIFIED-SOURCE]
- **Each tool call inside the child is a separate model step**: one `doStream` per step; the
  step ends at `finishReason: tool-calls`; OpenCode executes the tools; the next `doStream`
  arrives with the results; the loop continues while the step has non-provider-executed
  pending calls (`llm.ts:255-380` loop + `publish-llm-event.ts` `record().needsContinuation`
  at 620-624; `packages/ai/src/loop.ts:24-33`). [VERIFIED-SOURCE]
- **No total-runtime cap exists on a child session**: no timeout/deadline logic anywhere in
  `session/runner/*` or `session/execution/*` (grep clean, apart from `COOPERATIVE_STOP`,
  the tool-teardown grace during user stops). The only limits are: (a) an optional per-agent
  **step count** `agent.info.steps` (`oc/packages/schema/src/agent.ts:42`) which merely
  disables tools with a wrap-up prompt when reached (`llm.ts:265-284`,
  `runner/max-steps.ts`) — the session stays alive for the next user input; (b) context-window
  compaction; (c) OMO's opt-in `wallClockTimeoutMs`, default 0 and not armed on v2 (§1.6). [VERIFIED-SOURCE]
- Consequence for B1: **the 60 s Vibe limit applies per tool call inside the child** (each
  bridged tool execution is one parked call), **not to the child's total runtime**. A child
  on the Vibe provider can run for hours across many steps as long as each individual tool
  call finishes within 60 s. [VERIFIED-SOURCE for the mechanics; the 60 s figure is B1's]

---

## 4. OpenCode V2 mechanisms for integrating a NATIVE agent runtime

### 4.1 Provider-executed tool calls/results: supported end to end

A `LanguageModelV3` provider may emit tool calls it executes itself, and OpenCode records and
displays them without executing anything:

- Stream bridge: `tool-input-start` carries `providerExecuted` into `LLMEvent.toolInputStart`
  (`oc/packages/core/src/aisdk.ts:779-789`); `tool-call` carries it into `LLMEvent.toolCall`
  (`aisdk.ts:808-827`); **any `tool-result` stream part is treated as provider-executed**
  (`providerExecuted: true`, comment "Provider-hosted results only; local executions publish
  through `toolExecution`", `aisdk.ts:828-841`). [VERIFIED-SOURCE]
- Recording/display: the session publisher tracks `providerExecuted` per tool
  (`oc/.../session/runner/publish-llm-event.ts:304-323`), publishes `SessionEvent.Tool.Called`
  with `executed: tool.providerExecuted` (495-517) and settles a provider `tool-result` as
  `SessionEvent.Tool.Success`/`Failed` with `executed: true` (519-556) — recorded in the
  transcript and visible in the UI, with no local execution. [VERIFIED-SOURCE]
- No local dispatch: `packages/ai/src/loop.ts:24-33` — `pendingCalls` filters out
  `providerExecuted === true` calls, so they are never handed to OpenCode's tools. [VERIFIED-SOURCE]
- No extra step: `record().needsContinuation` counts only tools with `!tool.providerExecuted`
  (`publish-llm-event.ts:620-624`) — a provider-executed call+result pair completes within the
  model's own step. [VERIFIED-SOURCE]
- History: stored tool-call parts keep the flag and are replayed to the provider on later
  requests (`aisdk.ts:608-618`); `packages/ai/src/tool-history.ts:40,67` excludes
  provider-executed parts from pending-result matching. [VERIFIED-SOURCE]
- Caveats: `tool-approval-request` stream parts are **ignored** by the bridge
  (`aisdk.ts:757`); malformed input inside a provider-executed `tool-call` fails hard instead
  of producing a retryable `tool-input-error` (`aisdk.ts:820-827`); and **no permission check
  ever runs for a provider-executed tool call** — permission enforcement happens only inside
  OpenCode's own `executeTool` path, which these calls never enter. [VERIFIED-SOURCE]

### 4.2 Does claude-agent use providerExecuted? No.

claude-agent emits no provider-executed parts; it offers OpenCode's tools to Claude Code as
one MCP server and parks calls until OpenCode executes them (doc A §5.4). Grep for
`providerExecuted` in `oc/packages/core/src/plugin/provider/claude-agent/` is clean. The
mechanism is public API surface that claude-agent simply does not need. [VERIFIED-SOURCE]

### 4.3 Public permission API a plugin can invoke

Yes — the plugin Context has a `permission` domain (both flavors):

- `ctx.permission.assert(input)` — "Evaluates the session's permission rules and, when
  approval is required, prompts the user and waits for the reply" (`oc/packages/plugin/src/effect/permission.ts:26-33`;
  promise flavor `promise/permission.ts:26-33`). Input `AssertInput = { sessionID, agent?,
  action, resources, save, metadata, source }` (`oc/packages/plugin/src/permission.ts:5-13`).
  This is exactly what the native `subagent` tool calls before spawning a child
  (`subagent.ts:131-139`). [VERIFIED-SOURCE]
- Plus `list` / `get` / `reply` (from `PermissionApi`) and `hook("evaluate", ...)` for
  observing permission evaluations (`effect/permission.ts:11-25`). [VERIFIED-SOURCE]
- For actions a provider executes itself there is **no automatic hook** (§4.1): a plugin would
  call `assert` itself — e.g. from a `session.hook("model.request")`-adjacent point or from
  within its own tool — passing the session id from the request headers
  (`x-opencode-session-id`, doc A §5.3). Feasible but unproven; the Vibe runtime's own
  permission flow may make it redundant. [INFERRED]

### 4.4 ACP host support in OpenCode V2: none

- No ACP client/host code exists in core or the plugin SDK — the only "acp" match in
  `packages/core/src` is a comment about legacy ACP session cwd
  (`oc/packages/core/src/database/v1-migration.bun.ts:618`). Feature request #66354 (ACP
  client mode) is still open (doc A §7). [VERIFIED-SOURCE]
- The only ACP code is `oc/packages/cli/src/acp/` (20 files, `@agentclientprotocol/sdk`
  1.6.0 in `oc/packages/cli/package.json:29`) — OpenCode exposing **itself as an ACP agent**
  to editors/hosts (server direction: `service.ts` implements Initialize/NewSession/Prompt/
  etc.). That is the reverse of hosting an external ACP agent and is not a plugin API. [VERIFIED-SOURCE]
- Practical read: the closest public analogue to "an agent runtime that runs its own tools"
  is §4.1 — emit `tool-call` + `tool-result` stream parts with `providerExecuted: true` from
  our `LanguageModelV3`, enforcing whatever authorization we need via `ctx.permission.assert`
  (§4.3) or Vibe's own permission flow. Our current park/resume design (doc A §5.4) remains
  the better fit for OpenCode-executed tools; §4.1 is the escape hatch for Vibe-native tools
  (e.g. tools Vibe runs itself without round-tripping through OpenCode). [INFERRED]

---

## 5. How OpenCode's own tools bound their runtime

- **shell** (`oc/packages/core/src/tool/plugin/shell.ts`): default foreground timeout
  `DEFAULT_TIMEOUT_MS = 120 000` (line 30); Code Mode `CODE_MODE_TIMEOUT_MS = 600 000` (31).
  The `timeout` arg is any non-negative int (no upper bound, line 61-64). On expiry a
  foreground command **moves to the background** and the tool returns `status: "running"`
  with follow-up instructions (description line 53; result text 143-152); `background: true`
  returns immediately (67-71). So a shell tool call blocks at most its timeout (default
  120 s — already over 60 s), then self-backgrounds. [VERIFIED-SOURCE]
- **webfetch**: 30 s default, 120 s max (`webfetch.ts:15-16, 177-179`). [VERIFIED-SOURCE]
- **MCP tools**: OpenCode-side default execution timeout is **12 hours**
  (`oc/packages/core/src/mcp/client.ts:59`), attached servers 10 min (60), startup 30 s (57).
  OpenCode imposes no practical MCP limit — the 60 s budget is purely Vibe-side (B1). [VERIFIED-SOURCE]
- **question**: no timeout; waits for the user indefinitely (`question.ts` has no timeout
  logic; it blocks the step on the user's reply). [VERIFIED-SOURCE]
- **subagent**: returns immediately (§1.2). **OMO `task_status`/`task_result`/`task_message`**:
  return immediately (snapshot or queued prompt). **OMO `acp_run`**: blocks, default unbounded
  (§2). [VERIFIED-SOURCE]
- Legitimately >60 s in normal use: a foreground shell command (up to its 120 s default or a
  model-chosen longer timeout), an MCP tool call (up to 12 h), and `question` (unbounded).
  All of these are executed by OpenCode itself; they only threaten the 60 s budget where the
  **bridge** turns an OpenCode tool execution into a synchronous Vibe MCP call (B1's scope). [VERIFIED-SOURCE]

---

## Summary

1. Delegation on OpenCode v2.4.2 goes through the built-in `subagent` tool; OMO Slim 2.2.18 registers no delegation tool on v2 and only bridges `subagent`→its v1 `task` pipeline.
2. `subagent` is always background: it returns `{sessionID, status:"running"}` in milliseconds; there is no `background`/`wait` argument on v2.
3. The child is a real OpenCode session (`sessions.create` + `sessions.prompt`, which queues and wakes without awaiting) driven by a background Job in the same process.
4. Completion is detected by core when the child goes idle; the report body is the child's final assistant text.
5. The result is delivered as a synthetic `<background-result kind="subagent">` message into the parent's inbox, which **wakes an idle parent and starts a new turn automatically** — the same shape as async `delegate_task` (id now, waking message later).
6. OMO adds a Background Job Board (injected into parent context each request), `task_status`/`task_result`/`task_message`/`task_cancel`/`task_revive` tools, and a push notification only for revived runs; its orchestrator-wake and wall-clock supervision are inactive on the v2 shim.
7. No synchronous delegation exists on v2 and OMO has no force-background switch (unneeded); the only blocking tool is OMO's optional `acp_run` (default unbounded timeout).
8. A child on the Vibe provider is a normal session: one `doStream` per step, tools executed by OpenCode between steps; **no total-runtime cap** (only opt-in per-agent step counts and compaction), so the 60 s Vibe limit applies per tool call inside the child, not to the child's lifetime.
9. OpenCode v2 publicly supports provider-executed tools: a `LanguageModelV3` can emit `tool-call`/`tool-result` parts with `providerExecuted: true`; OpenCode records and displays them, never executes them, and starts no continuation step — but no permission check runs for them and `tool-approval-request` parts are ignored.
10. The public `ctx.permission.assert` (evaluate rules + prompt the user) is available to plugins for self-executed actions; OpenCode has no ACP-host support (its `cli/src/acp` is the server direction only), so a native agent runtime integrates via providerExecuted tools or park/resume; built-in tools bound themselves (shell 120 s→background, webfetch ≤120 s, MCP 12 h, question unbounded).
