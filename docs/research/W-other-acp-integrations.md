# W — Other ACP integrations (research)

Research sub-agent output, 2026-11-28. Six third-party projects that embed an ACP
agent in a host (Pi extension, OpenCode plugin, or bridge), read from source for
comparison with our OpenCode V2 plugin (official `vibe-acp` 3.1.4, loopback MCP
bridge, OpenCode owns execution/permissions).

Claim markers: `[VERIFIED-SOURCE]` (file:line at the recorded clone SHA),
`[VERIFIED-DOC]` (repo's own docs), `[INFERENCE]`. Session-local clones live in
`.upstream/<name>` (gitignored, untrusted). `@juanbenjumea/pi-vibe-acp` was
obtained with `npm pack` (no install scripts run) into `.upstream/_pkgs/package`
— the published tarball, so paths there are package-relative.

## 0. Inventory

| # | Project | Host type | Clone SHA (date) | Version | License | Prod LOC (src) | Deps |
|---|---|---|---|---|---|---|---|
| 1 | shynlee04/hmoc-steward-acp | OpenCode plugin (hosted ACP sessions + delegation) | 8aa4bfa (2026-11-09) | 0.6.2 (docs) | see LICENSE | n/a — repo publishes docs only | n/a |
| 2 | R-Dson/pi-acp-provider | Pi extension (generic ACP agents as Pi models) | ac6b30f (2026-10-18) | 1.2.1 | MIT | 1,602 (5 files) | none (pi peer deps) |
| 3 | zacbemis/pi-antigravity-acp-provider | Pi extension (Antigravity ACP provider) | 755259c (2026-11-25) | 0.1.23 | MIT | 6,936 | @agentclientprotocol/sdk, @modelcontextprotocol/sdk, proper-lockfile, unzipper, zod |
| 4 | reedjosh/ant-bridge | Pi extension (agy acp provider + MCP bridge) | 2de5575 (2026-11-28) | 2.5.1 | MIT | 11,017 (src + extensions) | @modelcontextprotocol/sdk (+ pi peers) |
| 5 | @juanbenjumea/pi-vibe-acp (huaxel/pi-vibe-acp) | Pi extension (Vibe as model provider + delegation tool) | npm tarball 0.3.0 | 0.3.0 | MIT | 3,425 (9 files) | none (pi/typebox peers) |
| 6 | alvinunreal/oh-my-opencode-slim `acp_run` | OpenCode plugin tool (ACP agents as subagents) | clone 2026-11-28 | 2.2.18 | MIT | 740 (src/tools/acp-run.ts) | zod |
| — | ours | OpenCode V2 plugin (vibe-acp provider) | — | — | — | 5,411 | — |

All SHAs/dates via `git log -1` at clone time [VERIFIED-SOURCE].

## 1. hmoc-steward-acp — OpenCode plugin, Devin/Antigravity/Cursor lanes

The GitHub repo contains **only markdown** (README, PROJECT, ROADMAP, docs/,
no source). Everything below is `[VERIFIED-DOC]` (README.md @8aa4bfa, 0.6.2).

- Host API surface: OpenCode V2 plugin; hosted ACP sessions rendered in the TUI
  (`/devin`, `/antigravity`, hosted Cursor view) plus delegation into genuine
  OpenCode child sessions. Foreign tools execute inside the agent; calls stream
  to the host as `tool_call`/`tool_call_update` **render data only**
  (docs/hosted-cli.md §1, "Tools" row) — the ACP agent is fully autonomous.
- Permissions: `session/request_permission` answered by an inline Permission UI
  card presenting the agent's own options; scopes `allow_once` / `allow_always`
  are agent-defined; "The plugin writes nothing to agent configuration and
  records no client-side grant" (hosted-cli.md §3). Host permission rules are
  not applied to foreign tools (they never cross the wire).
- Cancellation: ctrl+x cancels the in-flight turn (hosted-cli.md §3 table).
- Lifecycle: background ACP server processes per session; no tree/orphan claims
  in the docs.
- Recovery: `session/list` + `session/load` from the agent; Devin grants durable,
  Antigravity persistence unverified (hosted-cli.md §3).
- Relevance: closest published analog to our host choice (OpenCode plugin, ACP),
  but opposite tool-ownership model: it renders an autonomous foreign agent,
  we run Vibe as a model with OpenCode-owned tools. No source to reuse.

## 2. pi-acp-provider — generic ACP agents as Pi models

Pi extension; the ACP agent is autonomous ("Pi's own tools are bypassed",
README @ac6b30f). 1,602 LOC [VERIFIED-SOURCE below].

- Host surface used: `pi.registerProvider` + per-agent spawn/stdin-stdout
  NDJSON JSON-RPC (hand-rolled protocol in src/acp.ts; no ACP SDK).
- Tool ownership: **agent executes everything**; client declares
  `fs: {readTextFile: false, writeTextFile: false}, terminal: false`
  (src/acp-client.ts:368-369) — no fs/terminal callbacks ever.
- Permissions: `autoApproveTools` defaults **true** (src/config.ts:44);
  otherwise an interactive Pi dialog policy (src/index.ts:42,
  src/acp.ts:200 `autoApprove`). No host permission mapping.
- Cancellation: turn abort sends `session/cancel` (src/acp-client.ts:318-326);
  in-flight server requests are rejected locally via an AbortSignal while
  "the underlying work keeps running" (src/acp-client.ts:131-132).
- Lifecycle: one child per agent, lazy spawn; detached process group on POSIX
  (`detached: !IS_WINDOWS`, src/acp-client.ts:393-395) with `signalTree` group
  kill (src/acp-client.ts:155-163); on Windows only `proc.kill` — no tree kill.
  A global registry kills all agents on Pi exit/signals (src/acp-client.ts:166-179).
- Recovery: **no session/load** (absent from src/); one memoized ACP session per
  connection, `sessionUsed` flag to reset model between turns (src/acp-client.ts:105,297-307).
  Child exit → connection closed with error, pending requests fail via EOF.
- Limitations stated by author: agent owns cwd/execution; Pi is display only.

## 3. pi-antigravity-acp-provider — Antigravity ACP provider

Pi extension, 6,936 LOC, official `@agentclientprotocol/sdk` [VERIFIED-SOURCE].

- Tool ownership: agent-native; Pi tools bridged **into** the agent over a
  loopback MCP streamable-HTTP server (src/mcp/bridge.ts, 253 LOC) with
  timing-safe token and 1 MiB body cap (src/mcp/bridge.ts:15-16,43-49); omitted
  tools are listed with reasons (src/mcp/schema.ts projection). Same shape as
  our bridge (also streamable-HTTP + bearer), plus a 15 s progress keepalive.
- Permissions: session permission modes `default|auto-edit|yolo` (default
  **yolo**); prompting modes use a "single-use, fail-closed Pi permission
  broker" (README @755259c) — a Pi tool `antigravity_acp_permission`
  (src/constants.ts:7) executed through Pi's permission system; refusing to
  prompt when the agent didn't advertise the requested mode
  (src/acp/permission-policy.ts:20-25).
- Cancellation: abort propagates into connection calls; a PromptWatchdog bounds
  turns by **progress, not total duration**, so "a lost tool update cannot hang
  forever" (src/acp/prompt-watchdog.ts:3-4).
- Lifecycle: a **supervisor middleman process** (src/acp/supervisor.mjs) owns the
  agent: 500 ms parent-pid watchdog, stdin-end → shutdown, POSIX group
  `detached`; the extension escalates SIGTERM → `taskkill /T /F` on Windows
  (src/acp/process.ts:224-246, KILL_GRACE_MS 750 ms+).
- Recovery: persisted session store `sessions.json` (pi→acp session id, model,
  historyFingerprint, 256 records / 30 days, file-locked —
  src/acp/session-store.ts:12-40); `session/load` used when the agent advertises
  `loadSession` (src/runtime.ts:958-960).
- Runtime updates: Ed25519-signed runtime manifest (README) — not relevant to us.

## 4. ant-bridge — agy acp as Pi provider with MCP bridge

Pi extension, 11,017 LOC [VERIFIED-SOURCE]. The most feature-complete
"host tools → ACP agent" bridge outside ours.

- Tool ownership: **hybrid by default** — `agy` runs its own file/shell tools and
  Pi's extensions/MCP/skills bridge over a per-session `127.0.0.1` HTTP MCP
  server secured with a random `x-bridge-token` (constant-time compare,
  src/mcp-server.ts:38,180-186). `pi-only` mode disables agy's native write,
  edit, shell, subagent, schedule, question tools via a custom agent definition
  (README "Tool mode") — the same shape as our `enabled_tools` restriction.
- Long calls: transport timeouts are avoided by returning a **`STILL RUNNING`
  handle + `bridge_poll_result(callId)`** the model must poll; 120 s foreground
  window for `subagent`/`codemode`, 20 s for others (src/config.ts:45,
  src/bridge-catalog.ts:235, src/prompt-builder.ts:129). This is the model-side
  polling answer to our B1 60 s budget problem.
- Permissions: `permission-mode ask|allow|deny` fallback for ACP permission
  requests (src/agy-command.ts:106,166,186); `skipPermissions` auto-approves.
  Pi-side host rules apply only to bridged Pi tools.
- Cancellation: not documented beyond session/cancel via the driver
  (src/acp/driver.ts); no orphan claims.
- Lifecycle: one `agy acp` per provider process; **tool-list change restarts the
  child and reloads the same session** (README); staged per-process `HOME` with
  `antigravity-cli` symlinked into the real `~/.gemini` to keep MCP config
  isolated while preserving conversation state (README "How it works").
  Windows: `taskkill /pid <pid> /T /F` around installs (src/agy-install.ts:107).
- Recovery: conversation state persists in the staged HOME; session reload on
  restart; no `session/load` usage found in src/.
- Stated limitation: in `pi-only` mode only native `read_file` stays for image
  vision and offloaded MCP outputs (README).

## 5. @juanbenjumea/pi-vibe-acp 0.3.0 — Vibe in Pi (PRIORITY, read fully)

Pi extension: Vibe's models in `/model` over `vibe-acp`, plus a delegation
tool. 3,425 LOC, no runtime deps (pi/typebox peers only) [VERIFIED-SOURCE].

- Host surface: `pi.registerProvider` (extensions/index.ts:102), Pi UI dialogs
  for permission asks, Pi toolCall emission from the provider stream.
- Tool ownership: provider turns are display-only — Vibe runs its native tools,
  Pi "supplies no tools and only shows the reply" (extensions/lib/system-prompt.ts
  RUNTIME_NOTE). Opt-in delegation: `PI_VIBE_ACP_CLIENT_TOOLS=1` advertises
  `fs.writeTextFile` + `terminal`; Vibe's client-tool requests then park the
  turn, emit a real Pi `write`/`bash` toolCall, and the Pi tool result settles
  the parked request and **resumes the same Vibe turn**
  (extensions/lib/client-bridge.ts:4-22, provider-session.ts:340-372,
  provider.ts:285-300). Reads are deliberately excluded (Pi `read` truncates at
  50 KB; a truncated read written back would corrupt the file, README:143-145).
- Permissions: `deny | ask | approve` (default `approve`, matching Pi's own
  posture); `ask` takes the **session-scoped** grant the dialog names and never
  a permanent one (would rewrite `~/.vibe/config.toml`); `ask` **declines
  unidentified tool calls** instead of blind approval; without the flag, client
  fs/terminal/elicitation/MCP requests are refused `-32601`
  (README:123-161, CHANGELOG 0.3.0).
- Cancellation: abort → `session/cancel`, 5 s grace for acknowledgment
  (extensions/lib/vibe.ts:78); a cancelled turn marks Vibe's internal state
  uncertain and the next turn starts a **fresh session**
  (extensions/lib/provider-session.ts:383-385).
- Lifecycle: one child per ACP client, `windowsHide: true`, env passthrough —
  **no plugin-owned VIBE_HOME** (extensions/lib/acp-client.ts:173-178); dispose
  = SIGTERM → SIGKILL + `settleAll` (fail every parked/deferred request,
  acp-client.ts:389-410). No tree kill: on Windows a Vibe-native bash orphan
  would survive exactly as in our N3.
- Recovery: no `session/load`; per-cwd warm-session pool; consecutive turns send
  only the incremental prompt delta; branch/compaction/reset → fresh session;
  concurrent turns in one workspace are **serialized** (one ACP session cannot
  take two prompts) (CHANGELOG 0.2.0, provider-session.ts).
- Config hygiene: model discovery runs on a scratch session then **restores the
  user's persisted model/thinking**; closing a warm session restores what was
  persisted before it (provider-models.ts:181-196) — a workaround for the
  set_config_option persistence our plugin-owned VIBE_HOME makes unnecessary.
- Usage: per-turn counts by subtracting the previous cumulative
  `PromptResponse.usage` (provider-session.ts:494-498).
- System prompt: strips Pi's `tools`, `mcp_servers`, `rules`, `docs` sections
  and appends a `<pi_acp_runtime>` note; with delegation, the note names exactly
  which actions travel through Pi (system-prompt.ts:14-45). Needed because
  Vibe would otherwise be described tools it cannot call.

### 5a. Special task: the 3.1.5 client-capability experiment [VERIFIED-DOC]

README.md:131-146 ("Delegating Vibe's actions to Pi (opt-in, inert on 3.1.x)"):

> "`PI_VIBE_ACP_CLIENT_TOOLS=1` advertises `fs.writeTextFile` and `terminal` at
> `initialize` … `vibe-acp` 3.1.5 **does not use it**. Its harness runs file and
> shell tools against a native executor that has no client mode, and no setting
> enables one, so Vibe keeps writing and running commands itself however the
> client advertises (this was verified against the live agent: the turn reports
> no tool calls, and the file appears with Vibe's own tool activity). … the path
> is covered offline against a spec-conformant fake agent."

Version: `vibe-acp` 3.1.5. Date/method: CHANGELOG entry `[0.3.0] - 2026-11-28`;
live-agent check ("the turn reports no tool calls, and the file appears with
Vibe's own tool activity") plus an offline fake-agent conformance test. This is
independent confirmation of our N1 (3.1.4, docs/POC.md): advertised fs/terminal
capabilities produce zero callbacks.

**Why, from Vibe source** (`.upstream/mistral-vibe`, v3.1.4 e76235b2) —
`[VERIFIED-SOURCE]`:

1. `vibe/acp/agent.py:689-708` converts ACP capabilities into a
   `ClientDescriptor.capabilities.client_tools` list of **capability names only**
   (`"filesystem/read"`, `"filesystem/write"`, `"terminal"`). No schemas, no
   runner.
2. The full client-tool mechanism (`ClientTools(definitions, runner)` →
   `ClientToolExecutor` → provided-tool **groups** published to the model) is
   fed from `LocalHarnessOptions.client_tools` (vibe/app_server/_runtime.py:858,
   docstring at :861-863: "Tools the embedding host runs itself … **Internal:
   nothing on the wire declares them**"). The ACP session factory never sets it
   (vibe/acp/agent.py:602-634 sets only `client`, `session_options`, `session`,
   `client_tool_handler`), so `ClientToolExecutor(None)` yields
   `group_names == []` (_client_provided_tools.py:155-163) and the registration
   at `_unified_harness_backend_adapter.py:6256` (`if context.client_tools.group_names:`)
   never fires.
3. The only code path that builds definitions + runner is the initialize-time
   `client_tool_definitions` capability consumed by the agent-socket/Desktop
   host (vibe/app_server/server.py:1921-1935, _runtime.py:1111,1246) — a
   surface ACP does not use.
4. `client_tool_handler` (the `AcpClientToolHandler` at agent.py:611,628) only
   lets the app-server *answer* server-initiated `fs/read_text_file` /
   `terminal/*` requests (session.py:1027-1060); it is validated as required
   when capability names are present (session.py:174) but **nothing emits those
   requests in ACP mode**, because no client-tool group was ever published to
   the harness.

So: capability names are accepted and validated in ACP mode but are **not
wired into tool routing** — not config-gated, and not "ignored in Rust"; the
Rust harness simply never receives a client-tool group to route to (research B
§9's descriptor claim is accurate at the descriptor level; its
"[NEEDS-RUNTIME-CHECK]" on per-platform preference resolves to *never*).
`v3.1.4..v3.1.5` diff on `vibe/acp` (142 changed lines: voice removal, command
controller) and `vibe/app_server/_runtime.py` (access_roots, reply_route)
touches nothing client-tool related; `max_elapsed_ms=60_000` is unchanged
(v3.1.5 `_runtime.py:2247`). **Nothing in 3.1.5 changes this.**

### 5b. Special task: the Mistral-support statement [VERIFIED-DOC]

README.md:184-190 ("Metering"):

> "Mistral support confirmed in writing (25 November 2026) that a session
> served by `vibe-acp` keeps drawing from the Vibe allowance after
> 1 December 2026, no matter which editor launched it: what counts is that
> Vibe is the agent, not the ACP client name or version the editor declares.
> Headless `vibe -p` counts the same way. Only a tool that calls the models
> with your Vibe key directly moves to the API allowance."

Where published: the README "Metering" section of the npm package
@juanbenjumea/pi-vibe-acp 0.3.0 (author Juan Benjumea), backed by
docs/metering.md ("Measured on 2026-11-24 against vibe-acp 3.1.4 with a Pro
plan") — a monthly balance cross-check, not the support reply itself.

Assessment:
- What it is: the author's paraphrase of a private support exchange. Not a
  published Mistral statement; no ticket id, respondent role, or verbatim
  support text is given. We cannot verify it and must not contact anyone
  (per task constraints).
- Consistent with STATUS.md "Policy facts" (r/MistralAI official post,
  2026-11-23: "The use of Mistral harnesses via ACP with third-party tools is
  accepted."; post-2026-12-01 attribution to the API allowance for non-Mistral
  products). It also matches our own G1/G2 evidence (auth + indirect billing).
- What it does **not** establish: scope (which support tier, which responder),
  whether it covers any third-party ACP client (says "no matter which editor",
  but that is the author's wording), and — most importantly for us — it does
  not address our open question (STATUS.md policy consequence 3): whether a
  configuration where Vibe's native tools are disabled and *all* tools come
  from the host via MCP still counts as "Vibe is the agent". The author's
  blanket "not the ACP client name or version" is their summary, not Mistral's
  documented policy; treat it as a corroborating data point, not a policy fact.

## 6. oh-my-opencode-slim `acp_run` — ACP agents as OpenCode subagents

OpenCode plugin tool (src/tools/acp-run.ts, 740 LOC; docs/acp-agents.md
@clone 2026-11-28) [VERIFIED-SOURCE / VERIFIED-DOC].

- Host surface: an OMO preset subagent whose only tool is `acp_run`; the wrapper
  is sandboxed from normal local tools (docs/acp-agents.md "How it works").
- Flow: spawn ACP subprocess → `initialize` → `session/new` → optional
  `set_config_option(model)` validation → `session/prompt` → collect
  `agent_message_chunk` text → return (docs/acp-agents.md:8-14). One fresh
  child per invocation (acp-run.ts:88); shutdown = stdin end → SIGTERM →
  SIGKILL with waits (acp-run.ts:189-215), `windowsHide: true`
  (acp-run.ts:88-94); no session/load, no cross-invocation reuse.
- Permissions: `permissionMode ask|allow|reject`; `ask` surfaces a dialog before
  closing (acp-run.ts:321-338); **any error selecting an option falls back to
  reject, and if no reject option exists, `cancelled`** (acp-run.ts:339-353) —
  fail-closed on unknown outcomes, matching our requirement.
- Cancellation: `timeoutMs` per run + OpenCode abort → session/cancel then kill
  (acp-run.ts:182-215, 496-514).
- Limitations: text-only result (no tool results, no structured output);
  delegation only — the ACP agent is autonomous inside the child process.

## 7. Comparison table

| | Tool ownership | Permissions | Cancellation | Process lifecycle | Recovery | LOC |
|---|---|---|---|---|---|---|
| hmoc-steward-acp | agent-only (host renders) | UI card on agent's own options; no host rules | ctrl+x → turn cancel | bg ACP server per session | session/list + session/load | n/a (docs only) |
| pi-acp-provider | agent-only; caps fs/terminal all false | auto-approve default; optional Pi dialog | session/cancel on abort; local reject, work keeps running | 1 child/agent, POSIX group kill, parent-exit registry; Windows: proc.kill only | none (no session/load) | 1,602 |
| pi-antigravity-acp-provider | agent-native + Pi tools via loopback MCP | yolo default; fail-closed single-use Pi broker via tool | prompt watchdog (progress-based); abort propagation | supervisor middleman, parent watchdog, taskkill /T /F on Windows | sessions.json + session/load | 6,936 |
| ant-bridge | hybrid: agy native + Pi tools via MCP; pi-only mode | ask/allow/deny fallback; host rules apply to bridged tools only | model polls `bridge_poll_result` for long calls | child restart on tool-list change, same session reload; staged HOME; taskkill /T /F | staged HOME preserves conversation | 11,017 |
| pi-vibe-acp | Vibe-native; opt-in park-and-resume of fs.write/terminal to Pi (inert on 3.1.x) | deny/ask/approve; session-scoped grants only; declines unidentified calls; `-32601` without flag | session/cancel, 5 s grace; cancelled turn → fresh session | 1 child/client, windowsHide, SIGTERM→SIGKILL + settleAll; **no tree kill, no VIBE_HOME isolation** | none; warm-session delta prompts; usage subtraction | 3,425 |
| OMO acp_run | agent-only inside child | ask/allow/reject; fail-closed fallback | per-run timeout + abort → cancel → kill | fresh child per run, no reuse | none | 740 |
| ours | OpenCode-owned via loopback MCP bridge; Vibe native tools denied | OpenCode permission rules; fail closed on unknown outcomes | session/cancel (verified N3; bash orphan = open Windows blocker) | job-object tree ownership (runtime/job.ts), plugin-owned VIBE_HOME | sync/ fingerprint + session/load-capable mapping | 5,411 |

## 8. Does Pi offer capabilities OpenCode V2's public Plugin API lacks?

Per docs/research/K-opencode-claude-agent-bridge.md, the provider bridge
pattern (registerProvider ≈ `ctx.provider.transform` + `ctx.aisdk.hook`,
session hooks, event subscribe, storage) is fully reproducible on OpenCode V2's
public plugin API — OpenCode's own claude-agent provider uses exactly those
public calls. What Pi offers beyond it:

| Pi capability | OpenCode V2 public API | Material for us? |
|---|---|---|
| Provider stream emits **toolCall parts** that Pi executes mid-stream (pi-vibe-acp parks Vibe client-tool requests as real Pi tool calls) | LanguageModelV3 tool-call deltas — same mechanism our design already uses | No — equivalent exists |
| Extension opens UI dialogs (`ui.confirm`) directly from provider code on `session/request_permission` | Asks surface only through tool `execute` (`permission.assert`, K §Q) | No — our permission gate is inside OpenCode tool execute anyway |
| Global child registry killed on parent signals in-process | Plugins run in OpenCode's Bun process; same pattern available (research E) | No |
| Session-keyed provider state keyed by arbitrary Pi session id | Session events + storage give the same | No |

**Answer: no architectural capability is missing.** Given Vibe's
MCP-programmatic-only host tools, the decisive mechanism in this whole set —
pi-vibe-acp's client-tool park-and-resume — is precisely the one vibe-acp's ACP
mode never invokes (§5a), so Pi's extra flexibility buys nothing for a Vibe
integration today. The only Pi-only *pattern* with residual value is that Pi's
provider stream can surface host tool calls without a park/resume protocol —
irrelevant while client_tools are unwired in ACP mode.

## 9. What existing solutions handle more simply than our src/?

- **Could reuse/simplify the teardown-fail pattern in `src/bridge/invocations.ts`**
  from pi-vibe-acp `extensions/lib/acp-client.ts:389-410` + client-bridge.ts:199-203:
  a `settleAll` that fails every parked/deferred request on dispose, with a
  deferred map where a second settle is a no-op. Same semantics as our
  fail-closed requirement (a parked call whose host died must not wait), in ~30 LOC.
- **Could reuse/simplify `src/sync/fingerprint.ts` + `src/sync/record.ts`**
  from pi-antigravity-acp-provider `src/acp/session-store.ts:12-40`: a persisted
  record schema (pi session id, acp session id, model, credential, messageCount,
  historyFingerprint, lastActive; 256 records/30 days; file-locked rewrite) plus
  `session/load` behind an `agentCapabilities.loadSession` check
  (runtime.ts:958-960). Only the *schema/locking* is simpler than ours; Vibe
  supports `session/load` history replay (research B §11), so adopting the
  record shape costs nothing against our requirements.
- **Could reuse/simplify per-turn usage accounting** from pi-vibe-acp
  `provider-session.ts:494-498` + provider.ts (`subtractUsage` of cumulative
  `PromptResponse.usage`): direct pattern for reporting per-turn tokens in
  `src/model/convert.ts` instead of accumulating.
- **Conditional fallback for B1**: if the 60 s program budget stays unresolved,
  ant-bridge's `STILL RUNNING` + `bridge_poll_result` design
  (src/bridge-catalog.ts:235, src/prompt-builder.ts:129) is the only shipped
  alternative that keeps OpenCode owning execution under a time-boxed bridge —
  at the cost of model-visible polling rounds and extra LLM requests. It does
  not weaken our requirements (no dedupe, fail closed, no orphans), but it
  changes the tool contract the model sees; adopt only if park-and-resume stays
  blocked.
- **Not applicable**: pi-acp-provider's `signalTree`/process-group kill
  (POSIX `kill(-pid)`) — cannot meet "no orphans" on Windows where Vibe's
  grandchildren break the parent link (POC N3); our Job Object (runtime/job.ts)
  handles what it cannot.
- **Not applicable**: pi-antigravity's supervisor.mjs middleman — adds a node
  process to own the tree; our job object + taskkill escalation
  (runtime/process.ts) achieves the same without a middleman and is verified on
  this machine.
- **Not applicable**: pi-vibe-acp's scratch-session model discovery +
  persisted-model restore (provider-models.ts:181-196) — it exists because the
  user's `~/.vibe` is shared. The v0.4 plugin-owned VIBE_HOME (removed in v0.5,
  which uses the ordinary home) removed the sharing side of that problem; v0.5
  instead discovers per install and lets Vibe's own per-session leases separate
  concurrent sessions.
- **Not applicable**: pi-vibe-acp's system-prompt surgery (system-prompt.ts) —
  it forwards Pi's system prompt into Vibe and must strip tool sections; over
  ACP we cannot override Vibe's system prompt at all (research B), so there is
  nothing to strip.
- **Not applicable**: pi-acp-provider's `autoApproveTools: true` default and
  ant-bridge's `allow`/`skipPermissions` — they surrender permission ownership,
  which is a hard requirement of ours.
- **Not applicable**: OMO acp_run's per-invocation fresh child — it discards
  warm-session continuity (and its costs), while our design maps OpenCode
  sessions onto Vibe sessions for delta prompts.
- **Not applicable**: hmoc-steward-acp — no source published; its docs-only
  permission posture ("records no client-side grant") matches ours but offers
  nothing to reuse.

## 10. Open items carried forward

- The 5b statement is corroborating, not establishing; our open policy question
  (all-tools-from-host under "Vibe is the agent") remains open (STATUS.md).
- pi-vibe-acp's 0.3.0 client-tool bridge is a working reference implementation
  of ACP fs/terminal park-and-resume **against a fake agent only**; if Mistral
  ever wires `client_tool_definitions` into the ACP descriptor path (server.py
  already supports it for agent-socket/Desktop), it becomes live without code
  changes on their side — worth rechecking on each vibe-acp upgrade.
