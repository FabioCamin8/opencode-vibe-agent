# Oracle re-check: fix round 2 (03fc61f)

Reviewer: GPT-6.2 Sol, reasoning effort medium. Read-only. `bun test` 168 pass / 3 skip / 0 fail, `tsc` clean.
**Verdicts:** fake-agent W6 packaged-host proof: go with conditions. Live inference: no-go.

Resolved: R3 (scan removed), R5 (utility callback), R7 (per-request handoff), R8 (W7 split).
Partial: R1 (host-owned approval, W6 evidence pending), R2 (credential route), R4 (join), R6 (cleanup failures).

## Remaining findings
1. **Blocker (live).** The credential gate refuses any `apiKey` preview, but pinned Vibe 3.1.4 subscription access is a
   Vibe-scoped key: `_account.py` maps `AccountPlanKind.CHAT` to key scope `"vibe"` ("Vibe keys read the chat plan").
   CLI OIDC is behind `VIBE_CLI_OIDC_ENABLED`, which the launcher refuses. The documented login is refused by
   construction. Orchestrator reading: require plan kind `chat` with key scope `vibe`; refuse other scopes.
2. **Major.** OpenCode's assertion finalizer deletes the pending request but publishes no event the client uses to
   remove the prompt; W6 must check the visible card and the pending API after abort.
3. **Major.** Ingress does not require canonical host and session location equality; `assert` closes over the host's
   location. Internal/external classification is cwd-based, while native OpenCode treats the project root as internal.
4. **Major.** `joinFibers` clears before waiting; overlapping terminal paths can skip an in-progress join; permission
   admission stays open after completion.
5. **Minor.** No `source` on assertions; rejection feedback groups under an undefined message.
6. **Minor.** Discovery and utility cleanup failures can be masked.
7. **Nit.** PLAN does not separate the fake-agent proof from live Vibe gates.
