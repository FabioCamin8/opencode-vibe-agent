# Oracle review — SPEC v0.1 + blocker B1 (codex gpt-6.2-sol medium, 2026-11-28)

Source-verified against pinned mistral-vibe v3.1.4 (e76235b2) and POC P1–P3. Reviewer edited no files.

## Blockers
1. B1 confirmed for ACP+MCP. Both MCP registration paths publish tools `programmatic`; the Unified runtime's whole-program budget is hardcoded at 60 s; ACP has no knob; `tool_timeout_sec` is a separate transport timeout. Vibe pauses its own approval timer, but an OpenCode permission prompt happens *inside* the MCP call and consumes the budget. P3: connection closed at 60 s while the handler ran to 75 s.
   Refs: harness/.../vibe/_host.py:5745; vibe/app_server/_runtime.py:2223; harness/core/src/core/tools/execution/batch.rs:636.
2. App-server client tools inherit B1: `callId`, `tools/cancel`, 600 s executor timeout, but the stdio definition has no `modelAccess`; runtime builds tools with default `programmatic`, so the 60 s outer budget still applies. Definitions are fixed at init and tied to declared Agent Plugins (bad fit for OpenCode per-request tool sets). The agent socket supports direct exposure + configurable timeout but is hidden/experimental, Unix-socket, Windows unverified. Mistral's acceptance statement covers ACP; allowance attribution on app-server paths unverified.

## Major
3. Park/resume needs an observable batch boundary (emitting `tool-calls` on the first callback can strand siblings) and a stable upstream invocation id: Vibe retries after transport disconnect (harness/.../vibe/_mcp_pool.py:99), and per-inbound-request UUIDs would then double-execute side effects. Verify cancel-while-permission-pending leaves no stale replies/side effects.
4. Top-level `system_prompt_id` goes through a template lookup and falls back to the stock prompt on the Unified path; the agent-profile path loads a file (vibe/app_server/_runtime.py:303; harness/.../_system_instructions.py:448). `<opencode-system>` as user content has no system priority. Disable project-context injection; explicitly disable Vibe subagents and background processes (default on, separate flags from `enabled_tools`, vibe/core/config/vibe_schema.py:1440). Verify the actual published tool surface.
5. Helper requests (title/compaction/generate) in the primary home can change persisted defaults: serialize primary turns per session; run helper kinds tool-less in disposable state. Treat Vibe history as a cache of OpenCode history; rebuild from canonical transcript after interruption without re-executing tools; fork-based recovery only after proving checkpoint mapping.
6. Windows cleanup: module-level registry does not survive re-import; async shutdown cannot complete in `process.on("exit")`. Bind cleanup to plugin disposal; test reload + forced parent exit; verify no descendants after EOF grace + tree-kill.

## Minor
7. Usage baselines per Vibe session generation, reset on counter regression, charge each increment once. `usage_update.size` = compaction threshold, not raw context window. Defer all-model probing/persistent discovery cache. Re-measure discovery overhead (~2 extra requests x ~28k prompt tokens in P3) with final prompt/tool set.

## Recommendation
Option (e): keep production implementation paused; file upstream issue for supported direct host tools over ACP with configurable deadline, stable invocation ids, cancellation. (a) documented 60 s limit fits only a restricted PoC and fails permission/build/delegation requirements. (b) pending marker moves results to a later model turn, changes cancel semantics, risks duplicates. (c) retains the blocker and adds lifecycle + allowance uncertainty. (d) ACP fs/terminal covers only Vibe-native I/O, needs a second permission mapping, leaves arbitrary OpenCode tools on MCP.
