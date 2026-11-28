# Oracle re-check: fix round 1 (4d726c1)

Reviewer: GPT-6.2 Sol, reasoning effort medium. Read-only. `bun test` 161 pass / 3 skip / 0 fail, `tsc` clean.
**Verdict: no-go for Phase 3.** Addressed by fix round 2 (`6692b07`..`3743eb6`); re-check pending.

## Original findings
B1 wire input resolved; M7 dangling leaf resolved; W10 exports resolved. B2, B3, M4, M5, M6 partially resolved.

## Remaining findings
1. **Blocker.** The ingress `ask` scan cannot guarantee no prompt: the host's assertion policy also uses session rules
   and saved approvals, `agent.get` may load another location, and a later `evaluate` hook can flip ask back.
   Orchestrator decision: remove the scan and hook; file actions use OpenCode's own `ctx.permission.assert`, which may
   prompt; support is conditional on the W6 packaged-host proof run first in Phase 3 with a fake ACP agent.
2. **Blocker.** The billing gate validated the account read before final model selection; Vibe can select another
   provider for the final model.
3. **Major.** The ingress scan rejected ordinary turns under stock `*.env` read asks and OMO baseline asks, and scanned
   title/compaction.
4. **Major.** The first completed assertion cleared all tracked fibers.
5. **Major.** Utility sessions shared the primary permission callback.
6. **Major.** A resolved response was treated as clean regardless of stop reason or outstanding tool calls; utility and
   discovery discarded unconfirmed teardown.
7. **Major.** The handoff binding was session-keyed between `model.request` and `doStream`.
8. **Minor.** W7 asked for a live native command while shell is disabled.

Residuals noted: `apiKey` absence is not positive attestation of a user token; plan kind `chat` includes the free tier
and establishes plan family, not remaining allowance.
