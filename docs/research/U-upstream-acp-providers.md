# U — Upstream opencode: native agent providers (Claude Agent, Antigravity/ACP), open ACP questions, and contribution rules

Research date: 2026-11-28. Repo: `anomalyco/opencode`, refs inspected locally in
`.upstream/opencode` at `pr-58782`, `pr-65489`, `origin/dev` (cloned for read-only inspection; nothing
pushed or commented upstream). Label key: **VERIFIED-SOURCE** (read from repo/PR/issue content),
**VERIFIED-REVIEW** (read from review/review-comment text), **INFERENCE** (our conclusion, not stated upstream).

---

## 1. The two PRs

### PR #58782 — native Claude Agent provider (MERGED 2026-10-30)

- Author Tarquinen; base `dev`; head `claude-agent`; merge commit `f29e2813`; labels `contributor`, `needs:compliance`.
  VERIFIED-SOURCE ([PR page](https://github.com/anomalyco/opencode/pull/58782)).
- Scope: a built-in provider `claude-agent` that runs the user's installed `claude` binary through
  Anthropic's Claude Agent SDK (`@anthropic-ai/claude-agent-sdk@0.3.301`, optional peer dep of `@opencode/core`).
  VERIFIED-REVIEW (review 1, [pullrequestreview-5708415268](https://github.com/anomalyco/opencode/pull/58782#pullrequestreview-5708415268)).

**Architecture.** A built-in *internal* plugin, not a public-API plugin: `PluginInternal.InternalPlugin`
registered in the core provider list (`packages/core/src/plugin/provider.ts`, entries
`ClaudeAgentPlugin` / `AntigravityPlugin`), implemented under
`packages/core/src/plugin/provider/claude-agent/` at ref `pr-58782`. It composes:
- `index.ts` — plugin entry; skips itself where OpenCode cannot spawn local processes
  (`Environment.Service` unavailable spawner, or a remote `workspaceID`) ([index.ts:24-28](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/index.ts) `pr-58782`).
- `claude/sessions.ts` — a registry keyed by OpenCode session; one live Claude process per session,
  serialized turns via a semaphore (`Effect` `Semaphore`), side calls (titles, compaction) run in a
  throwaway process (`sessions.ts:27-83`).
- `language-model/claude-agent-language-model.ts` + `convert-claude-stream.ts` — an AI-SDK
  `LanguageModelV3` shim so the normal session runner drives Claude.
- `tools/*` — an in-process MCP server named `opencode` exposing OpenCode's tools to Claude
  (`tools/server.ts:15-33`), plus `tools/pending.ts` holding each call open until OpenCode resolves it.

**Files/LOC** (API-reported totals, `gh api repos/anomalyco/opencode/pulls/58782`): 112 files, +6,934/−67.
Local `git diff --stat` against the API merge-base `fa96f42` (fixtures excluded): 91 files, +5,826/−64.
Main provider code is ~2.6k lines under `packages/core/src/plugin/provider/claude-agent/` (e.g.
`claude/sessions.ts` ~430, `plugin.test.ts` 547, `fake-claude.ts` 408, spec `specs/v2/claude-agent-provider.md` 174).
VERIFIED-SOURCE.

**Tool execution: OpenCode executes.** Claude's built-in tools are disabled (`tools: []`,
`allowedTools: ["mcp__opencode__*"]`, `query-options.ts:66-68`). Spec quote: "When Claude calls a tool,
the plugin holds the call. opencode runs it like any other model's tool call, including permission
prompts, then sends the result back to Claude." (`specs/v2/claude-agent-provider.md:35-36` @ pr-58782).
The plugin "parks" the call: `PendingTools.make()` gives each call a `PromiseWithResolvers`
(`tools/pending.ts:20-31`); `tools/call` on the MCP server blocks on `pending.call(name)`
(`tools/server.ts:27-31`); OpenCode's session runner resolves it. This is exactly our parked-tool-call shape.
VERIFIED-SOURCE.

**Permissions.** One permission system: Claude never prompts (`permissionMode: "dontAsk"`,
`query-options.ts:67`); OpenCode's normal permission flow governs because OpenCode executes the tools.
No agent-originated permission requests exist to surface. VERIFIED-SOURCE.

**Spawn / teardown.** The Claude Agent SDK spawns the process; the provider optionally supplies its own
`spawnClaudeCodeProcess` via `ClaudeIO.Interface.spawn` (`claude/io.ts:9-21`), overridable with
`OPENCODE_CLAUDE_PATH`. Teardown: `stop(entry)` is `Effect.uninterruptible`, clears pending tools and
drops the process (`sessions.ts:94-105`); a 5-minute idle timer stops idle processes (`IDLE_MS`,
`sessions.ts:107-114`); when the plugin scope ends, a 10 s "handover" (`HANDOVER_MS`, `sessions.ts:137-153`)
lets a reload adopt the processes, then `closeEntries()` interrupts active/idle fibers and stops every
process. No `win32`-specific or tree-kill code exists in the provider (grep across the ref found none);
Windows cleanup is left to the SDK and the Bun runtime. VERIFIED-SOURCE for the code paths, INFERENCE on Windows.

**Session resume / crash recovery.** The plugin persists a per-session record (model catalog and the
Claude session id) through `ctx.storage` (`provider.ts:49-77`, `sync/record.ts`); a new process resumes
with `resume: entry.record?.claudeSessionID` (`sessions.ts:181`). `sync/catch-up.ts`, `sync/checkpoints.ts`,
`sync/decide.ts`, `sync/fingerprint.ts` reconcile OpenCode history against Claude's persisted history after
restarts, and `claude/fork.ts` maps OpenCode fork checkpoints onto a forked Claude session, verifying the
copied prefix before trusting it (`fork.ts:11-33`). A crash mid-turn is handled by re-running from the
recorded state, not by replaying lost transport frames. VERIFIED-SOURCE.

**Cancellation.** `process.session.interrupt()` under `Effect.uninterruptible` (`sessions.ts:86-92`);
session events `session.execution.{succeeded,failed,interrupted}` drive `sessions.idle()`
(`index.ts:32-39`); OpenCode's aborted-tool error shape is recognized in the `context` hook
(`session.ts:8-9`, `isAborted`) and passed to Claude as `toolAborted` metadata (`session.ts:31-42`).
Recorded fixtures `tools-abort.jsonl`, `tools-cancel.jsonl`, `tools-waiting-cancel.jsonl` cover these.
VERIFIED-SOURCE.

**Logging.** Minimal: `Effect.logWarning` on probe/login/status failures only (`claude/probe.ts:95,107`,
`claude/status.ts:36`, `sessions.ts:111,121,329,332`). No structured per-turn diagnostics, no redaction layer.
VERIFIED-SOURCE.

**Config/home isolation.** Aggressive: `settingSources: []`, `settings: { disableAllHooks: true }`,
`skills: []`, and an `ISOLATION_ENV` block disabling Claude's own memory/compaction/effort/MCP-timeout
features so OpenCode's versions win (`query-options.ts:11-26,59-65`). OpenCode never reads Claude's saved
login (`specs/v2/claude-agent-provider.md:15-19`). Home/config for the child is the user's normal Claude home
(no isolation of `CLAUDE_CONFIG_DIR` found). VERIFIED-SOURCE for the env list; INFERENCE on home.

**Tests.** 547-line `plugin.test.ts`, `claude/` suites (~1,700 lines incl. `branches.test.ts` 286,
`sessions.test.ts` 430, `tools.test.ts` 364), a 408-line `fake-claude.ts`, and 17 recorded JSONL fixtures.
Reviewer counted "109 claude-agent, instructions and compaction tests pass" (review 1). VERIFIED-REVIEW.

**Public API impact** (review 1, review 2 [5708806459](https://github.com/anomalyco/opencode/pull/58782#pullrequestreview-5708806459)):
new provider/integration ID `claude-agent` (`Provider.ID.claudeAgent` in `@opencode/schema`,
`packages/schema/src/provider.ts` +1); connection settings map to Claude env vars; `OPENCODE_CLAUDE_PATH`;
and a public plugin-visible change: `Plugin SessionRequest.system` now carries
`metadata.experimental.instructions` as `[{key,text}]` (documented experimental; text unchanged).
VERIFIED-REVIEW.

### PR #65489 — native Antigravity provider over ACP (OPEN, not merged)

- Author AKOrojo; base `dev`; merge commit `83b80fbb` recorded on the PR object but state is OPEN (not merged).
  API totals: 18 files, +1,712/−0. VERIFIED-SOURCE ([PR page](https://github.com/anomalyco/opencode/pull/65489)).
- Replaces #65430 (closed as bundling two unrelated changes). Refs #28889 (the Antigravity connector
  request, closed as NOT_PLANNED); the PR argues `agy acp` (the unmodified ACP runtime, native
  `oauth-personal` sign-in) is the terms-compliant surface, unlike `agy -p` print mode. VERIFIED-SOURCE (PR body).

**Architecture** (all paths at `pr-65489`, under `packages/core/src/plugin/provider/antigravity/`):
- `antigravity/acp-client.ts` (257 lines) — an ACP **client**: spawns `agy acp`
  (`node:child_process` spawn, `acp-client.ts:11,38-39`), wraps stdio in `ndJsonStream`, uses
  `@agentclientprotocol/sdk`'s `ClientSideConnection` (`acp-client.ts:3,46-61`), dispatches
  `sessionUpdate` to per-CLI-session listeners and answers `requestPermission` via an injected handler
  (`acp-client.ts:46-54`). Fail-close: init errors kill the child with `SIGTERM` (`acp-client.ts:74-77`).
- `antigravity/session.ts` (276 lines) — per-OpenCode-session CLI conversations, `session/set_model`
  before each turn, turns serialized through a per-conversation queue, `remove()` closes the CLI session,
  `close()` closes the client (`session.ts:168-218`).
- `language-model/antigravity-language-model.ts` (213) — AI-SDK shim mapping ACP updates to
  provider-executed tool calls and stop reasons.
- `provider.ts` / `catalog.ts` — provider registration and cached model catalog;
  `index.ts` — plugin wiring; `session-hooks.ts` — kind/agent headers + retry suppression.

**Files/LOC**: 18 files, +1,712/−0 (API). Provider code ≈ 1,350 lines + 381-line test + docs/specs.
VERIFIED-SOURCE.

**Tool execution: provider-executed (agent-side).** The Antigravity agent runs its own tools; OpenCode
surfaces "each one as a single provider-executed call and result, emitted when the call completes" (PR body).
This is the opposite of #58782. The first review found the fatal mapping bug: "Every `tool_call_update`
sends another `tool-call` and `tool-result` with the same `toolCallId`. When the same id comes twice,
`session/runner/publish-llm-event.ts` stops the turn with `Duplicate tool call`" (review 1, comment
[#discussion_r4655476401](https://github.com/anomalyco/opencode/pull/65489#discussion_r4655476401));
fixed to send call once and result once on `completed`/`failed`. VERIFIED-REVIEW.

**Permissions.** Agent permission requests ARE surfaced, but not to the user-facing permission UI as such:
they are checked against OpenCode's permission rules programmatically. `toPermission()` maps ACP tool kinds
to OpenCode actions (`read, grep, edit, bash, webfetch`; `session.ts:227-258`), the plugin passes
`ctx.permission.assert(...)` as the answer function (`index.ts:31-32`), and `choose()` selects
`allow_once`/`reject_once` ACP options from the assert outcome (`session.ts:241-248`). Review 1 flagged that
the first version "passes no handler … every `session/request_permission` is refused"; the fix routes through
OpenCode's rules. Residual open point (review 2): "plan mode and deny rules only cover what the CLI asks
permission for; anything its own settings let it do without asking is not checked."
VERIFIED-REVIEW (review 1 [#discussion_r4655476403](https://github.com/anomalyco/opencode/pull/65489#discussion_r4655476403); reviews 2-3).

**Spawn / teardown.** CLI started lazily on first use behind the `#antigravity-acp` import condition, with
a workerd stub — the same pattern as `#claude-agent-sdk` (`acp.ts:272-276`; review 3 confirms).
Plugin finalizer closes the client (`index.ts:41`); `session.deleted` events remove per-session CLI
conversations (`index.ts:46-49`). First version had real lifecycle bugs (started at plugin load, never
stopped, never restarted on child death) — all confirmed fixed in review 2/3. `kill("SIGTERM")` only; no
Windows tree-kill handling. VERIFIED-REVIEW + VERIFIED-SOURCE; INFERENCE on Windows.

**Session resume / crash recovery.** One CLI conversation per OpenCode session, closed on `session.deleted`;
"if the CLI exits the next turn starts a new one" (PR body). The client comments that `session/new` and
`session/resume` are answered with the session and models (`acp-client.ts:17`), but there is no durable
journal or replay of interrupted turns; a lost call after a CLI death is simply a new conversation.
VERIFIED-SOURCE; INFERENCE on the recovery gap.

**Cancellation.** `run(request, onUpdate, signal)` takes an abort `signal`; ACP stop reasons include
`cancelled`, mapped to OpenCode finish reasons after review (first version always reported `stop`).
VERIFIED-SOURCE (`acp.ts:45-49`) + VERIFIED-REVIEW ([#discussion_r4655476408](https://github.com/anomalyco/opencode/pull/65489#discussion_r4655476408)).

**Logging.** Two `Effect.logWarning` sites (model-list failures) in `index.ts:38,55`. No diagnostics/redaction.
VERIFIED-SOURCE.

**Config/home isolation.** None found: the CLI signs in natively (`oauth-personal`) and no child-env
isolation block comparable to `ISOLATION_ENV` exists. VERIFIED-SOURCE (absence); INFERENCE that isolation
is left entirely to the CLI.

**Tests.** `provider-antigravity.test.ts`, 381 lines, 18 unit tests; reviewer ran them plus
`typecheck:tsc` clean, but "could not run it end to end (it needs the Antigravity CLI and a Google account)"
(review 2). VERIFIED-REVIEW.

---

## 2. Internal (non-public-API) modules these providers use

Both PRs implement `PluginInternal.InternalPlugin` (`packages/core/src/plugin/internal.ts`), i.e. in-core
plugins, not public-API plugins. Beyond the public plugin surface they touch (paths at their refs):

| Internal dependency | Path | Used for |
|---|---|---|
| Internal plugin channel / registry | `packages/core/src/plugin/internal.ts`; list in `packages/core/src/plugin/provider.ts` | Registration as a built-in provider |
| `Environment.Service` / `EnvironmentUnavailable` | `packages/core/src/plugin/provider/claude-agent/index.ts:11,25-28`; `antigravity/index.ts:8-9,20-23` (`src/plugin/environment/…`) | Skip the provider where local spawning is impossible |
| `Location.Service` (workspaceID) | same `index.ts` files (`../../../location.js`) | Skip in remote workspaces |
| `Bus.Service`, `Credential.Event.Switched` | `claude-agent/integration.ts:49-53` (`../../../bus.js`, `../../../credential.js`) | Re-probe login when the user reconnects |
| Core `Model`, `Provider`, `Session` modules (direct imports, not via client API) | `claude-agent/provider.ts:6-11`; session runner integration (`session/model-request.ts`, `session/compaction.ts` changed in #58782) | Registering models, driving turns |
| `ctx.permission.assert` with `AssertInput` | `antigravity/index.ts:31-32`; `packages/plugin/src/permission.ts` type | Programmatic permission checks from agent requests |
| workerd import-condition stubs | `claude/agent-sdk.workerd.ts`; `antigravity/antigravity/acp-client.workerd.ts`; `packages/core/package.json` `imports` | Runtime-conditional loading of SDKs that cannot run on workerd |

Important nuance for us: on current `dev`, the **public** plugin `Context` already exposes much of this —
`permission` (with `assert`), `provider.transform` + `provider.reload`, `session.hook`
(`model.request`, `retry`, `context`), `event.subscribe` (incl. `session.deleted`),
`storage`, `integration`, and an `aisdk` hook for custom `LanguageModelV3` implementations
(`packages/plugin/src/effect/plugin.ts:27-62`, `effect/permission.ts:39-41`, `effect/provider.ts:30-33`,
`effect/session.ts:215-244`, `effect/aisdk.ts:4-13`, `effect/registration.ts:19-27` at `origin/dev`).
What stays internal: direct Effect services (Environment, Location, Bus, Credential), in-core registration,
and the core session-runner touchpoints #58782 modified (`session/model-request.ts`, `session/compaction.ts`,
`session/context.ts`). VERIFIED-SOURCE.

## 3. Review findings mapped to our problem classes

Our classes: process lifecycle / Windows cleanup; per-session generations (fencing, replay identity);
parked tool calls / step boundaries; lost-MCP-request recovery; diagnostic logging/redaction;
agent permission requests; stop/cancel correlation; home/config isolation.

From **#65489** (all VERIFIED-REVIEW, all by opencodejr[bot] unless noted):

1. **Duplicate tool call fencing** — `tool_call_update` re-emits call+result with the same id and the
   runner aborts the turn; "Send the call once and the result once, when the status becomes `completed`
   or `failed`, and keep the tool name fixed."
   [#discussion_r4655476401](https://github.com/anomalyco/opencode/pull/65489#discussion_r4655476401) —
   maps to *parked tool calls / replay identity*. **Resolved** (review 2: "one call and one result per tool call").
   Lesson for us: OpenCode's runner fences duplicate ids; a provider-emitting-then-updating design must
   emit exactly once.
2. **Model/effort and per-session isolation** — "`request.model` is ignored"; one CLI session shared by
   all OpenCode sessions in a directory, "listener by CLI `sessionId`, so two turns running at once
   overwrite each other's listener"; fix: one CLI session per OpenCode session, cleaned up on
   `session.deleted`. [#discussion_r4655476403](https://github.com/anomalyco/opencode/pull/65489#discussion_r4655476403) — maps to
   *per-session generations / fencing*. **Resolved** (review 2).
3. **Process lifecycle** — CLI "started in the background every time OpenCode starts, which contradicts
   'started on first use'... never stopped, and it isn't restarted if it dies."
   [#discussion_r4655476405](https://github.com/anomalyco/opencode/pull/65489#discussion_r4655476405) — maps to *process lifecycle*.
   **Resolved** (lazy start behind import condition; finalizer close; review 2/3).
4. **Runtime portability of spawn** — `Bun.which` throws under Node; spawn code must sit behind a runtime
   condition like `#claude-agent-sdk`. [#discussion_r4655556214](https://github.com/anomalyco/opencode/pull/65489#discussion_r4655556214) →
   fixed with repo's `which()` + `#antigravity-acp` stub (review 3). Adjacent to *process lifecycle*.
5. **Agent permission requests refused** — "`Client.start({})` passes no handler. That doesn't match your
   comment on #28889 that they are answered from OpenCode's permission rules... anything the agent does
   without asking also skips OpenCode's rules and plan mode (compare #53530)."
   [#discussion_r4655476403](https://github.com/anomalyco/opencode/pull/65489#discussion_r4655476403) — maps to *agent permission requests*.
   **Resolved** for rule-checking; **still open** as a residual: deny rules/plan mode only cover what the
   CLI asks about (review 3).
6. **Stop-reason mapping** — "`finishReason` is always `stop`, even for `max_tokens` and `refusal`."
   [#discussion_r4655476408](https://github.com/anomalyco/opencode/pull/65489#discussion_r4655476408) — maps to *stop/cancel correlation*.
   **Resolved** (review 2).
7. **Maintainer policy objection (AKOrojo, the PR author, in-thread)** — "Wrapping `agy acp` inside an
   outer third-party coding agent harness (such as OpenCode) that injects system instructions, serialized
   tool definitions, replayed cross-model context, or automated loops is not permitted on
   `oauth-personal` ... Maintainer would need to get Google permission like it is done with claude sdk."
   [#discussion_r4655736486](https://github.com/anomalyco/opencode/pull/65489#discussion_r4655736486) — maps to *policy risk of our exact
   architecture*. **Still open**; PR unmerged, awaiting a maintainer decision on #28889.

From **#58782**: no findings map to our classes. Two notable items: (a) connect-UX gap when the CLI is
missing/not logged in (probe status set in background but not shown in the first view) — review
[5708415268](https://github.com/anomalyco/opencode/pull/58782#pullrequestreview-5708415268), acknowledged as "not blocking"; (b) stale-CLI
version handling moved from connect-time to first-turn with a user-directed error — review
[5708806459](https://github.com/anomalyco/opencode/pull/58782#pullrequestreview-5708806459), resolved. Neither is about lifecycle, permissions
or recovery.

## 4. Reusable ACP client on dev?

**No.** VERIFIED-SOURCE (grep across `packages/*` at `origin/dev`):
- `packages/cli/src/acp/*` (`service.ts`, `connection.ts`, `sessions.ts`, `permission.ts`, `child.ts`, …) is
  the **server** side: OpenCode as the ACP *agent* driven by an editor (`opencode acp`,
  `packages/cli/src/commands/commands.ts:123`, `handlers/acp.ts:24`). `connection.ts` implements
  agent-side callbacks (`sessionUpdate`, `requestPermission` handler interface for the client's requests).
- `@agentclientprotocol/sdk@1.6.0` is a dependency of `packages/cli` only (`packages/cli/package.json:29`);
  nothing in `packages/core` imports it on dev.
- `ClientSideConnection` (the ACP client class) appears nowhere on dev; the only client-side ACP code in the
  repo is `antigravity/antigravity/acp-client.ts` on the **unmerged** PR #65489 — provider-local, not generic.
- There is no generic "external agent as provider" abstraction on dev; built-in providers are concrete
  `PluginInternal` classes. The closest public seam is the `aisdk` hook + `provider.transform` in the public
  plugin API (see §2), which lets a plugin supply its own `LanguageModelV3`.

## 5. Issues #65867 and #66354

**#65867 — "[FEATURE]: Mistral ACP integration"** (OPEN; author EtheriousNight; labels
`type/feature`, `area/providers`, `version/v2`): Mistral is closing the open Vibe CLI key so it "could be
used for anything on its api" and restricting it to the Vibe CLI or ACP; the author wants to keep using
OpenCode instead of the Vibe CLI; links the Reddit announcement.
VERIFIED-SOURCE ([issue](https://github.com/anomalyco/opencode/issues/65867)).
Maintainer response (opencodejr[bot], [issuecomment-7108931849](https://github.com/anomalyco/opencode/issues/65867#issuecomment-7108931849)):
"a Mistral provider that runs `vibe` over ACP (Agent Client Protocol), so you can keep using OpenCode
instead of the Vibe CLI. Maintainers will consider it. I can't say whether or when it will happen." Cites
#65419 / #65489 / #28889 and notes #65489 "asks whether OpenCode should instead have a general 'any ACP
agent as a provider' option, which would also cover Mistral Vibe." No linked PR. VERIFIED-REVIEW.

**#66354 — "[FEATURE]: ACP client mode — drive external ACP agents from OpenCode"** (OPEN; author
simbilim; labels `type/feature`, `area/ide-acp`, `version/v2`): OpenCode implements the ACP agent side
today (`opencode acp`); this requests the client side — a configured agent type `acp` that launches e.g.
`agy acp` or `codex-acp` over stdio, maps protocol events to the session UI, surfaces the child's
permission requests through OpenCode's permission flow, keeps history/diff in the native UI. Re-file of
#28991 and #51646 (both auto-closed). VERIFIED-SOURCE ([issue](https://github.com/anomalyco/opencode/issues/66354)).
Maintainer response (opencodejr[bot], [issuecomment-7161248648](https://github.com/anomalyco/opencode/issues/66354#issuecomment-7161248648)):
"The maintainers will consider it. Nothing is decided yet." Notes older ACP-client asks #5182, #24038,
#18106, #35550 — all closed without being implemented. No linked PR. VERIFIED-REVIEW.

## 6. CONTRIBUTING.md (dev) — rules relevant to proposing a provider / ACP integration / Plugin API change

From `CONTRIBUTING.md` at `origin/dev` (all VERIFIED-SOURCE quotes):

- **Design review before implementation for core features**: "UI and core product features require design
  review before implementation. If you are unsure whether a change fits, ask a maintainer or choose an
  issue labeled `help wanted`…" and "PRs that ignore these guardrails will likely be closed."
- **Issue-first for features**: "Before implementing new functionality, open a feature request describing
  the problem, why it belongs in OpenCode, and your proposed approach if you have one. Wait for design
  approval before opening the implementation PR."
- **Adding providers normally requires no core change**: "New providers should rarely require OpenCode
  changes. Add the provider to [models.dev](https://github.com/anomalyco/models.dev) first." — a
  runtime-over-ACP provider is exactly the exception to this rule (see §7).
- **PR size / focus**: "Keep PRs small and focused." … "Long, AI-generated PR descriptions and issues may
  be ignored. Write a short explanation in your own words. If the change cannot be explained briefly, the
  PR may be too large."
- **AI-generated contribution policy**: automated checks "flag missing templates, placeholder text,
  AI-generated walls of text, and missing meaningful content. You have two hours to correct a flagged
  issue before it closes automatically." (plus the "Keep It Brief" rule above).
- **Tests/verification**: "Run typechecks, and tests where defined, from the affected package rather than
  the repository root"; after changing the public Protocol or Server `HttpApi`, "run `bun run generate`
  from `packages/client`; never edit generated client files directly." Also: "Bug fixes, chores, and tests
  must reference an existing issue"; base branches on `dev`.

## 7. Maintainer signals

- **Every substantive review is by `opencodejr[bot]`** (PR reviews + review comments + issue replies carry
  the `opencode-github-bot:reply` footer). It behaves as a rigorous automated reviewer: runs the tests,
  checks public-API compatibility, and escalates decisions ("Still open: a maintainer needs to decide on
  #28889 whether driving `agy acp` is acceptable"). VERIFIED-REVIEW.
- **Vendor-CLI-over-ACP providers are gated on vendor permission, not rejected outright.** AKOrojo's inline
  comment on #65489: "Launching unmodified `agy acp` interactively is permitted only in a thin client where
  Antigravity is the agent … Wrapping `agy acp` inside an outer third-party coding agent harness … is not
  permitted on `oauth-personal` … Maintainer would need to get Google permission like it is done with
  claude sdk." [#discussion_r4655736486](https://github.com/anomalyco/opencode/pull/65489#discussion_r4655736486). #28889 was closed as
  NOT_PLANNED. VERIFIED-REVIEW.
- **Stated preference for built-in native providers over public plugins**: both implementations are in-core
  internal plugins; the Claude Agent one merged after a clean public-API review (all additions, backwards
  compatible). No maintainer statement prefers plugins for agent-runtime providers. INFERENCE from the
  record; the general "any ACP agent as provider" question is explicitly undecided (both issue replies:
  "The maintainers will consider it. Nothing is decided yet."). VERIFIED-REVIEW for the quotes.
- **A general ACP-client mode is on the table but undecayed**: #66354 open with `area/ide-acp`; older client
  asks (#5182, #24038, #18106, #35550) were closed without implementation. Community pressure exists
  ("@thdxr uh merge pls", [issuecomment-7231076535](https://github.com/anomalyco/opencode/issues/65489#issuecomment-7231076535)).
  VERIFIED-REVIEW.

---

## Implications for a Vibe integration

**Facts** (directly evidenced above):
1. OpenCode has no reusable ACP client on dev; the only in-repo ACP client code sits in the unmerged
   #65489 and is provider-local. A Vibe provider would bring its own ACP client (as #65489 does with
   `@agentclientprotocol/sdk`'s `ClientSideConnection`).
2. A public plugin on dev can already register a custom `LanguageModelV3` provider (`aisdk` hook +
   `provider.transform`/`reload`), use `permission.assert`, `session.hook` (`model.request`, `retry`,
   `context`), `event.subscribe` (`session.deleted`), and `storage`. This covers most of a Vibe provider's
   integration surface without touching core.
3. Internal-only pieces remain: in-core registration, `Environment`/`Location`/`Bus`/`Credential` services,
   and session-runner touchpoints (#58782 modified `session/model-request.ts`, `session/compaction.ts`,
   `session/context.ts`) — e.g. the retry-suppression hook we also need is available publicly (`retry` hook),
   but the parked-tool plumbing is in-core (`session/runner/publish-llm-event.ts` fencing).
4. #58782's design validates our shape: host-executed tools over an in-process MCP bridge with parked
   calls, isolation env for the child CLI, no agent-side permission prompts, resume from a persisted
   session record, idle-timeout teardown, and a short handover window on plugin reload.
5. #65489's review trail is a checklist of our own pain classes: duplicate tool-call fencing at
   `publish-llm-event.ts`, one-runtime-session-per-OpenCode-session, lazy spawn + finalizer close + restart
   on child death, refuse-by-default permission handling that must be wired to OpenCode's rules, and
   finish-reason mapping for cancelled turns.
6. Policy gate: wrapping a vendor's ACP runtime inside OpenCode's harness is exactly the construction the
   Antigravity thread flags as needing vendor permission (`oauth-personal` terms). Issue #65867 shows
   Mistral's Vibe-key restriction is already on the maintainers' radar with a possible "Mistral provider
   that runs `vibe` over ACP".
7. Contribution path is strict: issue-first, design approval, small focused PRs, brief non-AI-sounding
   descriptions, tests per package, `dev` base.

**Inference** (our judgment, not upstream statements):
- A plugin-only Vibe provider is feasible on the public API, but the review history suggests such
  providers are expected to live in-core as internal plugins; expect the "any ACP agent as provider"
  question (#66354) to be the natural vehicle — a generic ACP client provider would cover Vibe with zero
  Mistral-specific core code and would let OpenCode own permissions, lifecycle and recovery once.
- If we stay plugin-side, we must implement, at plugin level: per-session fencing ourselves (OpenCode's
  runner will abort on duplicate ids), durable journals for lost MCP calls (neither PR has one), Windows
  tree cleanup (neither PR handles it; we would need job-object/taskkill work), and redacted diagnostics
  (neither PR logs much — the bar is low, so adding a redacting logger is a differentiator, not a burden).
- The permission story differs sharply between the two routes: host-executed tools (Claude-style) inherit
  OpenCode's permission UI for free; agent-executed tools (Antigravity/Vibe-style) can only be checked
  programmatically via `permission.assert`, and whatever the agent does without asking bypasses OpenCode's
  rules — a limitation the reviewer explicitly left open. Since we reject all permission requests, our
  `vibe-acp` runtime effectively re-creates the "refused" mode #65489 initially shipped; expect reviewers
  to demand the `assert`-based wiring instead.
- Timing: #65489 unmerged and gated on a vendor-permission decision, and both ACP issues are explicitly
  undecided — proposing a general ACP-agent provider now would meet an open design question we can help
  settle, but the "needs:compliance" label on #58782 signals vendor-permission questions are treated as
  first-class merge gates.
