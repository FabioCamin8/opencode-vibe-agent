# Oracle re-check: fix round 3 (d70c7b0)

Reviewer: GPT-6.2 Sol, reasoning effort medium. Read-only. `bun test` 188 pass / 3 skip / 0 fail, `tsc` clean.
**Verdicts:** Phase 3 step 0 (fake ACP agent, packaged OpenCode): go with conditions. Live W1–W8: no-go.

Resolved: F3 (ordinary local host), F4, F5 (documented), F7. Partial: F1 (PAYG unverified), F6. Unresolved until
step 0: F2 (the host finalizer deletes the pending request but emits no `permission.replied`; the TUI may keep a stale
card).

## New findings
1. **Blocker (live).** Unknown PAYG passes: billing can miss the 2 s grace (`_account.py:441`) and the gate admits an
   absent budget; upstream also folds a missing PAYG value to `false` via `bool(payg)` (`_account.py:456`). Under the
   owner's no-paid-usage constraint, fail closed on missing or ambiguous billing.
2. **Major.** With the host `machines` flag enabled, native resources carry an environment prefix; the plugin supplies
   the unprefixed path. Keep it disabled in step 0; refuse or resolve natively for supported deployments.
3. **Minor.** Utility updates reach the host before proven close; fenced early returns can skip the cleanup-failure
   throw; discovery scratch removal can replace an existing error.
4. **Minor.** The fake agent writes the entire child environment to `child-env.json`; use a sanitised environment and
   record only asserted variables.
5. **Nit.** Discovery close comment overstates call count; README test inventory still says API keys are refused.

Conditions for step 0: isolated fixture profile, sanitised environment, `machines` disabled, every PLAN criterion
including prompt removal from both UI and pending API after abort, independent `once` approvals, grouped rejection
recorded separately.
