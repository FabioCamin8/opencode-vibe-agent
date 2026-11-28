# Implementation plan

Follows `docs/SPEC.md`. Correct this plan when evidence invalidates it. Delegation per `~/.t3/ORCHESTRATION.md`
(implementation: Vibe deepseek-v4-1-flash-1017 thinking=max; reviews: Codex gpt-6.2-sol medium, Claude Opus 5.5 medium).
Test classes: **M** mocked, **P** protocol (real vibe-acp, no or minimal LLM), **L** live OpenCode/OMO.

## Phase 0 — Spec review (checkpoint 1)
- [ ] Architecture review of SPEC.md by gpt-6.2-sol medium (Oracle) and claude-opus-5-5 medium (Council), with research docs.
- [ ] Resolve findings; owner sign-off only for product/policy items.

## Phase 1 — Protocol PoC (`poc/`, Node/Bun scripts, real vibe-acp) — gates G1, G3, G4, G5, G2
1. Scaffold package (TypeScript, bun test), deps: `@opencode/plugin@2.4.2`, `@ai-sdk/provider@3.0.8`, ACP TS SDK, `@modelcontextprotocol/sdk`.
2. `poc/probe.ts`: spawn vibe-acp with a temp VIBE_HOME + generated config; initialize; session/new; dump configOptions (models, thinking per model, context size) — G1 part 1, catalog facts. No LLM call.
3. `poc/turn.ts`: one minimal prompt ("reply OK"), record stream updates + usage; snapshot billing before/after (owner billing view) — G1, G2.
4. `poc/bridge.ts`: bridge MCP server with tools `echo`, `slow(ms)`, `parallel_a/b`; prompt Vibe to call them; measure parking 90 s and 10 min, cancellation mid-call, list_changed handling, event ordering — G3, G4.
5. `poc/bypass.ts`: ask Vibe to run bash / write a file / list tools; workspace with a hostile `.vibe/config.toml` — G5.
Exit: written PoC report `docs/POC.md` with raw logs (secrets redacted). Checkpoint 2 review if any gate fails or design changes.

## Phase 2 — Minimal plugin through OpenCode — gate G6
6. `src/plugin.ts`, `runtime/*`, `acp/*`, `bridge/*`, `model/*` minimal: primary kind, fresh sync only, tools, streaming, usage deltas.
7. Install as local plugin path in `~/.config/opencode/opencode.json` (log in CONFIG-CHANGES.md); verify model list via `opencode models`; `opencode run -m vibe-agent/<id>` with a tool-using prompt in a scratch workspace; OpenCode permission deny test.
8. Dogfood: route one small real task of this repo to a Vibe-backed OMO fixer in an isolated test session.

## Phase 3 — Full lifecycle (checkpoint 3 review)
9. Sync record + decide (catch-up/continue/changed/fresh), kinds (title/generate/compaction), resume via session/load, idle shutdown, session.deleted cleanup.
10. Catalog discovery + cache + reload; variants from advertised thinking levels.
11. Cancellation, crash recovery, error mapping, Windows tree kill + orphan checks, hot reload.
12. Regression tests (M with fake ACP agent; P with real vibe-acp gated by env flag).

## Phase 4 — Acceptance (checkpoint 4 review)
13. OMO test preset `vibe-test` (DeepSeek V4.1 Flash, GLM 5.3 Flash across roles/advertised efforts); owner scenario list; concurrency, worktrees, background delegation, orchestrator-on-Vibe sessions, switching providers.
14. Allowance verification record; COMPATIBILITY.md; README (install/config/troubleshooting/rollback).
15. Restore owner config (keep `vibe-test` preset non-default); verify original workflow; final review by both models.
