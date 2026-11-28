# Oracle review: Vibe worker implementation (60ea47d)

Reviewer: GPT-6.2 Sol, reasoning effort medium. Read-only. `bun test` 125 pass / 2 skip / 0 fail, `tsc` clean.
**Verdict: no-go for Phase 3.** Addressed by fix round 1 (`d4e1ad4`, `2f78847`, `4d726c1`); re-check pending.

## Blockers
1. **Wire field mismatch (§9.4, W4–W6).** The mapper read `rawInput.file_path`; Vibe 3.1.4 serialises by alias as
   `filePath` (`_effect_models.py`, `poc/logs/n2-acp.log`). Every real file call was refused before OpenCode saw it.
   Test fixtures used the wrong spelling.
2. **Interactive-approval hold only in docs (§9.5, W6, W9).** A mapped `ask` called the live `ctx.permission.assert`
   and could publish a prompt before the packaged-host proof. Cancellation gap between the `external_directory` and
   file assertions.
3. **Keyring origin is not subscription billing (§9.8–9.9, W2).** `ready` accounts with `plan.kind: "api"` were
   admitted, so an API key in the official keyring could reach inference.

## Major
4. Admission marker forgot an ambiguous effect after one refusal, rejected a genuinely appended identical message,
   and stored raw user text (§9.7).
5. A later model request could overwrite the binding used by an active turn's permission checks; half-known workspace
   identity passed (§9.4, §9.6).
6. Windows teardown leaked job handles on success, dropped unconfirmed kills, and did not fence queued or utility turns
   after `session.deleted` (§9.8, W7).
7. Canonicalisation used `existsSync`, so a dangling link could be authorised as a new internal file (§9.4, §9.10).

## Minor
- Effective policy still needs W6 evidence: effective mode, direct and programmatic inventories, hostile workspace
  and trust behaviour, lazy `AGENTS.md` reads and scratchpad access.
- W10: `AcpClient.ended`/`pid` and test-only `ids`/`SHELL_ROUTES` exports remained, contrary to STATUS.

Kept: direct `effect` dependency (justified by production fiber ownership); `poc/` N1–N3 harnesses as research evidence.
