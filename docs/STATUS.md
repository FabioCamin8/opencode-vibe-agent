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

## Fix round 2 after the re-check of fix round 1 (2026-11-28)

An independent re-check of fix round 1 returned **NO-GO** with two blockers (R1 interactive approval, R2 billing
order), four majors (R4 assertion fibers, R5 utility permission callback, R6 clean completion, R7 session-keyed
handoff) and one minor (R8 W7 evidence). R3 (the ingress scan was over-broad: stock `*.env` asks and OMO baseline
asks rejected ordinary turns, and title/compaction were scanned) is the same defect as R1 and was closed with it.

R1 was **decided by the orchestrator, not repaired**: the public plugin API cannot guarantee that no approval prompt
is published (the host builds policy from agent *and* session rules plus saved approvals, the location used by
`agent.get` need not be the one the assertion uses, and a later `evaluate` hook can flip `ask` back), so the fix
removes the plugin's own answers instead of strengthening them. Authorization is OpenCode's own, and the §9.5 path
is supported only after the packaged-host proof, which the orchestrator runs next as the first Phase 3 gate (a fake
ACP agent inside a packaged OpenCode, no inference). No dependency, flag, option or mode was added, no permission
rule evaluator was written, and nothing claims to be proven.

### Per finding

**R1 (blocker) — no-plugin-side-prompt. FIXED by removal, plus docs.** Deleted from `src/plugin.ts`: the
`NO_INTERACTIVE_APPROVAL` constant, `ASSERTED_ACTIONS`, `EFFECTS`, `approvalRefusal()` and its call site in
`bindSession` (now `src/plugin.ts:254-294`, which validates location, workspace and agent existence only), and the
`ctx.permission.hook("evaluate", …)` that rewrote `ask`→`deny` (was `src/plugin.ts:99-102`). The binding still
refuses an unreadable or unknown agent, and every mapped file action still goes through `ctx.permission.assert`
(`src/acp/permission.ts:301` `decide`, run from `src/acp/turn.ts:783-812`). Tests removed: the
"interactive-approval refusal (B2)" block and "a refused interactive approval never reaches a child or a prompt".
The replacement pin is `test/plugin.test.ts` "the agent's rule list is not read, so an ask rule binds like an allow
rule" (the fake host answer carries `{action: "read", effect: "ask"}`; a scan that came back would fail it). Docs:
`docs/SPEC.md` §4.3, §9.5, §6; README intro, supported roles, permission ownership item 7, limitations and
troubleshooting. Wording everywhere: the approval prompt is OpenCode's own, the interactive path is conditional on
the W6 packaged-host proof, and that proof is **pending**.

**R2 (blocker) — the account answer belonged to the previous model. FIXED.** Order is now: `session/new` →
`controls` (model, thinking, approval mode) → `identity/read` → `account/read` → `allowance` → marker → prompt
(`src/acp/turn.ts:340-347`, identical for utility at `:425-428`). The gates are split into `identity()`
(`src/acp/turn.ts:529`), `account()` (`:562`) and `allowance()` (`:613`), so the account read can only happen after
the selection. The provider check is the account answer itself, read from the pinned source:
- `.upstream/mistral-vibe/vibe/app_server/_account.py:402-404` — `if not self._agent_loop.config.is_active_model_mistral(): return tenant_update, AccountView(status=AccountStatus.UNAVAILABLE, plan=plan_view, api_key=api_key_view)`; and `:414-421` is the only place a `READY` view is built (`status=AccountStatus.READY`).
- `.upstream/mistral-vibe/vibe/core/config/vibe_schema.py:1785-1789` — `def is_active_model_mistral(self) -> bool: try: return self.get_active_provider().backend == Backend.MISTRAL except ValueError: return False`.
- `.upstream/mistral-vibe/vibe/core/config/vibe_schema.py:1688-1695` — `def get_provider_for_model(self, model: ModelConfig) -> ProviderConfig:` resolves `model.provider` against `self.providers` and raises when it is absent; `.upstream/mistral-vibe/vibe/core/types.py:42-44` names the two backends, `MISTRAL` and `GENERIC`.
So `status == "ready"` *is* the proof that the selected model's provider backend is Vibe's Mistral inference
backend, and the refusal message says so plus the three other meanings of `unavailable` (`src/acp/turn.ts:576-585`).
Credential signal: there is **no positive user-token attestation** in the ACP-visible answer, and the code says so.
`_credentials_port.py:10` lists the three credential kinds — `type PlatformCredentialKind = Literal["api_key", "oauth_access_token", "oidc_id_token"]` — but `AccountView` exposes only `api_key`, filled by
`_account.py:470-478`: `async def _api_key(...)`: `"""The API key the account view previews; ``None`` for a user token."""`, then `if snapshot.kind != "api_key" or not value.startswith("Bearer "): return None`. `apiKey` present is therefore positive evidence of an API key, and `apiKey` absent is not evidence of a user token (a `Bearer`-less api_key snapshot is absent too); the plugin refuses every explicit API key and cannot certify the sign-in positively. That limit is in the doc comment (`src/acp/turn.ts:588-611`) and the README. Fixtures:
`test/managed.test.ts` "the account is read for the final model, after the selection and before the prompt" (a
per-model fake answer; a read before the selection returns the other model's `suspended` status and refuses a turn
that is allowed — the stale-lookup case), "a refusal for the final model is not masked by the initial model's
answer" (the reverse: the old order would have admitted it), "a final model that is not on Vibe's Mistral provider
is refused" (`unavailable` with a chat plan, the shape the runtime returns for a non-Mistral backend). README also
states that plan kind `chat` includes the free tier, that this checks the plan family and not the remaining
allowance (Vibe enforces that itself), and that a chat-scoped API key reports the same `vibe` key scope.

**R4 (major) — a completing assertion dropped overlapping fibers. FIXED.** `decide` now takes the turn's fiber set,
adds before awaiting and deletes **only its own** fiber in `finally` (`src/acp/permission.ts:301-321`); the old
`live.fibers.clear()` after each ask is gone (`src/acp/turn.ts:803`). One shared join interrupts and awaits
every outstanding fiber (`src/acp/turn.ts:824-828`) and is called by the fence (`:838`) and by both turns' terminal
`finally` (`:358` primary, `:435` utility), so a clean finish, a prompt failure, abort, `session.deleted`, dispose
and an ACP close that surfaces as a failed prompt all run it. Test: `test/teardown.test.ts` "two overlapping
assertions are both joined, and each deregisters itself" — two concurrent asks, the first completes while the
second is pending, both finalizers are delayed, and the count is 2 immediately after `stop` returns (the old code
loses the second fiber and the count stays at 1). `test/permission.test.ts` "the whole chain is one fiber, and a
fence interrupts it once" now also asserts the set is empty afterwards.

**R5 (major) — utility sessions shared the primary permission callback. FIXED.** `open()` wires the callback per
profile (`src/acp/turn.ts:513-515`): a utility session gets `rejectPermission` (`:874-876`), which answers
`"cancelled"` at entry without mapping, without an assertion and without reaching the host. Test:
`test/turn.test.ts` "a utility session's file ask is refused at the callback, with no assertion" — the fake
announces a valid `write_file` and asks; the answer is `{outcome: "cancelled"}` and `h.assertions` is empty.

**R6 (major) — clean completion and discarded teardown. FIXED.** `cleanResponse()` (`src/acp/turn.ts:399-402`)
requires `stopReason === "end_turn"` (the one ACP reason that ends a turn on its own terms, `CLEAN_STOPS` at `:207`),
no outstanding call, and no fence; the marker is cleared only when that, the confirmed teardown and the absence of a
failure all hold (`:359-384`). The terminal `finish` event is emitted only after the teardown is confirmed, so an
unconfirmed tree yields the error alone instead of a successful finish (`:380-384`). A utility turn now propagates
an unconfirmed teardown as `TurnRefused` instead of dropping it (`:439-444`), and discovery does the same through
`confirmedGone()` (`src/catalog.ts:113-122`, called at `:94`). Tests: `test/admission.test.ts` "a truncated turn
keeps the marker", "a refused turn keeps the marker", "an unfinished call keeps the marker even on end_turn", with
"a clean turn leaves no marker" still the positive case; `test/teardown.test.ts` "a teardown that cannot prove the
tree is gone fails the turn and keeps the marker" now also asserts no `finish` part is emitted; `test/catalog.test.ts`
"a discovery child whose tree cannot be proven gone is an error".

**R7 (major) — the handoff was session-keyed. FIXED.** `model.request` generates a correlation id per request,
writes it as `x-opencode-vibe-agent-request` (`src/config.ts:27`) and stores exactly one entry under it
(`src/plugin.ts:190-227`); the provider deletes that entry as it reads it (`src/plugin.ts:105-113`), so a missing,
already-consumed or foreign-session id is refused (`src/model/language-model.ts:122-141`). `session.deleted` drops
the handoffs the model never consumed (`src/plugin.ts:136-143`). Tests: `test/plugin.test.ts` "each request gets its
own id, so one session's requests never share a binding", "a correlation id is consumed once, and a second request
with it is refused", "overlapping primary and utility requests on one session keep their own kind" (both streams
complete, and the primary prompt carries the transcript while the title prompt carries the request only — the old
session key made the second request overwrite the first and one of them was refused), plus the updated "every
missing header is refused" and "a binding that disagrees with the request is refused".

**R8 (minor) — W7 contradicted the disabled shell. FIXED.** `docs/SPEC.md` W7 now splits the evidence: descendant
termination comes from the contained Windows process-tree fixture (`test/fake/tree.ts`, grandchild and root-first
exit) under the real Job Object code plus the committed fence and teardown fixtures, and live cancellation comes
from cancelling one permitted live ACP operation (a long generation or a pending file-permission assertion), since
shell is disabled (§9.1) and there is no live native command to cancel. `docs/PLAN.md` Phase 3 carries the same
split, and `docs/SPEC.md` §6, §4.3, §9.5, §9.6 and §9.9 were updated for R1, R2 and R7.

### Verification

- `bun test`: 168 pass, 3 platform skips, 0 fail (was 161 / 3). `bunx tsc --noEmit`: clean.
- Metrics, same counting as the earlier rounds (every line of every `.ts` file, comments included):
  | | after fix round 1 | after fix round 2 |
  | --- | --- | --- |
  | production | 3,539 LOC / 14 files | 3,689 LOC / 14 files |
  | tests | 3,148 LOC / 17 files | 3,458 LOC / 17 files |
  | runtime deps | 4 | 4 (`@agentclientprotocol/sdk`, `@ai-sdk/provider`, `@opencode/plugin`, `effect`) |
  | dev deps | 2 | 2 (`@types/bun`, `@types/node`) |
- No dependency, flag, option or mode was added. Nothing was published or tagged, no `vibe-acp`, OpenCode or model
  was run, `~/.vibe`, the T3 state and `~/.t3/ORCHESTRATION.md` were not touched, and no credential is in any file.
- `docs/STATUS.md` also had the fix-round-1 section twice, byte-identical; the misplaced first copy (after the
  research delegates, before the chronological log) is removed, and the one after Phase 1 is kept.
- Live gates W1–W8 are still unrun. The W6 packaged-host proof is now the **first** Phase 3 gate and the condition
  the README attaches to interactive approval.

## Fix round 3 after the re-check of fix round 2 (2026-11-29)

An independent re-check of fix round 2 (`docs/reviews/2026-11-29-oracle-recheck-fix2.md`) returned **NO-GO for live
inference** and "go with conditions" for the fake-agent packaged-host proof: one blocker (the credential gate refused
the official sign-in by construction), three majors (the abort case's UI *and* pending-API evidence, ingress location
equality and the internal/external boundary, the join and permission admission) and two minors (no assertion
`source`, masked cleanup failures), plus one nit (PLAN conflated the fake-agent proof with the live Vibe gates). R3,
R5, R7 and R8 counted as resolved, R1, R2, R4 and R6 as partial. All seven remaining items are closed below. No
dependency, flag, option or mode was added, no permission-rule evaluator was written, and CLI OIDC stays refused.

### The credential route, verified in the pinned source

A subscription user in Vibe 3.1.4 authenticates with a Vibe-scoped API key, so "refuse any `apiKey`" refused the
documented login by construction:

- `vibe/app_server/_account.py:72-86` — `# Vibe keys read the chat plan; billing names the same plans.` and
  `_KEY_SCOPES = {AccountPlanKind.API: "workspace", AccountPlanKind.CHAT: "vibe", AccountPlanKind.MISTRAL_CODE:
  "codestral"}`, preceded by `/whoami answers the plan type from the key scope, so the mapping is one-to-one.`
- `vibe/app_server/_account.py:377-381` — `api_key_view = (None if api_key is None else
  AccountApiKeyView(preview=…, scope=_KEY_SCOPES[plan.kind], …))`; `:420` attaches `budget=_budget_view(reads)`.
- `vibe/app_server/_account.py:456-467` — `_budget_view(…)` builds `payg_enabled=bool(payg)` from
  `/v1/billing/budget`, and `models.py:126-127` states the consequence: `# Usage past 100% is billed instead of
  paused.`
- The wire names: `vibe/app_server/_model.py:10-15` sets `alias_generator=to_camel, serialize_by_alias=True`, and
  `vibe/acp/agent.py:1342-1343` answers `account/read` with `account.model_dump(mode="json")`, so the view arrives as
  `plan.kind`, `apiKey.scope` and `budget.paygEnabled`.

**Storage.** `vibe/setup/auth/api_key_persistence.py:217-247`, `persist_api_key`: `set_api_key_in_keyring(env_key,
api_key)` (`:233`); only when the keyring raises does it fall back to `_save_api_key_to_env_file` (`:236`), and on
success it deletes any plaintext copy (`:245-247`). The write is `vibe/utils/keyring.py:374-380`,
`_set_password(_KEYRING_SERVICE, env_key, api_key)`, with `_KEYRING_SERVICE = "ai.mistral.vibe"` (`:21`) — the OS
keyring, per user, outside `VIBE_HOME`.

**Reading under our launcher.** `resolve_api_key_with_origin` (`vibe/utils/api_keys.py:101-127`):
`env_value = os.environ.get(env_key)`, then `keyring_value = None if env_value else get_api_key_from_keyring(env_key)`
(`:121`), which reads `keyring.get_password(service, username)` (`vibe/utils/keyring.py:183`, through
`get_api_key_from_keyring` at `:242`). The plugin scrubs `MISTRAL_API_KEY` from the child environment, so `env_value`
is empty and the keyring answers — the same path a plain `vibe` run takes with no key exported. The dotenv fallback
cannot intercept it: `vibe/acp/entrypoint.py:122-123` calls `load_dotenv_values()`, whose file is
`GLOBAL_ENV_FILE = GlobalPath(lambda: VIBE_HOME.path / ".env")` (`vibe/core/paths/_vibe_home.py:17`), i.e. *our*
generated home, which refuses a `.env`; `~/.vibe/.env` is never read. **Limitation, stated rather than worked
around:** a host whose OS keyring is unavailable has no usable credential under this launcher, because the only
fallback Vibe has is a `.env` in a home we pin. The README says so; the gate reports the missing credential instead of
inventing a route.

### Per finding

**1 (blocker, live) — the gate refused the official subscription login. FIXED.** `allowance()`
(`src/acp/turn.ts:651-682`) now refuses exactly: a plan kind that is not `chat`; an `apiKey` view whose scope is not
`vibe` (a `workspace` or `codestral` key, or a view with no scope); and `budget.paygEnabled === true`, with the owner
constraint in the message — *pay-as-you-go is enabled on this Mistral account; v0.1.0 refuses to run so usage can
never spill into paid billing*. An absent `apiKey` (a user token) and an absent budget are admitted; `status !==
"ready"` is still refused in `account()` before it. Tests (`test/managed.test.ts`): Vibe-scoped key on the chat plan
admitted; workspace-scoped key refused; Mistral Code key refused; key view without a scope refused; PAYG refused;
absent budget admitted; PAYG off admitted; the six earlier fixtures unchanged. README: the auth section documents the
keyring route and states what the gate verifies (plan family `chat` including the free tier, key scope `vibe`, no
PAYG) and what it does not (the remaining allowance), and no longer claims that API keys are always refused.

**2 (major) — the abort case must be proven on the visible card *and* the pending API. ADDRESSED AS A GATE
CONDITION.** `docs/PLAN.md` Phase 3 step 0 is the packaged-host W6 proof with the fake agent, and its criteria require
that the prompt disappears from the UI **and** from the host's pending-approval API, that the assertion finalizer has
run, that a late reply grants nothing and that no approval is saved. The proof has **not** run; the README still calls
interactive approval unproven.

**3 (major) — location and scope. FIXED.** Ingress requires canonical equality of the host location and the session's
directory (realpath, case-folded on Windows: `sameLocation`, `src/plugin.ts:347-348`), in addition to the workspace-id
equality it already had, and refuses a host that reports no directory (`src/plugin.ts:291-310`). The
internal/external boundary is now the host's project root *or* the session directory, as native OpenCode does
(`packages/core/src/file-access.ts:218-225`: cwd **or** worktree): `boundary` (`src/acp/permission.ts:179-186`),
applied at `:304-311`, with the resource still relative to the session directory and a volume root skipped. The root
travels on the binding (`TurnBinding.root`, `src/plugin.ts:331-345`); without one the location stays the whole
boundary, which is the stricter direction and is documented as the difference from native for a nested cwd. Tests:
`test/plugin.test.ts` "a session in another directory is refused, whatever the workspace says", "the same directory
reached by another spelling is admitted", "the host's project root travels with the binding";
`test/permission.test.ts` "the internal boundary" — nested-cwd sibling internal and external without the root, a file
outside both still external, a volume root never a boundary.

**4 (major) — join and permission admission. FIXED.** `joinFibers` (`src/acp/turn.ts:896-900`) closes admission in
the same tick, creates the drain once (`drain`, `:903-907`) and returns that one promise, so every terminal caller
awaits the same finalizers; `fence` (`:916-919`) is memoised against `stopping` (`:922-930`), so a second stop awaits
the first instead of returning. Permission admission opens only after the policy checks and the durable marker
(`:371-375`) and is closed for good by the first drain or fence (`:837`). Test: `test/teardown.test.ts` "an abort and
a prompt failure share one join and wait for its delayed finalizer" — the fake gained `backgroundPermission` (an ask
that is not awaited) and `failPrompt` (an error for the in-flight prompt), so the prompt fails *inside* the drain
window; against the previous non-memoised join the turn settles with the finalizer not yet run, and the test fails.

**5 (minor) — no assertion `source`. DOCUMENTED, NOT INVENTED.** `AssertInput.source` is `{type: "tool", messageID,
id}` in `@opencode/plugin` 2.4.2, and nothing truthful fills it here: `LanguageModelV3CallOptions` carries the prompt,
the sampling options, tools, headers and provider options — no message or tool-call id — and `model.request` carries
`sessionID`, `agent`, `model`, `kind`, `baseURL` and `headers`. Vibe's `toolCallId` is not an OpenCode call, so naming
it would point the host at a call that does not exist. Assertions stay session-grouped, with the reason at
`src/acp/turn.ts:856-861` and a README limitation ("Approval feedback is grouped by session, not by message").

**6 (minor) — masked cleanup failures. FIXED.** Discovery closes exactly once, on every exit, through `closed()`
(`src/catalog.ts:128-142`): a throwing close, an unproven close and an absent teardown report are all errors, and the
catalogue is returned only through that close (`:100-111`) — a `throw` in the `finally` overrides the return. The
utility turn no longer keeps an unconfirmed teardown only when it has no failure of its own
(`src/acp/turn.ts:467-478`), and the primary path does the same (`:388-400`). Both use `withCleanup`
(`src/runtime/cleanup.ts:12-24`): the original failure keeps its type and message and carries the cleanup as its
`cause`; an error that cannot carry a cause becomes an `AggregateError` that holds both. Tests:
`test/catalog.test.ts` "a discovery failure keeps its own error and carries the cleanup failure";
`test/teardown.test.ts` "a utility turn with its own failure keeps it and attaches the teardown", "a utility turn
cannot return a result without a proven teardown", and "the cleanup record" (three cases).

**7 (nit) — PLAN. FIXED.** `docs/PLAN.md` Phase 3 now has "Step 0: the W6 packaged-host proof — no Vibe, no
inference" as its own step, ahead of every Vibe gate, with the criteria listed: allow/deny/ask for read and edit; both
stages of an external-file authorisation; the distinct-location refusal and the project-root mapping; parallel
prompts; abort while asking; a late reply granting nothing; no approval saved; no surviving child.

### Verification

- `bun test`: 188 pass, 3 platform skips, 0 fail (was 168 / 3). `bunx tsc --noEmit`: clean.
- Metrics, same counting as the earlier rounds (every line of every `.ts` file, comments included):
  | | after fix round 2 | after fix round 3 |
  | --- | --- | --- |
  | production | 3,689 LOC / 14 files | 3,912 LOC / 15 files |
  | tests | 3,458 LOC / 17 files | 3,819 LOC / 17 files |
  | runtime deps | 4 | 4 (`@agentclientprotocol/sdk`, `@ai-sdk/provider`, `@opencode/plugin`, `effect`) |
  | dev deps | 2 | 2 (`@types/bun`, `@types/node`) |
- `docs/SPEC.md` §9 item 9 was corrected to the gate that exists (a `vibe`-scoped key or a user token, no PAYG); it
  encoded the same error as the code. Owner acknowledgement of that §9 wording is owed before the spec is cited as
  binding again.
- No dependency, flag, option or mode was added. Nothing was published or tagged, no `vibe-acp`, OpenCode or model was
  run, `~/.vibe`, the T3 state and `~/.t3/ORCHESTRATION.md` were not touched, and no credential is in any file.
- Live gates W1–W8 are still unrun. The fake-agent packaged-host proof is Phase 3 step 0 and the condition the README
  attaches to interactive approval.

## Next action
Run Phase 3 step 0 - the fake-agent packaged-host W6 proof, no Vibe and no inference - against the criteria above, then
the remaining W6/W7 items on the pinned Vibe and W1-W5, W8. Live inference stays NO-GO until the credential route is
confirmed on the owner's machine: one `vibe --setup` sign-in, then one turn whose `account/read` reports plan kind
`chat`, a `vibe`-scoped key and no PAYG. Nothing is published before owner acceptance.

## Owner decisions, 2026-11-29 (scope correction; supersedes the file-only worker scope)
1. Billing: the owner disables pay-as-you-go in the Mistral account settings. The existing fail-closed PAYG check stays;
   no additional billing infrastructure.
2. Authentication: the corrected SPEC §9.9 rule is approved. Official Vibe subscription credentials, including
   Vibe-scoped keys, are accepted; ordinary API keys and unsupported scopes are refused. Authentication stays entirely
   inside the official Vibe runtime.
3. Architecture: the file-only worker (SPEC v0.4) drifted from the approved direction. v0.1.0 is a lightweight
   practical ACP adapter comparable to T3 Code's Vibe integration, retaining native shell, file operations, search,
   agent context and instructions, skills, MCP configuration, and persistent sessions and caching where supported.
   Skills and MCP are configured by the user through official Vibe mechanisms; no bridges, sync, imports or config
   manager. No automatic overwriting of user-managed optional settings.
4. Permissions: reassess adopting Vibe's native permission model; full OpenCode parity is not required, but nothing may
   silently bypass OpenCode restrictions or be presented as enforcing rules it does not enforce. Material tradeoffs go
   to the owner.
5. Sessions: prefer persistent ACP sessions; no advanced recovery, transcript sync, fork or crash recovery in v0.1.0.
6. Hardening of the file-only design is paused. Fix round 4 was cancelled mid-run; its partial work is in
   `git stash` "fix-round-4-partial" (PAYG fail-closed, machines flag, step-0 prep) for reuse.
7. Next: research Y (T3 Code / pi-vibe-acp comparison, removal inventory), SPEC v0.5 and acceptance, GPT-6.2 Sol
   Medium review of the revised architecture, then implementation.

## Phase B — SPEC v0.5 revision 1 implemented (2026-11-30)
The file-only worker is gone. The plugin is now a T3-like ACP adapter: one `vibe-acp` child per OpenCode session, one
persistent Vibe session inside it, Vibe's own loop and native tools, and OpenCode's own permission assertion for every
approval Vibe asks. No generated Vibe home, no tool policy, no second permission engine, no skills/MCP bridges, no
config writing, no flags and no dormant modes.

### Removed
- `src/runtime/home.ts` (396 lines, deleted): the generated Vibe home, the `VIBE_TOOLS` policy, the trust-store
  handling, the environment allowlist and the log sink. The one behaviour worth keeping — dropping `MISTRAL_API_KEY`
  from the child environment — moved to `src/runtime/process.ts` `childEnv()`, which the single `spawn()` uses.
- `src/acp/turn.ts` (1,018 lines, replaced by `src/acp/sessions.ts`): the admission marker and its storage key, the
  file-resource mapping and `lstat` classification, the wire validation, the utility-turn machinery, the per-request
  correlation map, and the canonical-location / workspace binding.
- `config.ts`: `STORAGE_ADMISSION`, `REQUEST_HEADER`, the `VIBE_TOOLS` names, `HOME_DIR`/`DISCOVERY_HOME_DIR`,
  `ENABLED_TOOLS`/`DENIED_ROUTES`/`UTILITY_TOOL`. Kept: the ids, `CLIENT_INFO`, `SESSION_HEADER`, kind parsing, the
  utility-setting table, the approval modes, `STORAGE_CATALOG`, `STORAGE_SESSION`.
- `plugin.ts`: `bindSession`'s workspace, workspace-id and canonical-location machinery (~90 lines), and the
  correlation map behind it. The `model.request` hook now writes two headers — the request kind and the effective
  agent — beside core's own session header.
- Tests deleted with the code they covered: `test/admission.test.ts` (212), `test/home.test.ts` (142),
  `test/managed.test.ts` (312), `test/policy.test.ts` (212), `test/turn.test.ts` (259).

### Added
- `src/acp/sessions.ts` (993 lines): the session registry (`opencodeSessionId → {child, vibeSessionId, seen,
  baseline}`), lazy spawn into a Job Object or POSIX group, `session/new` with `cwd`, `session/load` after a plugin
  restart with the replay suppressed, busy-lease and missing-session errors, per-session serialised prompts, the
  lineage check (count + hash of delivered user messages; on mismatch a new session seeded with
  `model/prompt.ts` and a visible notice), the first-prompt system/role seed, later prompts carrying only newly
  admitted input, `set_config_option` model → thinking → mode while idle with effective-value verification, the
  per-turn usage delta, the §5 gate, and the §3.5 cancellation with its keep-or-retire decision.
- `src/acp/permission.ts` (226 lines): the §4.2 relay — correlate `session/request_permission` with the announced
  `tool_call` by session + `toolCallId`, map to OpenCode's native actions (`edit`, `shell` including `process.start`,
  `grep`, `read`, `webfetch`, `websearch`, `external_directory` first for an `outside_directory` scope, else
  `vibe`), refuse a known action with a missing resource, assert through the Effect entry with the effective agent
  and session, and answer `allow_once` / the reject option / `cancelled`. No grant is ever selected and `save` is
  never set.
- `mode` as a per-model option (`ask` default) on the same mechanism as the thinking variants, read from
  `providerOptions["vibe-agent"].mode`.
- Tests: `test/sessions.test.ts` (A6, A7, A9, A12 and session control), `test/cancel.test.ts` (A10, including the
  Windows job fixtures), `test/allowance.test.ts` (A3), `test/permission.test.ts` (A11 unit and end-to-end), a
  rewritten `test/catalog.test.ts` (A2) and `test/plugin.test.ts`, and a reduced `test/teardown.test.ts` (fencing and
  the cleanup record).

### Verification
- `bun test`: 125 pass, 1 platform skip, 0 fail. `bunx tsc --noEmit`: clean. `tsc --noUnusedLocals
  --noUnusedParameters` over `src` alone: clean (run through a throwaway config, not committed).
- Metrics, same counting as the earlier rounds (every line of every `.ts` file, comments included):
  | | before Phase B | after Phase B |
  | --- | --- | --- |
  | production | 3,912 LOC / 15 files | 3,177 LOC / 14 files |
  | tests | 3,819 LOC / 17 files | 2,888 LOC / 15 files |
  | runtime deps | 4 | 4 (`@agentclientprotocol/sdk`, `@ai-sdk/provider`, `@opencode/plugin`, `effect`) |
  | dev deps | 2 | 2 (`@types/bun`, `@types/node`) |
- Nothing was published or tagged, no `vibe-acp`, OpenCode or model was run, `~/.vibe`, the OS keyring, the T3 state
  and `~/.t3/ORCHESTRATION.md` were not touched, and no credential is in any file. `git stash` "fix-round-4-partial"
  was read, used for the §5 fail-closed shape, and left in place.
- `README.md` rewritten to SPEC §7: install, sign-in, the credential gate, the OMO Slim preset, modes, §4.3 in plain
  language, roles with D4 marked, optional user-owned Vibe settings, skills/MCP through Vibe, what is written where
  and rollback, and the differences from the Claude Agent provider.

### Open items
- **A1, A4, A5, A8, A13 and the live (L) halves of A2, A3, A6, A9, A10, A11, A12** are unrun: they need one `vibe --setup`
  sign-in on the owner's machine and a live `vibe-acp`, which this round was not allowed to do. What is proven
  deterministically is the (T) half of A2, A3, A6, A7, A9, A10, A11 and A12.
- **D4 (research roles)** — decided by the owner on 2026-11-29; recorded in the last round, README and SPEC §8. The
  README carries `ask` mode with OpenCode `edit`/`shell` deny rules, labelled **not enforced read-only**, per SPEC §4.5.
- **D1** is implemented as `ask`. **D2** is implemented as the ordinary home. **D3** is implemented as documentation
  plus optional user-owned settings; no setting is written by the plugin.
- **B1** (Vibe 3.1.4 caps host-provided MCP tool calls at 60 s) does not apply to this design, because no host tool is
  exposed to Vibe; it applies to MCP servers added by a *host*. Documented in the README so it is not rediscovered
  as a regression.
- The `model` and `thinking` writes hit the user's own Vibe home, so a session can change the Vibe CLI's
  defaults. Documented as a limitation (SPEC §6); not mitigated by design.

## Fix round after the review of Phase B (2026-11-30)

The independent review of `7310a3f` returned one blocker, five majors and three minors on the ACP adapter, plus a list
of simplifications. All are addressed inside the approved architecture: no new dependency, no flag, no dormant mode,
no generated home, no tool policy, no permission evaluator. Production LOC came out flat rather than the requested
−95…−165 (the findings add about 110 lines of behaviour, the simplifications remove about 120); the numbers are under
"Verification".

### Per finding

**1 — extension method names (BLOCKER). FIXED.** `src/acp/client.ts:219,224` sends `_identity/read` and `_account/read`;
the leading `_` is ACP's extension prefix, and the router strips it before Vibe matches `identity/read`
(`.upstream/mistral-vibe/vibe/acp/agent.py:1259,1337,1342`). The JS SDK has no extension-method helper — `request` sends
the string verbatim, and its documented way to register a custom method is a parser, not a prefixed name
(`node_modules/@agentclientprotocol/sdk/dist/v1/stable/bindings.d.ts:580-593,659-670`) — so the wire name is written in
the client and nothing double-prefixes it. `test/fake/agent.ts` now implements only the `_`-prefixed forms and logs every
method it does not implement (`ev: "unsupported"`), so a bare name fails loudly instead of passing. Tests:
`test/sessions.test.ts` "the credential gate uses the `_`-prefixed extension wire names"; the wire-name assertions in
`test/allowance.test.ts` and `test/sessions.test.ts` were moved to the prefixed names.

What could be verified locally: `.upstream/mistral-vibe/pyproject.toml:31` pins `agent-client-protocol==0.11.0`, but the
router is not extracted anywhere on this machine — no site-packages, no uv/pip cache entry, and the installed bundle is a
PyInstaller image whose payload carries no plaintext `agent_client_protocol` string. Vibe's own side is verifiable:
`ext_method` matches the *bare* names, so something strips a prefix, and Vibe's tests reach `ext_method` in-process with
bare names and never over the wire. The prefix itself is therefore inferred, not read.

**2 — permission mapping (MAJOR). FIXED.** `git_bash` and `powershell` map to `shell` on `command`
(`src/acp/permission.ts:79-80`; names from `vibe/app_server/_effect_models.py:13`), beside `bash` and `process.start`.
The `outside_directory` scopes are computed before the native/generic branch (`src/acp/permission.ts:159`), so a relayed
tool carrying that scope is checked too (`external()` at `:178`). Tests: `test/permission.test.ts` "bash, git_bash,
powershell and process.start are the native shell action" and "an outside_directory scope becomes external_directory
first, for any tool".

**3 — config selection verification (MAJOR). FIXED.** A write counts only when the answer carries the requested effective
value; a missing value is a failure like a different one (`src/acp/sessions.ts:641-680`). Each successful write updates
the cached options at once, and any uncertainty — a rejected write, an unverified one, an error later in the sequence —
drops the cache and retires the child (`src/acp/sessions.ts:620-639`), so the next turn re-applies every setting from
scratch. Tests: `test/sessions.test.ts` "an effective value that disagrees with the request is refused" (now also
asserting the respawn) and "an answer that omits the effective value is a failure too".

**4 — child exit (MAJOR). FIXED.** The child's own exit goes through the same retirement as every other end, guarded by
client identity so a stale exit cannot touch a newer child (`src/acp/client.ts:174`, `src/acp/sessions.ts:905-917`), and
that retirement terminates the job or group, so surviving descendants die (`src/acp/sessions.ts:919-947`; the immediate
mode calls `terminate()` before `close()`). The next turn awaits the retirement before it respawns and `session/load`s
(`src/acp/sessions.ts:528`), and the failed prompt is not retried. Test: `test/sessions.test.ts` "a crash mid-turn is
retired with its descendants, and the next turn loads" — the fake starts a real grandchild and exits; the test asserts
the descendant dies, the registry returns to zero, and the next turn loads the session.

**5 — abort during setup (MAJOR). FIXED.** The aborted signal is checked after the storage restore
(`src/acp/sessions.ts:395-399`), and a fence while no prompt was sent retires the child instead of waiting for a settle
(`src/acp/sessions.ts:884-893`), so the per-session queue cannot stick on a handshake, a `session/load` or the credential
gate. Test: `test/cancel.test.ts` "an abort while the session is still opening retires the child and settles".

**6 — README routing (MAJOR). FIXED.** The orchestrator stays on its host provider and Vibe is assigned to the worker
roles — `explorer`, `oracle`, `designer`, `fixer`, `observer`
(`.upstream/oh-my-opencode-slim/src/config/agent-roles.ts:2-8`) — with the reason stated: this adapter exposes no OMO
host tool to Vibe, so a Vibe orchestrator could not dispatch. Title and compaction are shown explicitly as
`agents.title.model` and `agents.compaction.model` (`.upstream/opencode/packages/schema/src/config/agent.ts:12`; model
selection `packages/schema/src/config/model.ts:16-20`), with the legacy `small_model` → `title`-only migration
(`packages/core/src/config/normalize.ts:137-146`) and compaction selection through the `compaction` agent
(`packages/core/src/session/compaction.ts:283-292`). The refusal message names those keys (`src/config.ts:47-56`). Tests:
`test/sessions.test.ts` A12 and `test/plugin.test.ts` ingress.

**7 — usage (MINOR). FIXED.** Every terminal path folds the turn's cumulative counters into the baseline before it
reports the delta (`src/acp/sessions.ts:503-515`), so a cancelled or failed turn is not charged to the next one. A
`usage_update` is the baseline until this turn's prompt is sent — before or after the `session/load` reply — and this
turn's fallback only while that prompt is in flight (`src/acp/sessions.ts:721-737`). Tests: `test/sessions.test.ts`
"counters that arrive after the session/load reply are still the baseline", "a failed turn's counters advance the
baseline", "a cancelled turn that settled with counters advances the baseline too".

**8 — bookkeeping (MINOR). FIXED.** `seen` moves only once the prompt was dispatched (`src/acp/sessions.ts:491-501`); a
storage write failure is an error on the turn (`src/acp/sessions.ts:439-456`); an empty prompt is never sent — a request
that adds no user message is refused with a clear message (`src/acp/sessions.ts:471-477`); a lineage restart retires the
old child before the seeded session opens (`src/acp/sessions.ts:595-609`). Tests: `test/sessions.test.ts` "a mapping that
cannot be stored fails the turn instead of vanishing", "a request that adds no user message is refused instead of
prompting an empty turn", and the A7 lineage test now asserts the second child.

**9 — docs (MINOR). FIXED.** The `ask` row no longer implies silence and links to what OpenCode does and does not decide;
the `ask_tools` example is gone, replaced by settings that exist in Vibe 3.1.4 — `[tools.read_file] permission = "ask"`
(`vibe/core/tools/models.py:14-17`, `vibe/core/tools/manager.py:434-456`) — and `[tools.bash] allowlist` with the
migration that refills it (`vibe/core/tools/builtins/bash.py:962-964`,
`vibe/core/config/_migration.py:22-24,176-211`); the `locate.ts` claim is narrowed to what `realpath` actually gives; and
`docs/CONFIG-CHANGES.md` records that discovery and config selection write model/thinking into the Vibe home and that a
live gate needs a `~/.vibe/config.toml` backup.

### Simplifications

- One per-turn map (`live.calls`, with `consumed`/`settled` flags) replaces `calls`/`announced`/`settled`/`open`
  (`src/acp/sessions.ts:106-130,750-786`), and one `track()` replaces `announce()` + `settle()`.
- One retirement entry point with `graceful` and `immediate` modes (`src/acp/sessions.ts:919-947`), single-flight and
  joined by the next spawn; the fence's bounded settle and the runtime's teardown share one helper (`settles`,
  `src/runtime/process.ts:96-114`); the Windows membership check is unchanged.
- Discovery's cleanup layering is folded into `src/catalog.ts:56-107`; `src/runtime/cleanup.ts` is gone, and a primary
  failure still survives a failing scratch removal.
- Dropped: `Rendered.system`, the `update.name` tool-name fallback, the speculative `rawOutput`/`_meta.error` result
  fields, unused ACP response and option fields, and exports that were only internal or dead (`Rendered`, `isDirectory`,
  `translate`, `AuthError`, `Tail.empty`, `job.available`). Repeated SPEC commentary in comments was trimmed.

### Verification

- `bun test`: 132 pass, 1 platform skip, 0 fail (133 across 10 files), stable over five consecutive runs.
- `bunx tsc --noEmit`: clean. `tsc --noUnusedLocals --noUnusedParameters` over `src` alone: clean (throwaway config, not
  committed).
- Metrics, same counting as earlier rounds (every line of every `.ts` file, comments included):

  | | before this round | after |
  | --- | --- | --- |
  | production | 3,177 LOC / 14 files | 3,188 LOC / 13 files |
  | tests | 2,888 LOC / 15 files | 3,141 LOC / 15 files |
  | runtime deps | 4 | 4 (`@agentclientprotocol/sdk`, `@ai-sdk/provider`, `@opencode/plugin`, `effect`) |
  | dev deps | 2 | 2 (`@types/bun`, `@types/node`) |

- The requested −95…−165 production LOC was **not** reached: the findings add real behaviour (exit retirement, cache
  invalidation plus retirement, setup aborts, delivery and usage bookkeeping) and the simplifications above only offset
  it, leaving +11 with one file fewer. Nothing was cut from user-facing error messages or from behaviour to reach a
  number.
- Nothing was published or tagged; no `vibe-acp`, OpenCode or model was run; `~/.vibe`, the OS keyring, the T3 state, any
  `vibe-acp.exe` this round did not start, and `~/.t3/ORCHESTRATION.md` were not touched.

### Open items

- **A1, A4, A5, A8, A13 and the live halves of the rest** are still unrun (unchanged from Phase B).
- **The `_` prefix on the extension methods is inferred, not read** (see finding 1). One live call settles it; if the
  router did not strip the prefix, the gate would answer `-32601` and the request would fail closed, never run unverified.
- **D4** (enforced read-only roles) — decided by the owner on 2026-11-29; see the last round.

## Fix round after the Step-0 gate (2026-11-29): the six findings, and D1–D4 recorded

The `docs/gates/STEP0.md` proof passed and the review of `0e8b375` returned six findings — three majors and three
minors — of which one, and a documentation gap, the gate itself had first recorded: a fenced turn's finish reason and
the missing per-request event on an abort. All six are fixed inside the approved architecture: no new dependency, no
flag, no mode, no generated home, no tool policy, no permission evaluator. Findings 1 and 3 are about what a fence
guarantees and what may start beside an old tree, finding 2 about settings that drift after they were verified, and
findings 4–6 about what survives a failure or reaches the stream.

### What changed

| # | Finding | Fix | Test |
| --- | --- | --- | --- |
| 1 (major) | an abort while a turn waited for an earlier retirement fenced a child-less entry, and `connection()` could then spawn and wait on a handshake for a turn nobody was left to use | the fence is rechecked after the lineage teardown and after the closing/reap waits, immediately before a child is reused or spawned, so an aborted turn never spawns (`src/acp/sessions.ts`) | `A10 cancellation > an abort during a held retirement never spawns the replacement` |
| 2 (major) | each `set_config_option` was verified on its own, so a later write could carry an earlier one away (a mode switch re-selects a profile's model), and an unsolicited `config_option_update` left the cached snapshot and the account attestation stale | the final full snapshot is verified against the requested model, thinking (when supplied) and mode before the allowance gate and the dispatch; an unsolicited snapshot that differs from the open session's replaces the cache and drops the account attestation when the model moved | `session control > a mode reply that reports another model refuses the request`; `session control > an unsolicited profile switch is re-applied on the next turn, and the gate re-read` |
| 3 (major) | a teardown that could not be confirmed gone on Windows only logged a note, so a replacement could start beside the old tree | the entry keeps the unconfirmed outcome; the next turn retries the teardown and refuses with the reason while it still cannot be proven | `A10 cancellation > a replacement is refused while the old tree cannot be confirmed gone` |
| 4 (minor) | a mapping write that failed after delivery left storage holding a stale delivery count, so a restart could resume a session and resend input it already had | the stored key is invalidated after a failed write; when that also fails the turn reports that automatic resume is unsafe and a fresh OpenCode session is the only safe continuation, and nothing is replayed into a loaded session | `A6 persistence > a write and its invalidation both failing reports resume as unsafe`; `A6 persistence > a mapping that cannot be stored fails the turn and leaves nothing to resume` |
| 5 (minor) | a tool call whose first sight is already terminal was announced and then dropped, and a shell's terminal update had no display text at all | the announcement falls through to the terminal check in the same call, and `rawOutput.output` is used only when nothing else carried text | `A9 streaming and usage > a call whose first sight is already terminal keeps its result` |
| 6 (minor) | a fenced/cancelled turn finished with `other`, which OpenCode maps to `unknown` and reports as `InvalidProviderOutputError` (`core/src/aisdk.ts:895-897`, `core/src/session/runner/step.ts:212-222`) | a fenced turn finishes as `stop` with the raw reason (`cancelled`, `aborted before start`); a genuine failure keeps `other` so a real error is never hidden behind a clean stop | `A10 cancellation > a cancel during a native command settles and answers with a cancelled finish`; `the relay end to end > a plain rejection answers the reject option and fences the step`; `A10 cancellation > a failing prompt reports the failure and leaves the session reusable` (asserts `other`) |

Documentation (7): the README permission table now lists `powershell` and `git_bash` as `shell` (the mapping already
did); the empty-allowlist note says which shell tool it governs and that it only matters in a mode that asks; and the
approval section states that an abort emits no `permission.replied`, so OpenCode's pending list is authoritative — the
host's own registry and event, not something a provider can emit (STEP0 criterion 8).
`docs/CONFIG-CHANGES.md` now backs up and restores the effective Vibe config: `$VIBE_HOME/config.toml` when `VIBE_HOME`
is set, otherwise `~/.vibe/config.toml`.

### Owner decisions recorded (8)

D1–D4 are decided (2026-11-29) and recorded in SPEC §8, the README and this file: **D1** default mode `ask`; **D2** the
ordinary Vibe home; **D3** documentation plus optional user-owned settings, with nothing written by the plugin; **D4**
research roles may use Vibe in `ask` mode with OpenCode `edit`/`shell` deny rules, labelled "not enforced read-only".
D4's record is the owner's reply, verbatim: "Yes, use Vibe. Continue". The README no longer describes D4 as open.

### Verification

- `bun test`: 139 tests across 10 files — 138 pass, 1 platform skip (the POSIX process group), 0 fail.
- `bunx tsc --noEmit`: clean. `tsc --noUnusedLocals --noUnusedParameters` over `src` alone: clean (throwaway config, not
  committed).
- Metrics, same counting as earlier rounds (every line of every `.ts` file, comments included):

  | | before this round | after |
  | --- | --- | --- |
  | production | 3,188 LOC / 13 files | 3,314 LOC / 13 files |
  | tests | 3,141 LOC / 15 files | 3,389 LOC / 15 files |
  | runtime deps | 4 | 4 (`@agentclientprotocol/sdk`, `@ai-sdk/provider`, `@opencode/plugin`, `effect`) |
  | dev deps | 2 | 2 (`@types/bun`, `@types/node`) |

- The additions are behaviour, not scaffolding: a fence recheck on two waits, one snapshot check, one unconfirmed-teardown
  retry, one invalidation path, one fall-through, and the reason a fenced turn reports. Nothing was cut from
  user-facing error messages to reach a number.
- The harness now holds one interval for its lifetime: the plugin's shutdown paths poll with unref'd timers so a process
  exit is never delayed, and a test that outlives every other handle would otherwise never see those polls advance. No
  product timer changed.
- Nothing was published or tagged; no `vibe-acp`, OpenCode or model was run; `~/.vibe`, the OS keyring, the T3 state, any
  `vibe-acp.exe` this round did not start, and `~/.t3/ORCHESTRATION.md` were not touched.

### Open items

- **A1, A4, A5, A8, A13 and the live halves of the rest** are still unrun (unchanged).
- **The `_` prefix on the extension methods** is still inferred, not read (unchanged).
- **An unconfirmed Windows teardown needs a human.** Findings 1 and 3 make the plugin refuse rather than start beside a
  tree nobody proved gone; when that refusal appears, something outside this plugin has to release it. No automated
  recovery is attempted, by design.

## Re-check 2 of fix round C2, live gate L0 and the last two fixes (2026-11-29)

Re-check 2 (Oracle, `gpt-6.2-sol` medium, at 5b39ace): go for a read-only probe, no-go for inference until three items
were closed. All three are now closed:

1. **Settings drift during the account preflight (Major)** — fixed in 9b45a45. The latest config snapshot is verified
   again immediately before `session/prompt`. If the model moved during `_identity/read`/`_account/read`, the account
   attestation is dropped and the turn is refused with nothing sent. Test: `test/allowance.test.ts`, "a model switch
   pushed during the account read …".
2. **A stale mapping reloaded after a double storage failure (Minor)** — fixed in 9b45a45. The entry is marked unsafe for
   the process lifetime, `restore()` never rereads the row, and the next turn opens a fresh, seeded session. A later
   successful write clears the flag. Test: `test/sessions.test.ts`, "a stale saved row is never reloaded …", which uses a
   previously saved mapping.
3. **PAYG `bool(payg)` upstream** — resolved by the owner, not by code. Upstream Vibe reports an unknown PAYG value as
   `false`, so the gate cannot distinguish "off" from "unknown". The owner disabled pay-as-you-go in the Mistral account
   ("Payg is off, i have only vibe quota left") and directed: "Keep the existing fail-closed PAYG check. Do not build
   additional billing infrastructure." The gate still refuses anything other than a literal `false`.

Live gate L0 (`docs/gates/L0.md`, 130b3f1) confirmed the `_`-prefixed extension names live, so the open item "the `_`
prefix is still inferred" is closed. It also corrected the identity rule: an id is required, and the Team plan is refused.

Verification at 9b45a45: `bun test` 142 tests, 141 pass, 1 platform skip, 0 fail; `bunx tsc --noEmit` clean.

## Phase D live gates (2026-11-29)

A1–A6 and A8–A12 pass live (`docs/gates/LIVE.md`), including OMO Slim with Vibe `fixer` and `explorer` workers under the
owner's own orchestrator. A7 stays a test gate. Six findings were recorded; four became README limitations (Git Bash
paths, `opencode run` stalls, host plugin reloads, cancelled-turn usage). None is a defect in the plugin's own paths.
The opt-in `VIBE_AGENT_DEBUG` diagnostics were added to produce the lifecycle evidence. All three configuration files are
back to their pre-run hashes, and no test process remains.

## Integration round 2: context metadata, skills, compaction, delegation (2026-11-29)

Sessions were driven through the owner's running Desktop backend against temporary workspaces; every Vibe call used a
`vibe-agent/*` model. Results are in `docs/gates/LIVE.md` (Round 2), environment changes in `docs/CONFIG-CHANGES.md`.

**Context metadata.** The 200 000 every model showed was OpenCode's own `Model.Info.default()`; ACP carries no window.
`src/model/limits.ts` now reads Vibe's `model_catalog_cache.json` (`max_context_length`) and discovery publishes it as
`limit.context`, exact id first, unique alias second, ambiguity and every failure treated as unknown. Live values:
`mistral-large-4-0` 1 048 576, `mistral-medium-latest` 262 144, `zai-glm-5-3` 1 048 576, `zai-glm-5-3-flash` 1 048 576,
`deepseek-v4-1-flash-1017` 1 048 576; output metadata stays OpenCode's 32 000 (Vibe publishes no cap, and no verified Vibe output limit exists). `Default` in the
variant menu means no variant; every other entry is an explicit level. `CATALOG_VERSION` is 2, so a cache from an older
build is discarded.

**Primary vs orchestration.** Ordinary primary use of a Vibe model works and is now documented as supported: the session
answers with Vibe's own tools, skills and MCP servers. What does not work is OMO Slim's *orchestrator role* on a Vibe
model, because that role's value is calling OpenCode's `task`/`read`/`grep`. Title generation and compaction must point at
a non-Vibe model (`agents.title.model`, `agents.compaction.model`), which is a requirement, not a limitation of the
worker path.

**Skills.** Two skills per session (`ponytail-review`, `rust-skills`, ~12.5K input tokens) are caused by the forwarded
prompt, not by Vibe's config: OpenCode advertises a 204-skill catalogue and the `superpowers` plugin prepends a bootstrap
telling the model to load a skill if there is even a 1% chance one applies. Removing `skill_paths` from
`~/.vibe/config.toml` changes nothing, because `~/.agents/skills` is a default Vibe source holding the same skills; that
edit was reverted. The scoped correction is OMO Slim's `skills_include_local: false` on the Vibe-backed roles, applied in
`vibe-test` and dormant until the backend restarts.

**Compaction.** Manual compaction on a Vibe session succeeds (`started` → 52 `delta` → `ended`, `completed`, reason
`manual`), so the summary agent is sound. A project-level `session.compaction.buffer` (threshold ≈ 64 tokens) did not
fire in two workspaces, one of them fresh, while the turn reported 67 674 input tokens. Source analysis afterwards shows
the key was simply wrong: OpenCode 2.4.2 reads `compaction` at the top level (`compaction.auto`, `.buffer` as a share or
a token count, `.keep.tokens`, `.background`), and `session.compaction` is not in that schema. Two compactions exist and
only one is ours: OpenCode's, which fires when the last measured prompt plus an estimate reaches `window - buffer` and
which needs a non-Vibe `agents.compaction.model` because this provider refuses `compaction` requests; and Vibe's own,
always on, with a per-model `[[models]] auto_compact_threshold` in `~/.vibe/config.toml` (default
`min(256000, window - 60000)`, out-of-range values refused).

**Delegation.** Native background delegation is a `job` with `kind: "subagent"`, created by the model-facing `task` tool.
The public surfaces expose `job.list` and `job.cancel` and nothing that starts one; no `subagent`/`delegate`/`spawn`
route exists among the 152 HTTP paths, and the plugin API cannot invoke another tool. A child session from `session/new`
with `parentID` is the transport the host uses, not the mechanism: routing, permissions and job bookkeeping stay with
`task`. Full Vibe-backed OMO orchestration is therefore **deferred**: the only small design would inject a plugin-owned
MCP server over ACP `session/new` (our client sends `mcpServers: []` today) and rely on Vibe honouring it, which is
unverified, while exposing the service password to the model is refused.

**Cancel.** Interrupt retires the child (8 → 10 → 8 `vibe-acp`) and the session answers the next prompt, but the
cancelled turn lands as `finish: "error"`, so a client cannot distinguish a cancel from a failure.

## Package name for publication (checked 2026-11-29)

The agreed name `opencode-mistral-vibe` is **not available**: the npm registry returns 200 for it, owned by
maintainer `sivvis` (`itsSivvis`), repository `github.com/itsSivvis/opencode-mistral-vibe`, latest published
version 0.1.6 on 2026-11-20. That package is a different integration — it registers Vibe through `/connect`, has no
`vibe-acp` and no ACP layer, and installs with `opencode plugin add github:itsSivvis/opencode-mistral-vibe` — so it is
neither this project nor a namespace this project controls.

The package therefore keeps its own name, `opencode-vibe-agent` (HTTP 404 on the registry, available), and `private: true`
stays until publication is explicitly approved. The provider id remains `vibe-agent` in either case, since it is a
protocol identifier rather than a package name.
