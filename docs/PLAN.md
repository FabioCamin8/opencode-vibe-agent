# Implementation plan: Vibe Worker Provider v0.1.0

Follows `docs/SPEC.md` (v0.4, revision 3; §9 conditions are binding). The previous plan and architecture are in Git
history and at the tag `mcp-bridge-final`. Delegation follows `~/.t3/ORCHESTRATION.md`.

## Phase 1: cleanup and worker (one implementation round)
1. Remove the bridge, sync, log and recovery code, their tests, fixtures and helpers, the bridge-era PoC harnesses,
   `@modelcontextprotocol/sdk` and its lockfile entries, plus every obsolete constant, export, type and config key.
   No flags and no dormant modes.
2. Simplify the retained modules: process (Job Object only, POSIX group), home (one generated home, env policy,
   credential-source scrub), client, catalog (same launcher controls), plugin (header handoff for agent and kind,
   retry veto, `session.deleted`, dispose), model (stream mapping, transcript prompt).
3. New: `acp/turn.ts` (one turn, one child, fence, teardown, admission marker) and `acp/permission.ts` (§9.4 file
   resources, correlation, interruptible assertion, answer choice).
4. Tests: a deterministic fake agent with native tool calls, permission requests, duplicates and aborts; unit tests per
   module; Windows Job Object fixtures. `bun test` and `tsc` clean.
5. Dead-code and dependency review; before/after metrics. The baseline is recorded in `docs/STATUS.md`.

## Phase 2: independent review
GPT-6.2 Sol Medium reviews the implementation against SPEC §9 and W1–W10. Small findings are fixed directly.

## Phase 3: live gates (Windows 11, minimal allowance)

### Step 0: the W6 packaged-host proof — no Vibe, no inference

The approval path is OpenCode's, so it is proven before any Vibe gate and without Vibe: the plugin's `binary` points
at the deterministic fake ACP agent (`test/fake/agent.ts`), the host is a packaged OpenCode on Windows 11, nothing is
sent to a model, and no `vibe-acp` is started. Every criterion is recorded in `docs/STATUS.md` with what was observed:

- `allow`, `deny` and `ask` for `read` and for `edit`, each end to end: no prompt for `allow`, a host refusal with
  feedback for `deny`, and the host's own prompt shown and answered for `ask`.
- Both stages of an external-file authorisation, in order: the `external_directory` assertion for the directory and
  then the file's own assertion, each answered separately — granting the directory must not answer the file.
- The location cases: a session whose directory differs from the host's location is refused, and a nested cwd is
  judged against the project root (a sibling under the root maps to a session-relative resource; a file outside it
  maps to `external_directory` plus its absolute path).
- Parallel prompts: two approvals in flight at once, both visible in the UI and separately answerable.
- Abort while asking: the prompt disappears from the UI **and** from the host's pending-approval API, and the
  assertion finalizer has run.
- A late reply to that request grants nothing: the turn is fenced, no new child is started for it, and nothing runs.
- No approval is saved: no new saved approval or rule appears for that path or directory afterwards.
- The child is gone: the ACP child (the fake agent) has no surviving process, and `dispose` releases the Job
  Object handle.

Only then the Vibe gates:
- W6/W7 on the pinned Vibe: effective config and inventories, file allow/deny/ask, external directory,
  the interruptible assertion with UI cleanup, pre-assignment process trace, and cancel/delete/reload leaving no
  members. W7's evidence is split (SPEC §8): **descendant termination** is the contained Windows process-tree
  fixture (`test/fake/tree.ts`) under the real Job Object code, and **live cancellation** is one permitted live ACP
  operation cancelled — a long generation or a pending file-permission assertion — because shell is disabled
  (SPEC §9.1) and there is no live native command to cancel.
- Then W1–W5, W8: packaged OpenCode install, OMO Slim preset (DeepSeek V4.1 Flash, GLM 5.3 Flash; IDs discovered),
  delegation, streaming and usage, with config backup and restore logged in `docs/CONFIG-CHANGES.md`.

## Phase 4: release preparation
README per the owner's list and the OMO preset example. Update STATUS, then stop for external owner acceptance.
Nothing is published without approval.
