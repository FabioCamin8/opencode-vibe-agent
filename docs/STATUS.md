# Project status (handoff record)

Mission: native Mistral Vibe provider plugin for OpenCode V2 via official Vibe ACP runtime.

## Environment (observed 2026-11-28)
- OpenCode v2.4.2 (`~/.bun/bin/opencode`), config `~/.config/opencode/opencode.json` (V2 schema: `plugins`, `permissions`, `providers`).
- Oh My OpenCode Slim 2.2.18 (`~/.cache/opencode/packages/oh-my-opencode-slim`), active preset `claude-openai-mistral` in `~/.config/opencode/oh-my-opencode-slim.json`.
- Mistral Vibe 3.1.4: `C:\Users\User\.t3\tools\mistral-vibe\3.1.4\windows-x86_64\vibe-acp.exe` (installed by T3 ACP registry; `vibe` not on PATH). Config `~/.vibe/config.toml`.
- Existing `mistral/` provider in OpenCode = Mistral API (separate allowance), not Vibe.
- Node 22.23.2, Bun 1.3.14.

## Phase
1. Research — in progress (docs/research/).

## Research delegates (launched 2026-11-28, Vibe zai-glm-5-3-flash per ORCHESTRATION.md rows 3/4)
- A: OpenCode V2 provider API + native claude-agent -> docs/research/A-opencode-v2-provider-api.md
- B: Vibe ACP runtime 3.1.4 -> docs/research/B-vibe-acp-runtime.md
- C: Pi bridge / Claude ACP bridge / T3 Vibe -> docs/research/C-existing-integrations.md
- D: Mistral policy & allowance -> docs/research/D-mistral-policy-allowance.md
- E: OMO Slim 2.2.18 + Windows lifecycle -> docs/research/E-omo-slim-and-windows.md
Upstream clones go to `.upstream/` (gitignored, untrusted).

## Fix round 1 after the implementation review (2026-11-28)

The independent review of `babe111` returned NO-GO with three blockers (B1 wire field, B2 interactive approval,
B3 billing), three majors (M4 marker, M5 binding, M6 Windows teardown) and two minors (M7 canonicalisation, W10
dead code). All eight are addressed inside the approved architecture: no new dependency, no flag, no dormant mode,
no general permission engine, no architecture change.

### Per finding

**B1 — wire field mismatch. FIXED.** Vibe 3.1.4 serialises tool input through `ProtocolModel`
(`alias_generator=to_camel`, `serialize_by_alias=True`, `extra="forbid"`;
`.upstream/mistral-vibe/vibe/app_server/_model.py:9-16`), so the wire carries `filePath`, never `file_path`. The
observed payloads are `poc/logs/n2-acp.log:22` (`read_file`), `:28` (`write_file`) and `:34` (`edit`).
`src/acp/permission.ts:82` now holds the pinned field list per tool and `src/acp/permission.ts:105` decodes it: a
`read_file` needs `filePath` plus integer-or-null `offset`/`limit`, a `write_file` needs `filePath` and string
`content`, an `edit` needs `filePath`, `oldString`, `newString` and boolean-or-absent `replaceAll`. Any key outside
that list — the batch `changes` form included — any wrong type, and any non-object input is refused
(`src/acp/permission.ts:252`). Tests: `test/permission.test.ts` "the wire input" (5) and "an unknown wire shape"
(5), built from the recorded `tool_call`/`tool_call_update` plus the id-only `session/request_permission`;
`test/turn.test.ts` "an allowed ask reaches OpenCode with the turn's own binding" and "an outside target asks for
the directory first, then the action, in one turn"; `test/fake/agent.ts` now emits the camelCase payloads
everywhere.

**B2 — interactive-approval hold. FIXED with the SPEC's documented fallback; no non-prompting evaluation exists.**
The public API of `@opencode/plugin` 2.4.2 offers `ctx.permission.assert` (`dist/effect/permission.d.ts`: "Evaluates
the session's permission rules and, when approval is required, prompts the user and waits for the reply"),
`ctx.permission.hook("evaluate", …)` (`PermissionEvaluation` with a mutable `effect` and `message`), and
`list`/`get`/`reply`. `PermissionApi` (`@opencode/client/dist/effect/api/api.d.ts:2365`) has `request.list`,
`saved.list|update|remove`, `create`, `list`, `get`, `reply` — there is no `evaluate`/`check` operation, no
headless option on `assert`, and the hook is not a query: it fires only as part of a real evaluation. So the fix
uses two public surfaces and writes no evaluator:
- `ctx.agent.get({agentID, location})` returns `Agent.Info`, whose `permissions` is the host's own resolved rule
  list (`{action, resource, effect}`). At ingress, an `ask` effect for `read`, `edit` or `external_directory`
  refuses the request before the launcher (`src/plugin.ts:310`, called from `src/plugin.ts:260`). Effects only: no
  resource matching, no decision.
- `ctx.permission.hook("evaluate", …)` (`src/plugin.ts:102`) rewrites an `ask` to a documented `deny` for this
  plugin's own requests (metadata `provider: "vibe-agent"`) and leaves every other evaluation untouched, so a host
  that reaches an approval anyway publishes no prompt.
Both paths carry the same text: `interactive approval is not supported in v0.1.0; set an allow or deny rule for
read, edit and external_directory` (`src/plugin.ts:46`). The cancellation gap is closed: the whole check chain is
one turn-owned fiber (`src/acp/permission.ts:297`) and the fence joins the interrupt, so the finalizer runs on every
exit (`src/acp/turn.ts:719`). Tests: `test/plugin.test.ts` "the interactive-approval refusal (B2)" (4), "the
model's ingress > a refused interactive approval never reaches a child or a prompt"; `test/permission.test.ts` "the
whole chain is one fiber, and a fence interrupts it once"; `test/teardown.test.ts` "an aborted turn joins the
assertion fiber it interrupts". README support matrix and permission section updated.

**B3 — billing gate. FIXED.** The account read reports `status`, `plan {kind, name, title}` and `apiKey`
(`.upstream/mistral-vibe/vibe/app_server/models.py:92-95`, `:103-107`, `:126-136`). Reading of the pinned source:
- only `AccountPlanKind.CHAT` is a subscription allowance — `_account.py:369` "Only a Vibe key's chat plan is the
  one billing describes", and only for `CHAT` is billing actually read (`reads = await _settled(billing) if
  plan.kind is AccountPlanKind.CHAT else BillingRead()`); `_CHAT_PLAN_TITLES` (`_account.py:74-79`) names the
  subscription tiers Free/Pro/Student/Team;
- `MISTRAL_CODE` is a *credential* scope, not a subscription: `_KEY_SCOPES` (`_account.py:82-85`) maps
  `API → "workspace"`, `CHAT → "vibe"`, `MISTRAL_CODE → "codestral"`, i.e. an API key for another product line.
  It is refused with the API plan;
- the official sign-in is `apiKey` absent: `_api_key` (`_account.py:471-478`) is documented as "the API key the
  account view previews; `None` for a user token" and returns `None` unless `snapshot.kind == "api_key"`.
`src/acp/turn.ts:508` therefore requires `status === "ready"` (already), `plan.kind === "chat"` and no `apiKey`, and
refuses `api`, `mistral_code`, an unknown kind, a missing plan and an API-key credential, with `vibe --setup` as
the action. It runs after the final `model`/`thinking`/`mode` selection and before `session/prompt`
(`src/acp/turn.ts` start and utility paths), so the vendor's own report decides; nothing falls back to the API.
Tests: `test/managed.test.ts` "the allowance gate (B3)" (7: chat admitted, API refused, Mistral Code refused,
API-key credential refused, missing plan refused, unknown kind refused, refusal after model selection and before any
prompt) and "the admitted case".

**M4 — admission marker. FIXED.** The marker is `{turnID, count, hash}` where `hash` is SHA-256 over
`JSON.stringify` of the structured blocks (`src/acp/turn.ts:140`); no user text is stored (`src/model/prompt.ts:33`
exposes the blocks). Admission requires the same `count` blocks plus an appended block that opens a user turn
(`src/acp/turn.ts:167`), so a genuinely appended message with the previous message's exact text is admitted, and a
retry, an appended assistant-only history and a rewritten history are all refused. A refusal never removes the
marker (`src/acp/turn.ts:276`); it is cleared only after the prompt returned *and* the teardown was confirmed
(`src/acp/turn.ts` start). Tests: `test/admission.test.ts` "the rule" (9) and "in a turn" (7); the marker shape
test asserts no user text is stored.

**M5 — binding. FIXED.** `TurnBinding {sessionID, provider, kind, agent, location}` (`src/acp/turn.ts:51`) is built
once per `model.request`, validated at ingress, and carried by value into the turn (`RunInput.binding`) and its
permission requests (`src/acp/turn.ts` permission). A later request replaces the map entry and cannot mutate a
running turn's object. Workspace identity must be known on both sides and equal, otherwise the request is refused
before launch (`src/plugin.ts:260-284`); the directory is canonicalised into the binding. Tests:
`test/plugin.test.ts` "a bound session pins session, provider, kind, agent and canonical location", "a later request
replaces the map entry, never an earlier binding object", "a half-known workspace identity is ambiguous, and
refused on either side", "another workspace is refused", "a binding that disagrees with the request is refused".

**M6 — Windows teardown. FIXED.** `stop` is single-flight per child (`src/runtime/process.ts:273`); the job handle
is closed once `ActiveProcesses` is confirmed zero (`src/runtime/process.ts:239`); an unconfirmed teardown keeps the
handle open, relies on `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (set at `src/runtime/job.ts:111`; verified, see
`src/runtime/job.ts:35`) and is propagated to the turn as an error instead of being discarded, with the marker
retained (`src/acp/turn.ts` start/teardown). A deleted session or a dispose fences queued and starting turns
(`src/acp/turn.ts:249`) and utility turns now have live records that the same fence reaches
(`src/acp/turn.ts:197`, `:221`, `:231`). An unconfirmed teardown stays retryable rather than being joined forever.
Tests: `test/process.test.ts` "one teardown per child" (3), `test/teardown.test.ts` "the fence" (4) and "the Windows
job handle" (2). README notes that the spawn-to-job-assignment interval remains a W7 live qualification item.

**M7 — canonicalisation. FIXED.** `lstat` classifies the leaf first (`src/acp/permission.ts:176`): `absent`,
`link` (symbolic link or junction/reparse point), `present`, or `unreadable`. A link at the target, a dangling link,
an unreadable target and a missing/unresolvable parent are refused instead of falling back to the parent
(`src/acp/permission.ts:199`); only a truly absent leaf is canonicalised through its parent. Tests:
`test/permission.test.ts` "links and reparse points": a symlink refused, a dangling symlink refused (both skipped on
this account, which cannot create symlinks), and a **junction** refused, which runs on Windows without privilege.

**W10 — minors. FIXED.** `AcpClient.ended` and `AcpClient.pid` were unused in production and are removed
(`src/acp/client.ts`); the test-only `catalog.ids` and `config.SHELL_ROUTES` exports are gone (the tests build their
own lists), and `hashBlocks`/`ASSERTED_ACTIONS`/`approvalRefusal` stay module-private. Every remaining export is
either used across modules or is a module's public contract, so the earlier STATUS claim is now true. `poc/` N1–N3
harnesses are untouched (research evidence).

### Verification

- `bun test`: 161 pass, 3 platform skips, 0 fail (was 125 / 2). `bunx tsc --noEmit`: clean.
- Metrics, same counting as phase 1 (every line of every `.ts` file, comments included):
  | | after phase 1 | after fix round 1 |
  | --- | --- | --- |
  | production | 3,216 LOC / 14 files | 3,539 LOC / 14 files |
  | tests | 2,402 LOC / 15 files | 3,148 LOC / 17 files |
  | runtime deps | 4 | 4 (`@agentclientprotocol/sdk`, `@ai-sdk/provider`, `@opencode/plugin`, `effect`) |
  | dev deps | 2 | 2 (`@types/bun`, `@types/node`) |
- No dependency, flag, option or mode was added. Nothing was published, no `vibe-acp`, OpenCode or model was run,
  `~/.vibe`, the T3 state and `~/.t3/ORCHESTRATION.md` were not touched, and no credential is in any file.
- Live gates W1–W8 are still unrun: the packaged-host assertions (including the W6 interactive-approval proof and
  the W7 spawn-to-assignment trace) remain prerequisites for enabling anything beyond allow/deny.

## Next action
SPEC.md v0.1 + PLAN.md drafted (2026-11-28). Waiting for research C (reuse), then fold C into SPEC §16/§3 and run checkpoint-1 reviews (Codex gpt-6.2-sol medium + Claude opus-5-5 medium).

## Policy facts (orchestrator-verified 2026-11-28 via TinyFish fetch of the r/MistralAI "Official / Mistral Team" post, published 2026-11-23)
- From billing cycle starting **2026-12-01**, usage via non-Mistral products/harnesses counts toward the API allowance, not the Vibe allowance.
- Same post: "The use of Mistral harnesses via ACP with third-party tools is accepted." -> our design (official vibe-acp hosted by OpenCode over ACP) matches the accepted path literally.
- Consequences for this project:
  1. Never send the Vibe key directly to api.mistral.ai; never spoof `metadata.call_source` or ACP clientInfo. Identify honestly as our plugin.
  2. ~~Allowance tests before 2026-12-01 do not prove post-change behavior.~~ SUPERSEDED by owner statement below: the owner's account is a "new" account already operating under the post-change rules (non-Mistral-product usage already bills the API allowance). Tests on this account are therefore valid evidence for post-2026-12-01 behavior now.
  3. Open policy question for owner/Mistral: does "Mistral harness via ACP" still cover a configuration where Vibe's native tools are disabled and all tools come from the host via MCP? (Research B must determine what vibe-acp reports upstream, e.g. whether ACP clientInfo is forwarded.)
- [VERIFIED-SOURCE @ mistral-vibe v3.1.4 e76235b] Vibe itself stamps every LLM request with telemetry metadata built from a LaunchContext (`vibe/core/telemetry/build_metadata.py:54-94`): `agent_entrypoint` ("acp" for ACP, `vibe/acp/agent.py:~705`), `client_name`/`client_version` taken from the ACP `initialize` clientInfo (`vibe/acp/agent.py:686-705`, fallback name "vibe_acp_client"). So Mistral can see that a request came via ACP and from which client. Decision: we send honest clientInfo (our plugin's name/version) and never alter it to mimic an official client.

## Delegate incidents
- C attempt 1: model emitted garbage reasoning and ended with no output (transient model failure). Relaunched unchanged.
- C attempt 2: failed with "Rate limit exceeded for mistral (model: zai-glm-5-3-flash)" after cloning all three repos (.upstream/pi-mistral-bridge, opencode-claude-code-acpbridge, t3code). 4-5 concurrent Vibe children were running. Plan: relaunch C once another Vibe child finishes (retry after a 429 is allowed; same model, no substitution).
- Owner statement (2026-11-28): the account's API allowance is already exhausted; T3 Code's Vibe ACP sessions therefore draw on the Vibe allowance today. So the C-attempt-2 "Rate limit exceeded" is a Vibe-side rate limit (likely RPM/concurrency), not allowance exhaustion.
- Owner statement (2026-11-28): the account is a "new" account that already has the post-2026-12-01 attribution rules (usage outside Mistral products already counts toward the API allowance). So this account represents every account after 2026-12-01.
- Evidence (owner-reported, not yet independently observed by us): T3 Code (a third-party ACP client hosting vibe-acp) keeps working while api_budget is exhausted => ACP-hosted Vibe traffic from a third-party client bills vibe_budget under the new rules.
- Verification design: api_budget is at 100%, so any request through our plugin that succeeds must be billed to vibe_budget (otherwise 402/2303). Valid now, no need to wait for 2026-12-01. Still to observe ourselves: (a) vibe_budget utilization delta via the official billing view around a minimal PoC request; (b) that this still holds when Vibe's native tools are disabled and all tools come from OpenCode via MCP (the residual policy question).

## Owner authorization: live OpenCode/OMO testing (2026-11-28)
See docs/CONFIG-CHANGES.md (baseline hashes, change log, rollback). Acceptance targets added by owner: dedicated OMO
test preset using DeepSeek V4.1 Flash and GLM 5.3 Flash via the new provider across roles and only-supported
reasoning efforts; both as subagents and as orchestrators in dedicated test sessions; mixed-model and concurrent
delegation (different models/efforts and same model different efforts); session + worktree isolation; background
delegation; switching Vibe <-> non-Vibe agents; real implementation tasks. Must prove requests go through OUR provider
+ official vibe-acp (not the `mistral/` API provider with same model names). Must prove per-session model/effort changes
don't leak to other sessions or ~/.vibe/config.toml. Models must NOT be hardcoded in the plugin.

## Research A done (OpenCode v2.4.2 @ fc31a485, MIT)
- Orchestrator spot-check: `packages/core/src/plugin/provider/claude-agent/index.ts` is itself a plugin built with `define` from `@opencode/plugin/effect/plugin` and registered via ctx hooks (provider, aisdk, session hooks, instructions, integration). So the native provider shape is reproducible by an external plugin; only `Environment.Service` (remote check) and the `PluginInternal.InternalPlugin` type are internal.
- SDK: `@opencode/plugin@2.4.2` (NOT `@opencode-ai/plugin@1.15.13`, which is V1). Model = AI SDK LanguageModelV3 (`@ai-sdk/provider@3.0.8`). Request kinds via `ctx.session.hook("model.request")`.

## Research E done (OMO Slim 2.2.18; Windows lifecycle)
- OMO: no provider allowlist; `variant` copied verbatim and OpenCode core rejects unknown variant ids (`VariantUnavailableError`, core model-resolver.ts:168). => each model's `variants` must be exactly the thinking levels Vibe advertises for it (never invented); the test preset may only use those.
- Plugins run in-process in OpenCode's Bun runtime and are re-imported on change => keep vibe-acp children in a module-level registry and kill them on dispose/reload; reuse OpenCode's Windows pattern (no shell, windowsHide, taskkill /T /F tree kill, stdin EOF => child exit).

## Research B done (mistral-vibe v3.1.4 @ e76235b2, Apache-2.0) + orchestrator verification
- [VERIFIED-SOURCE, orchestrator] ACP `set_config_option` model/thinking -> `resources.config.write_model` -> app-server `config/model/write` WITHOUT `session_only` (vibe/acp/agent.py:1085-1120; vibe/app_server/_runtime_resources.py:131-186). It persists the user's default in `$VIBE_HOME/config.toml`. T3 Code uses this path (explains ~/.vibe/config.toml.bak-* churn). => Calling it against the user's ~/.vibe would violate "do not change global Vibe config" and leak between sessions.
- [VERIFIED-SOURCE] `VIBE_HOME` env var relocates all Vibe state (vibe/utils/vibe_home.py:10-13). `VIBE_*` env vars form a read-only EnvironmentLayer (vibe/core/config/layers/environment.py, prefix VIBE_, nested `__`).
- [VERIFIED-SOURCE + observed] Credential lives in OS keyring service `ai.mistral.vibe` (vibe/utils/keyring.py:21); no ~/.vibe/.env exists. Keyring lookup is independent of VIBE_HOME.
- DECISION (pending PoC confirmation): run vibe-acp with a plugin-owned VIBE_HOME (e.g. %LOCALAPPDATA%\opencode-vibe-provider\vibe-home) holding a generated config.toml (native tools restricted, no user MCP servers). Official runtime still authenticates via the keyring; no token is read or copied by us. Model/effort writes then land only in our home; we set model+thinking explicitly on every session before each turn so persisted defaults cannot leak between sessions. User ~/.vibe stays untouched (hash-verified).
- Other B facts: native tool filtering via enabled_tools/disabled_tools (disabled tools are not published to the model); host MCP servers via session/new get tool_timeout_sec default 60s (no per-server timeout in ACP) -> long host tools would time out => PoC must test; no system-prompt override over ACP; usage: PromptResponse.usage cumulative + usage_update _meta; stdin EOF -> clean exit.

## BLOCKER B1 (2026-11-28): Vibe 3.1.4 caps every host (MCP) tool call at 60 s — see docs/POC.md P3
Affects mission requirements: long-running tool, OpenCode permission prompts, OMO delegation (task), park-and-resume in general.
Implementation of the ACP+MCP provider is PAUSED beyond PoC until resolved. Steps taken per mission §11: reproduced live; source-confirmed (programmatic-only MCP exposure + hardcoded 60 s program budget). Next: independent challenge of diagnosis (gpt-6.2-sol medium + opus-5-5 medium) and feasibility research of the official app-server client-tools path (600 s, tools/cancel, callId correlation) — then owner decision.

## Council review of B1 (claude-opus-5-5 medium) — DONE 2026-11-28
- Verdict: B1 diagnosis correct. Recommends (a) document the 60 s host-tool limit now + (e) upstream issue; rejects (b) deferred-result emulation and (d) ACP fs/terminal re-routing; (c) app-server only if research F shows client tools can be `direct` or run outside the program budget.
- Extra risks raised: host tool calls are effects inside `run_typescript` programs (parking mid-program, 60 s clock keeps running, replay on resume is hard); one process per session vs Vibe rate limits; double permission prompts (Vibe tool_modes must auto-approve bridge tools so OpenCode stays the only gate); SPEC §7 `tool_timeout_sec` claim is wrong (the program budget wins).
- [VERIFIED-SOURCE, orchestrator] App-server client tools are programmatic too: `ClientToolDefinitionParams` has no model_access field (vibe/app_server/_connection_protocol.py:53-58); `_runtime.py` ~1240-1260 builds `ClientToolDefinition` without it and requires a declared Agent Plugin, with no changes allowed while sessions are active; dataclass default `model_access="programmatic"` (vibe/app_server/_client_provided_tools.py:81). => option (c) most likely hits the same 60 s budget.

## Oracle review (codex gpt-6.2-sol medium) — DONE 2026-11-28 -> docs/reviews/2026-11-28-oracle-spec-b1.md
- B1 confirmed; app-server documented client tools inherit it; agent socket is hidden/experimental/Unix-only. Recommends (e) upstream issue with implementation paused; (a) acceptable only as a restricted PoC.
- SPEC corrections required: batch boundary + stable invocation id before parallel/non-idempotent tools (Vibe reconnect retry); system_prompt_id template fallback; disable Vibe subagents/background processes/project-context explicitly; helper kinds in disposable state; Windows cleanup bound to plugin disposal; usage per session generation.

## Research F done -> docs/research/F-vibe-app-server.md
- VERDICT NO for out-of-process app-server: JSON-RPC client tools have no modelAccess (extra=forbid) -> always programmatic -> same 60 s budget. `direct` only via in-process Python embedding or hidden experimental Unix-only agent socket. T3 distro ships only vibe-acp.exe (no vibe-app-server.exe). T3 PR #31881 does not solve >60 s either.
- All three independent sources (Council, Oracle, F) converge: B1 has no compliant in-scope workaround in Vibe 3.1.4.

## Escalated to owner (2026-11-28): B1 decision pending
## Owner-requested architecture investigation (2026-11-28) — DONE, awaiting owner decision
- Research G (T3 ACP), H (OMO background + OpenCode runtime), I (native tools + upstream), PoC N1–N3, docs/ARCHITECTURE-OPTIONS.md.
- Oracle review 2 (gpt-6.2-sol medium) -> docs/reviews/2026-11-28-oracle-architecture-options.md: recommends **A (MCP-only) with documented limits**; B disqualified at the proposed permission fidelity (OpenCode `shell` per-command parsing cannot be reproduced without a second policy interpretation); C violates ownership.
- Key fact: OpenCode V2 `subagent` is always background + wake, so delegation is unaffected by B1 in every option.
- Production implementation remains PAUSED pending owner decision. Upstream issue draft v2 not published.

## Owner decision (2026-11-28): architecture A approved
- MCP-only; OpenCode is the authoritative execution, permission and session-lifecycle owner. No hybrid, no T3-style native execution, no OMO change, no separate delegation mechanism.
- All four release conditions of Oracle review 2 are mandatory (SPEC §17): native execution denied at call time incl. project overrides; OpenCode's committed result authoritative after a Vibe timeout; a timeout is never proof of non-execution; invocation identity separates repeated calls from transport replay (never dedupe by name+args); ambiguous recovery fails closed; cancellation and late approvals keep OpenCode semantics.
- Document the cumulative 60 s limit and the required use of OpenCode's managed background shell for long commands.
- Upstream issue published (owner-approved after 3 corrections): https://github.com/mistralai/mistral-vibe/issues/1692
- Testing: deterministic/mocked wherever sufficient; live Vibe only for final integration gates. Preserve global Vibe config, T3 sessions, unrelated worktrees. Stop for external acceptance before release.

## Progress since architecture A (2026-11-28)
- SPEC v0.3, implementation, Oracle review 4, Paladin, fix round 1, re-check 1, fix round 2, G5 live diagnostic (docs/gates/G5.md: native tools refused at call time on the attempted paths), re-check 2 (3 blockers, 4 majors, 2 minors; docs/reviews/2026-11-28-oracle-recheck-2.md). Fix round 3 running.

## Owner decisions (2026-11-28, after re-check 2)
1. Supported scope of the experimental version: local, non-organisation-managed deployments only. Never bypass local permissions or organisation-enforced policy; where an applicable policy is detected and cannot be respected, fail closed. No claim of support for managed deployments.
2. R8 conditionally approved: Vibe-internal `run_typescript`, `search_tool_functions`, `self.sleep` may stay; no reimplementation in OpenCode. Condition: verify they cannot independently perform external side effects or bypass the approved permission and tool-execution boundaries. Does not waive permission, workspace-isolation or account-compliance requirements.
3. G6 stays a supervised diagnostic, not acceptance. G7 stays subject to closing the material blockers.
4. Finish fix round 3, then its GPT-6.2 Sol Medium re-check, then **stop hardening** and do an architecture reassessment (standalone plugin vs native OpenCode integration), compared against anomalyco/opencode PR #58782 (native Claude Agent provider, merged) and PR #65489 (ACP-backed Antigravity provider), issues #65867, #66354 and CONTRIBUTING.md. GPT-6.2 Sol Medium challenges the architecture independently. Prepare an upstream comment draft for owner review. Do not publish anything, do not fork, do not rewrite, do not build a general ACP framework.

5. Owner addition (2026-11-28): include hmoc-steward-acp, pi-acp-provider, pi-antigravity-acp-provider, ant-bridge, @juanbenjumea/pi-vibe-acp (priority: its 3.1.5 report that ACP fs/terminal client capabilities are ignored by Vibe's native executor, and its reported Mistral support confirmation of 2026-11-25 about ACP allowance eligibility) and the OMO Slim acp-agents doc. Compare actual implementations, not feature lists. No package installs, no new dependencies, no architecture change or new implementation round because of them. Our own N1 (docs/POC.md:54-61, 3.1.4) already observed no fs/terminal callbacks; research W reconciles that with research B's source claim.

6. Owner scope reassessment (2026-11-28): evaluate a thin "Vibe Worker Provider" (T3-like) as a *replacement*, not an extra mode: Vibe keeps its native agent loop and native tools under explicit, verified permission boundaries. Primary use case is an OpenCode/OMO Slim orchestrator delegating ordinary implementation, exploration and documentation tasks to independent Vibe ACP sessions. Candidates for removal: the MCP tool bridge, park-and-resume, parallel batch coordination, duplicate tool execution, cross-harness history sync and recovery, automatic recovery of unknown outcomes, and custom logging where unnecessary. Preserve: provider registration and model selection, official auth and allowance, dynamic models and efforts, OMO delegation without a wrapper LLM, independent sessions and worktrees, streaming and usage, cancellation and Windows cleanup, agent instructions, and safe permissions. Deferral candidates: tool parity, recursive delegation, Vibe-backed orchestration, provider switching, synchronized compaction, resume and fork. Never silently bypass OpenCode permissions; unpreservable ones are explicitly unsupported and fail closed. **Do not implement yet**: deliver a recommendation, a removal map and reduced acceptance criteria, reviewed by GPT-6.2 Sol Medium, for owner approval. Research X covers permission mapping.

7. Owner approval (2026-11-28): the reduced Vibe Worker Provider is the v0.1.0 scope (see the Hindsight initiative "Architecture reassessment"). Fix round 3 was cancelled. Its useful process-ownership work is kept (dbb1a14, bdc19c1), and the full bridge implementation is preserved at the local tag `mcp-bridge-final`.
8. Owner requirement for the transition: a **complete cleanup** of obsolete paths, with no flags, disabled modes or dormant infrastructure. Remove obsolete modules, functions, types and exports; unused dependencies and their lockfile entries; config options, defaults, flags and env vars; obsolete error handling, recovery and state; tests, fixtures, mocks and utilities for removed functionality; and outdated docs, examples, scripts and architecture references. Simplify retained components whose complexity served only the removed architecture. Keep research docs, historical decisions and genuinely reusable code. No unrelated refactoring. Afterwards, do a dead-code and dependency review and report before/after production LOC, test LOC, module count and dependencies.
   Baseline at bdc19c1: production 5,048 LOC / 19 files; tests 4,793 LOC / 15 files; runtime deps 4 (@agentclientprotocol/sdk, @ai-sdk/provider, @modelcontextprotocol/sdk, @opencode/plugin); dev deps 2.

9. Worker design: rev. 1 (3037460) Oracle verdict blocker -> rev. 2 (c196825) Oracle re-check **go** for cleanup and worker scaffolding with conditions -> rev. 3 = docs/SPEC.md v0.4 (old SPEC v0.3 in history / tag mcp-bridge-final). Binding: shell disabled in v0.1.0; positive catalogue read_file/write_file/edit; interactive approvals only after the packaged Effect-assert proof; Vibe MCP/skills/hooks/plugins unsupported in v0.1.0. Plan: docs/PLAN.md.

## Phase 1 implemented (2026-11-28): worker provider replaces the bridge
- Code: `src/acp/turn.ts` (one child and one Vibe session per admitted primary turn, fence, teardown, admission marker) and
  `src/acp/permission.ts` (§9.4 correlation, resource forms, interruptible assertion, answer choice) are new.
  `runtime/process.ts` keeps Windows Job Object containment only (verified before the first stdin byte, fail closed) plus
  the POSIX process group; `runtime/home.ts` generates one home per role with the environment policy, the credential
  scrub and the pinned keyring mode; `catalog.ts`, `acp/client.ts`, `model/*` and `plugin.ts` are simplified around it.
- Removed: `src/bridge`, `src/sync`, `src/log.ts`, `src/acp/sessions.ts`, the CIM/PowerShell enumeration, the per-session
  hashed homes, the prompt file and `system_prompt_id`, the generated bridge tool tables, the obsolete constants, the
  bridge/cohort/loss/recovery/log tests, `test/lib/bridge.ts`, the bridge-era PoC harnesses and
  `@modelcontextprotocol/sdk` (with its lockfile entries).
- Tests: `test/` rewritten against a scripted fake Vibe over a real contained child (native tool calls, permission
  requests, duplicates, out-of-order updates, missing terminals, aborts, Job Object fixtures). `bun test`: 125 pass,
  2 platform skips, 0 fail. `bunx tsc --noEmit`: clean.
- Metrics (same measure for before and after: every line of every `.ts` file, comments included):
  | | before (working tip) | before (recorded at bdc19c1) | after |
  | --- | --- | --- | --- |
  | production | 5,411 LOC / 19 files | 5,048 LOC / 19 files | 3,216 LOC / 14 files |
  | tests | 5,118 LOC / 15 files | 4,793 LOC / 15 files | 2,402 LOC / 15 files |
  | runtime deps | 4 | 4 | 4 (`@agentclientprotocol/sdk`, `@ai-sdk/provider`, `@opencode/plugin`, `effect`) |
  The recorded baseline is lower than what the working tip measured; the "after" column uses the working-tip method.
- Dead-code review: `canonicalLocation`, `hasUsage` and the test-only `forget` were deleted; every remaining export is
  either used across modules or is a module's public contract. Dependency review: all four runtime deps are imported;
  no unused package remains.
- Runs: `bun test` and `bunx tsc --noEmit` only. Nothing was published, no `vibe`/`vibe-acp`/model was run, `~/.vibe` and
  the T3 sessions were not touched. Bridge preserved at tag `mcp-bridge-final`.

## Fix round 1 after the implementation review (2026-11-28)

The independent review of `babe111` returned NO-GO with three blockers (B1 wire field, B2 interactive approval,
B3 billing), three majors (M4 marker, M5 binding, M6 Windows teardown) and two minors (M7 canonicalisation, W10
dead code). All eight are addressed inside the approved architecture: no new dependency, no flag, no dormant mode,
no general permission engine, no architecture change.

### Per finding

**B1 — wire field mismatch. FIXED.** Vibe 3.1.4 serialises tool input through `ProtocolModel`
(`alias_generator=to_camel`, `serialize_by_alias=True`, `extra="forbid"`;
`.upstream/mistral-vibe/vibe/app_server/_model.py:9-16`), so the wire carries `filePath`, never `file_path`. The
observed payloads are `poc/logs/n2-acp.log:22` (`read_file`), `:28` (`write_file`) and `:34` (`edit`).
`src/acp/permission.ts:82` now holds the pinned field list per tool and `src/acp/permission.ts:105` decodes it: a
`read_file` needs `filePath` plus integer-or-null `offset`/`limit`, a `write_file` needs `filePath` and string
`content`, an `edit` needs `filePath`, `oldString`, `newString` and boolean-or-absent `replaceAll`. Any key outside
that list — the batch `changes` form included — any wrong type, and any non-object input is refused
(`src/acp/permission.ts:252`). Tests: `test/permission.test.ts` "the wire input" (5) and "an unknown wire shape"
(5), built from the recorded `tool_call`/`tool_call_update` plus the id-only `session/request_permission`;
`test/turn.test.ts` "an allowed ask reaches OpenCode with the turn's own binding" and "an outside target asks for
the directory first, then the action, in one turn"; `test/fake/agent.ts` now emits the camelCase payloads
everywhere.

**B2 — interactive-approval hold. FIXED with the SPEC's documented fallback; no non-prompting evaluation exists.**
The public API of `@opencode/plugin` 2.4.2 offers `ctx.permission.assert` (`dist/effect/permission.d.ts`: "Evaluates
the session's permission rules and, when approval is required, prompts the user and waits for the reply"),
`ctx.permission.hook("evaluate", …)` (`PermissionEvaluation` with a mutable `effect` and `message`), and
`list`/`get`/`reply`. `PermissionApi` (`@opencode/client/dist/effect/api/api.d.ts:2365`) has `request.list`,
`saved.list|update|remove`, `create`, `list`, `get`, `reply` — there is no `evaluate`/`check` operation, no
headless option on `assert`, and the hook is not a query: it fires only as part of a real evaluation. So the fix
uses two public surfaces and writes no evaluator:
- `ctx.agent.get({agentID, location})` returns `Agent.Info`, whose `permissions` is the host's own resolved rule
  list (`{action, resource, effect}`). At ingress, an `ask` effect for `read`, `edit` or `external_directory`
  refuses the request before the launcher (`src/plugin.ts:310`, called from `src/plugin.ts:260`). Effects only: no
  resource matching, no decision.
- `ctx.permission.hook("evaluate", …)` (`src/plugin.ts:102`) rewrites an `ask` to a documented `deny` for this
  plugin's own requests (metadata `provider: "vibe-agent"`) and leaves every other evaluation untouched, so a host
  that reaches an approval anyway publishes no prompt.
Both paths carry the same text: `interactive approval is not supported in v0.1.0; set an allow or deny rule for
read, edit and external_directory` (`src/plugin.ts:46`). The cancellation gap is closed: the whole check chain is
one turn-owned fiber (`src/acp/permission.ts:297`) and the fence joins the interrupt, so the finalizer runs on every
exit (`src/acp/turn.ts:719`). Tests: `test/plugin.test.ts` "the interactive-approval refusal (B2)" (4), "the
model's ingress > a refused interactive approval never reaches a child or a prompt"; `test/permission.test.ts` "the
whole chain is one fiber, and a fence interrupts it once"; `test/teardown.test.ts` "an aborted turn joins the
assertion fiber it interrupts". README support matrix and permission section updated.

**B3 — billing gate. FIXED.** The account read reports `status`, `plan {kind, name, title}` and `apiKey`
(`.upstream/mistral-vibe/vibe/app_server/models.py:92-95`, `:103-107`, `:126-136`). Reading of the pinned source:
- only `AccountPlanKind.CHAT` is a subscription allowance — `_account.py:369` "Only a Vibe key's chat plan is the
  one billing describes", and only for `CHAT` is billing actually read (`reads = await _settled(billing) if
  plan.kind is AccountPlanKind.CHAT else BillingRead()`); `_CHAT_PLAN_TITLES` (`_account.py:74-79`) names the
  subscription tiers Free/Pro/Student/Team;
- `MISTRAL_CODE` is a *credential* scope, not a subscription: `_KEY_SCOPES` (`_account.py:82-85`) maps
  `API → "workspace"`, `CHAT → "vibe"`, `MISTRAL_CODE → "codestral"`, i.e. an API key for another product line.
  It is refused with the API plan;
- the official sign-in is `apiKey` absent: `_api_key` (`_account.py:471-478`) is documented as "the API key the
  account view previews; `None` for a user token" and returns `None` unless `snapshot.kind == "api_key"`.
`src/acp/turn.ts:508` therefore requires `status === "ready"` (already), `plan.kind === "chat"` and no `apiKey`, and
refuses `api`, `mistral_code`, an unknown kind, a missing plan and an API-key credential, with `vibe --setup` as
the action. It runs after the final `model`/`thinking`/`mode` selection and before `session/prompt`
(`src/acp/turn.ts` start and utility paths), so the vendor's own report decides; nothing falls back to the API.
Tests: `test/managed.test.ts` "the allowance gate (B3)" (7: chat admitted, API refused, Mistral Code refused,
API-key credential refused, missing plan refused, unknown kind refused, refusal after model selection and before any
prompt) and "the admitted case".

**M4 — admission marker. FIXED.** The marker is `{turnID, count, hash}` where `hash` is SHA-256 over
`JSON.stringify` of the structured blocks (`src/acp/turn.ts:140`); no user text is stored (`src/model/prompt.ts:33`
exposes the blocks). Admission requires the same `count` blocks plus an appended block that opens a user turn
(`src/acp/turn.ts:167`), so a genuinely appended message with the previous message's exact text is admitted, and a
retry, an appended assistant-only history and a rewritten history are all refused. A refusal never removes the
marker (`src/acp/turn.ts:276`); it is cleared only after the prompt returned *and* the teardown was confirmed
(`src/acp/turn.ts` start). Tests: `test/admission.test.ts` "the rule" (9) and "in a turn" (7); the marker shape
test asserts no user text is stored.

**M5 — binding. FIXED.** `TurnBinding {sessionID, provider, kind, agent, location}` (`src/acp/turn.ts:51`) is built
once per `model.request`, validated at ingress, and carried by value into the turn (`RunInput.binding`) and its
permission requests (`src/acp/turn.ts` permission). A later request replaces the map entry and cannot mutate a
running turn's object. Workspace identity must be known on both sides and equal, otherwise the request is refused
before launch (`src/plugin.ts:260-284`); the directory is canonicalised into the binding. Tests:
`test/plugin.test.ts` "a bound session pins session, provider, kind, agent and canonical location", "a later request
replaces the map entry, never an earlier binding object", "a half-known workspace identity is ambiguous, and
refused on either side", "another workspace is refused", "a binding that disagrees with the request is refused".

**M6 — Windows teardown. FIXED.** `stop` is single-flight per child (`src/runtime/process.ts:273`); the job handle
is closed once `ActiveProcesses` is confirmed zero (`src/runtime/process.ts:239`); an unconfirmed teardown keeps the
handle open, relies on `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (set at `src/runtime/job.ts:111`; verified, see
`src/runtime/job.ts:35`) and is propagated to the turn as an error instead of being discarded, with the marker
retained (`src/acp/turn.ts` start/teardown). A deleted session or a dispose fences queued and starting turns
(`src/acp/turn.ts:249`) and utility turns now have live records that the same fence reaches
(`src/acp/turn.ts:197`, `:221`, `:231`). An unconfirmed teardown stays retryable rather than being joined forever.
Tests: `test/process.test.ts` "one teardown per child" (3), `test/teardown.test.ts` "the fence" (4) and "the Windows
job handle" (2). README notes that the spawn-to-job-assignment interval remains a W7 live qualification item.

**M7 — canonicalisation. FIXED.** `lstat` classifies the leaf first (`src/acp/permission.ts:176`): `absent`,
`link` (symbolic link or junction/reparse point), `present`, or `unreadable`. A link at the target, a dangling link,
an unreadable target and a missing/unresolvable parent are refused instead of falling back to the parent
(`src/acp/permission.ts:199`); only a truly absent leaf is canonicalised through its parent. Tests:
`test/permission.test.ts` "links and reparse points": a symlink refused, a dangling symlink refused (both skipped on
this account, which cannot create symlinks), and a **junction** refused, which runs on Windows without privilege.

**W10 — minors. FIXED.** `AcpClient.ended` and `AcpClient.pid` were unused in production and are removed
(`src/acp/client.ts`); the test-only `catalog.ids` and `config.SHELL_ROUTES` exports are gone (the tests build their
own lists), and `hashBlocks`/`ASSERTED_ACTIONS`/`approvalRefusal` stay module-private. Every remaining export is
either used across modules or is a module's public contract, so the earlier STATUS claim is now true. `poc/` N1–N3
harnesses are untouched (research evidence).

### Verification

- `bun test`: 161 pass, 3 platform skips, 0 fail (was 125 / 2). `bunx tsc --noEmit`: clean.
- Metrics, same counting as phase 1 (every line of every `.ts` file, comments included):
  | | after phase 1 | after fix round 1 |
  | --- | --- | --- |
  | production | 3,216 LOC / 14 files | 3,539 LOC / 14 files |
  | tests | 2,402 LOC / 15 files | 3,148 LOC / 17 files |
  | runtime deps | 4 | 4 (`@agentclientprotocol/sdk`, `@ai-sdk/provider`, `@opencode/plugin`, `effect`) |
  | dev deps | 2 | 2 (`@types/bun`, `@types/node`) |
- No dependency, flag, option or mode was added. Nothing was published, no `vibe-acp`, OpenCode or model was run,
  `~/.vibe`, the T3 state and `~/.t3/ORCHESTRATION.md` were not touched, and no credential is in any file.
- Live gates W1–W8 are still unrun: the packaged-host assertions (including the W6 interactive-approval proof and
  the W7 spawn-to-assignment trace) remain prerequisites for enabling anything beyond allow/deny.

## Next action
Re-check of fix round 1 against SPEC §9 and the review's findings, then the live gates (W6/W7 first) on a packaged
OpenCode. Nothing is published before owner acceptance.
