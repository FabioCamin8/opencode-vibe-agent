# Host-tool bridge: research and acceptance notes

Working notes from building and verifying the `hostTools` bridge (`feat/host-tool-bridge`, PR #2). They exist so the
next iteration does not re-derive them. This file is not a specification: `docs/ARCHITECTURE.md` is, and where the two
disagree the architecture document wins. Everything below was established against the real runtime, not the fake,
unless a line says otherwise.

## What was built

An opt-in `hostTools` allowlist (default absent = off, byte-identical to 0.1.1) that exposes OpenCode native tools
inside a Vibe-hosted ACP session. Only `subagent` is bridged. Vibe spawns a stdio MCP bridge script that parks each
call over a per-generation named pipe; the plugin holds the park bound to session, execution and generation, injects
it into the running turn as a tool-call part without `providerExecuted`, and resolves it through an in-turn
continuation. The child's result later arrives as a wake: a framed prompt delivered to the same Vibe session.

## Contracts verified against the runtime

- **No plugin deadline exists, and none may be invented.** Vibe bounds every MCP call at a fixed 60 s
  (`vibe/core/config/models.py:258`, `_MCPBase.tool_timeout_sec`); an ACP-declared server gets no override.
- **Cancellation is reactive.** The MCP SDK sends `notifications/cancelled` at that 60 s bound with reason
  `"timed out after 60s"`, so abandonment is driven by the event, never by a timer of ours.
- **An abandoned permission waiter can still execute a late `allow`.** That is why an expired park must abort the
  step; it is not enough to drop the result.
- **Identity is the notification id**, carried `session.hook("context")` -> `event.options` -> `providerOptions`
  -> `doStream`. It equals the inbox, message and outbox id for one job generation.
- **Permission contract B.** Admission answers `allow_once` for announced `mcp_opencode_host.<tool>` only, reads no
  policy and registers no hooks; the native tool's own assert on the decoded input is the single authority.
  Denials and refusals cross the MCP boundary as `isError:true` results, never JSON-RPC errors, because Vibe flattens
  a JSON-RPC error into `mcp_transport_failed` and drops the text.
- **Continuation matching.** A request is the continuation when its **last `role:"tool"` message, wherever it sits**,
  carries the park's injected id, and the native result is read from that same message. Position is not what makes
  replayed history harmless: retirement does. A park leaves the registry the moment it resolves or is abandoned, and
  `host-N` ids are unique within a generation, so a historical result can only name a park that is already gone.

## Two defects that only a live run exposed

### 1. The four-way deadlock (`8ad23dd`)

The provider stream was welded to the ACP turn, so the host could not end the step until the stream closed, the
stream waited on the turn, the turn waited on the `tools/call`, and that call waited on a continuation that only a
closed step could carry. Vibe's 60 s MCP bound was the only thing breaking the cycle: observed as
`park.abandoned {"reason":"cancelled"}` at **59.989 s**. The fix closes the stream at the park's injected `finish`
with reason `tool-calls` and lets the turn continue detached inside `session/prompt`; `continueTurn` rebinds the next
request's stream as the sink. After the fix, inject -> continuation -> resolve is **103 ms**.

### 2. A failed cleanup deleted the provider (`f0402df`)

`discover()` withheld a catalogue it had already produced whenever removing its scratch directory threw. On Windows a
background child that inherited that directory as its cwd makes the removal throw `EBUSY`, so a hygiene failure became
no provider, no route, and every prompt failing `provider.no-route` — silently, because the refresh was
`Effect.catchCause(() => Effect.void)`. Pre-existing 0.1.1 behaviour, not introduced by this branch. The catalogue is
now served and the failure is reported as `discovery.cleanup`; a refresh that genuinely fails reports
`discovery.failed` with its cleanup cause, except when the failure is a teardown stop.

## Live acceptance evidence

| Run | What it proves |
|---|---|
| slice 3 (`s3park`) | pre-fix failure: park abandoned `cancelled` at 59.989 s |
| slice 4 (`s4park`) | park resolves in 103 ms, `turn.ended fenced:false`, one 3.1.4 turn |
| slice 5 (`s5accept`) | two rounds, two wakes: one delegation prompt; two notifications for one child, distinct ids; each delivered as exactly one framed prompt (7 ms, 3 ms); both answered; one session reused; no duplicate user message |
| `s7m315` | the same two-round scenario under Vibe **3.1.5**: 5 pass / 0 fail / 1 skip |
| socket slices 1-3 | 39 checks on the transport: authentication, two concurrent transports, mid-park transport death, cancel racing a reply, unknown-tool vs refusal shapes, `ok:false` cannot surface as success |

## Re-running acceptance

The rig is checked in at `tools/acceptance/run-acceptance.mjs` (node builtins only, no dependencies). It copies the
plugin `src/` and `node_modules/` into a run directory, boots a real OpenCode server, drives a real `vibe-acp`, and
prints a verdict. It never writes to the plugin worktree.

```bash
node tools/acceptance/run-acceptance.mjs --target real --vibe-home real \
  --plugin-root <worktree> \
  --vibe-acp <path-to-vibe-acp.exe> \
  --model vibe-agent/deepseek-v4-1-flash-1017 \
  --label <name> --out <run-dir> --deadline-ms 205000 --port 4790
```

`--park-only` stops after the park leg; `--mode 2` selects the plugin-shaped flow; `--child-hold-ms` controls how long
the scripted child stays silent.

Budget: **one delegation prompt plus the wake turns it provokes**, per run. `--park-only` spends exactly one. Do not
retry with a second prompt; a failed run is information.

### Traps, all paid for once

- **vibe-acp's journal is vacuumed.** Its unified session store publishes a new journal segment per turn and deletes
  older ones (`_discard_all_but_newest` on every publish). A census that reads it at collect time sees only the last
  turn and mispairs notifications. Snapshot each prompt at first observation instead; that is what the rig does now.
- **`/api/provider` is not a success signal.** It is `{"data":[]}` even on a fully working run; the provider publishes
  models to the session, not to that endpoint. The real failure signature is `session.execution.failed` with
  `provider.no-route` plus `park.refused {"reason":"no live turn"}`.
- **Disk.** C: filling up kills the run at the plugin copy step (about 226 MB needed per run). Keep `--out` on a drive
  with room.
- **Pin the model.** The real profile's `active_model` is an alias-only block and can be rewritten by ordinary use;
  pass `--model vibe-agent/<explicit catalog id>` so the run does not depend on it.
- **Vibe 3.1.5.** Bench a 3.1.5 binary by installing the wheel
  (`pip install <wheel>` into a venv, then `Scripts/vibe-acp.exe`) — it works in-host, but the earlier discovery
  failure never reproduced, so nothing claims 3.1.5 was "fixed".
- **Teardown.** The rig re-execs a listener; kill the process tree and confirm the port is free, or the next run fails
  to bind.

## Host assumptions verified only against the fake

Four, each named with its mitigation in `docs/ARCHITECTURE.md` §6: the `context` hook channel, the payload shape of
`inbox.enqueued`, the payload shape of `permission.asked`, and the exact shape of the continuation request. Two of
them are exercised end to end by the live runs above; the other two are the ones to watch if a host upgrade breaks
wakes.

## The wake arrives on a turn boundary, not inside one

A wake is a new framed prompt for the same Vibe session, so it cannot land while the delegating turn is still
open. Observed live on 2026-12-01, first run where the child was itself a Vibe agent: the parent called the bridged
`subagent`, the child (agent `general`, `vibe-agent/deepseek-v4-1-flash-1017`) ran four `bash` calls and answered
`(a) D:\worktrees\…\t3-fd46c5dc… (b) feat/host-tool-bridge (c) 2`, the child's `turn.ended` was `fenced:false`, and
`wake.enqueued` fired — but the parent had blocked in an in-process wait for the result, so its turn never ended and
the wake stayed queued. A model that waits inside the turn cannot be woken by the host; only ending the turn lets the
wake in. That is the design (§3.9), not a defect, but it is the failure mode to expect when a parent agent is told to
sit and wait.

## Open product questions

1. The steer compromise: a continuation that also carries a promoted user message resolves the park and sends that
   message to Vibe as a separate prompt in the same provider request; its answer is not re-streamed into the turn.
2. Pending wake ids live in memory; a restart drops an undelivered wake.
3. Whether 3.1.5 support gates a release or is a separate question. 3.1.4 is the installed baseline and passes.
4. `f0402df` changes shipped 0.1.1 semantics and is revertable as one commit.

## What is disposable

Everything these notes replaced was a research side effect and has been deleted: proof-of-concept copies, full
OpenCode source checkouts, evidence logs and per-run directories. None of it is needed to continue; all of it is
regenerable from the commands above plus the public repositories. Do not hoard run directories — the numbers that
matter are in this file and in the PR description.
