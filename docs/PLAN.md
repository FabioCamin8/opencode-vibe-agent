# Implementation plan: Vibe ACP Adapter v0.1.0

Follows `docs/SPEC.md` v0.5. The file-only worker plan (v0.4) is in Git history; the partial fix round 4 is in
`git stash` "fix-round-4-partial". Delegation follows `~/.t3/ORCHESTRATION.md`.

## Phase A: architecture review
GPT-6.2 Sol Medium reviews SPEC v0.5 for unnecessary restrictions and infrastructure, actual security risks, reuse of
the official runtime, usefulness and maintainability. Owner decisions D1–D3 (SPEC §8).

## Phase B: implementation (one round)
Per docs/research/Y §8: remove `runtime/home.ts`, the tool policy, the admission marker, the file-resource mapping and
wire validation, the utility rejection paths; rewrite `acp/turn.ts` into a persistent session registry and turn runner
and `acp/permission.ts` into the relay (§4.2); keep client, catalog, convert, language-model, prompt (fallback only),
redact, job, process (simplified), locate, cleanup. Reuse the stashed PAYG fail-closed check. Deterministic tests for
every (T) criterion. Dead-code and dependency review; before/after metrics.

## Phase C: independent review of the implementation
GPT-6.2 Sol Medium against SPEC v0.5 and A1–A13; small findings fixed directly.

## Phase D: live gates (Windows 11, minimal allowance)
Step 0 (no Vibe, no inference): fake ACP agent in an isolated packaged OpenCode profile for A11 prompt and abort
behaviour. Then A1–A10, A12 with real Vibe and OMO Slim; config backup and restore in `docs/CONFIG-CHANGES.md`.

## Phase E: release preparation
README per SPEC §7, STATUS; stop for owner acceptance. Nothing is published without approval.
