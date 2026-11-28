# Oracle review 2 — architecture options after B1 (codex gpt-6.2-sol medium, 2026-11-28)
Read-only against pinned sources, the installed OMO bundle and the PoC logs. No new live runs. The reviewer saw ARCHITECTURE-OPTIONS.md including the N2/N3 addendum.

## Blockers
1. Option B can bypass OpenCode permissions. Vibe's own resolver settles calls before ACP asks: `read_file` defaults to `always` (vibe/core/tools/builtins/read_file.py:43), and the bash allowlist resolves first (bash.py:1094; vibe/app_server/_runtime.py:3248). Mitigation: explicit per-tool `ask`, clear inherited grants and allowlists, and prove every enabled native op reaches OpenCode first. Call-time denial of native tools is also a release gate for A.
2. B's shell mapping changes rule meaning. OpenCode V2 checks action **`shell`** (not `bash`), one resource per parsed command plus a separate `external_directory` request, and refuses unscannable commands when a shell deny exists (packages/core/src/shell/permissions.ts:27; file-access.ts:233). A whole-command resource lets a broad allow hide a denied segment. Re-creating OpenCode's shell parsing and path authorization in the provider would be a second interpretation of the policy. **Disqualifying for B at the proposed fidelity.**
3. A and B both inherit the bridge lifecycle blocker. Vibe abandons the call at 60 s while OpenCode can still commit the result or side effect afterwards, so the transcripts diverge. A reconnect duplicate is source-backed (_mcp_pool.py:99), and an inbound UUID is not a stable identity. Prove the batch boundary and request identity, or fail closed on ambiguous repeats. OpenCode's committed result is authoritative when rebuilding the Vibe session.

## Major
- Background delegation survives B1 in either option (subagent.ts:131; session/execution/subagent-report.ts:128; run-coordinator.ts:135; OMO adapter dist/index.js:47116). OMO's optional `acp_run` blocks and is a different path. A parent's dispatch can itself time out on an approval wait or once earlier effects have spent the budget.
- A's concrete losses are long foreground shell runs (before OpenCode's 2-min background handoff), slow webfetch, user MCP, `question`, delayed permission answers, and several fast calls exhausting the cumulative budget. `shell(background: true)` returns promptly and wakes later (shell.ts:59).
- `ctx.permission.assert` is a genuine OpenCode check when given faithful inputs (session, agent, `source` correlated to the tool row) (core permission.ts:286). A plain decline ends the step in local execution, so returning ACP `reject_once` and continuing changes behaviour. `save` persists project grants (permission.ts:371): answer Vibe with `allow_once` only, and leave `save` empty where the equivalent scope cannot be proven.
- `providerExecuted` records but cannot stop a process or prevent a second side effect. Snapshot attribution is unproven: the start snapshot runs concurrently with inference, and the end snapshot can include concurrent children's changes or miss post-cancel work (step.ts:77, 271; revert.ts:32).
- Native execution skips the formatter, cooperative file locks, per-edit diff metadata, read-triggered nearby AGENTS.md discovery, OMO tool hooks, and OpenCode's managed shell (process capture, cancel, background handoff, completion wake; the shell daemon uses PTY pipes). LSP diagnostics are a TODO in pinned edit/write, so they are not a regression.

## Minor
- Qualify the cost claims: P3 (4 requests, ~115k tokens, first-use MCP call) and N1 (4 requests, ~114k, 3 native calls) show discovery overhead, not a fixed per-call surcharge. The 3.1.5 tag still has the budget.
- C violates ownership. T3's `fs:false/terminal:false` is scoped to its Vibe flavour. The 45 s cap covers delegate/thread waits, and T3 also has a longer human wait (`request_secret`).

## Recommendation
**A with documented limits; production stays gated.** Update SPEC for call-time denial of still-visible native tools and the cumulative budget. Keep the upstream draft focused on direct host tools, stable invocation identity and cancellation.
Minimal Windows 11 verification before shipping any tool surface:
1. Call-time denial of Vibe-native execution and project overrides. OpenCode still supplies the agent's instructions, skills, MCP and permissions.
2. Unchanged OMO parent + Vibe-backed child: dispatch, explicit shell backgrounding, completion wake. The child outlives 60 s, and each wake is delivered once.
3. Mixed parallel calls, a late approval or result, reconnect after dispatch, cancel while awaiting approval, reload with a running child. No repeated side effects, stale approvals, orphans, or resumed history that contradicts OpenCode.
