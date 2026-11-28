# SPEC v0.4: Vibe Worker Provider (v0.1.0), revision 3

Status: **approved for implementation.** The [revision 2 re-check](reviews/2026-11-28-oracle-worker-rev2.md) gave a go,
with conditions. **§9 lists those conditions, and they override any earlier section where the two differ.** This file
replaces SPEC v0.3 (the MCP bridge), which remains in Git history and at the tag `mcp-bridge-final`.

History: revision 2 was proposed after review of revision 1. The owner approved the reduced scope on 2026-11-28. Revision 1 (`3037460`) got the
verdict "blocker" in [the Oracle worker review](reviews/2026-11-28-oracle-worker-architecture.md): five blockers, four
majors and one minor. This revision narrows the design so that each finding is either closed by construction or made
an explicit, tested refusal.

This design supersedes MCP-bridge architecture "A" (SPEC v0.3), whose implementation is kept at the local tag
`mcp-bridge-final`.

Evidence. Prior observations: research U, V, W, X; POC N1–N3, P1/P2; G5. Those are evidence about Vibe 3.1.4 and the
old configuration only. Everything in this document about the worker is **proposed behaviour** until the W gates (§8)
pass.

## 1. Why the bridge architecture is being replaced

| Complexity in the bridge architecture | Cause | In the worker |
| --- | --- | --- |
| MCP server, bearer, routes, generations, fencing | Vibe reaches host tools only through MCP inside `run_typescript`, under a 60 s budget (B1, research J) | gone: Vibe uses its native tools |
| Park-and-resume, frozen cohorts, step boundaries | OpenCode executes tools between model steps, while Vibe expects synchronous results | gone: tools are provider-executed |
| Lost-request journal, unknown outcomes, reconciliation | a host call can outlive the 60 s budget | gone: no host tool calls |
| Cross-harness history fingerprinting and durable record | the replacement prompt had to rebuild Vibe's view | gone: one fresh Vibe session per turn (§3.1) |
| Diagnostic log sink with redaction and containment | it carried bridge bearers and tool data | gone. A small bounded sanitiser stays at the user-facing error boundary |
| Native-tool denial | OpenCode had to be the only executor | a small allowed native surface, each effect approved by OpenCode (§4) |
| Windows tree cleanup | Vibe leaves orphans after cancel (N3) | kept: Job-Object-only, hard kill on every stop |

Rows 1–3 come from Vibe's runtime itself (B1 is upstream issue mistralai/mistral-vibe#1692), combined with the
requirement that OpenCode execute every tool. No OpenCode change removes them. Row 4 came from the public Plugin API,
which has no provider-owned execution identity. Row 7 is inherent to Vibe on Windows.

## 2. Comparison with existing integrations

| | Bridge (current) | **Worker (rev. 2)** | T3 Code | pi-vibe-acp 0.3 | OpenCode #65489 (open) | OpenCode #58782 (merged) |
| --- | --- | --- | --- | --- | --- | --- |
| Tool owner | OpenCode via MCP | Vibe native, small allowed set | Vibe native | Vibe native | agent native | OpenCode via in-process MCP |
| Permission | native denied | allowed set: each effect → OpenCode `assert`, everything else `never` | policy ladder, `allow_once` | auto-approve | `assert` per request | OpenCode tools only |
| Extensions (MCP, skills, hooks) | n/a | refused in v0.1.0 | user's | user's | CLI's | none |
| Process | enumeration teardown | Job Object, hard kill | kill after a 15 s cancel | POSIX group | SIGTERM | SDK |
| History | durable journal | fresh session per turn plus transcript | session/load | session/load | new conversation | park/resume |

Pi offers no capability that OpenCode V2's public Plugin API lacks for this design (W). #65489 shows the shape of
forwarding requests. Its internal integration and option fallback are not evidence for this plugin's contract.

## 3. Worker architecture

```
OMO agent (model vibe-agent/<model>) ── model.request hook: agent id + kind → provider options
   │  doStream(prompt, abortSignal, headers: session id)
   ▼
VibeLanguageModel ─► Turn (one per admitted primary request)
                       ├── fresh vibe-acp child in a Job Object, cwd = session location (local only)
                       ├── ACP: initialize → session/new → set model/thinking/mode → prompt → (cancel)
                       ├── permission callback ─► acp/permission.ts ─► interruptible assert (Effect API, abortSignal)
                       └── stream: text, reasoning, provider-executed tool-call (on first sight) + one result, usage, finish
```

### 3.1 Turns, history and retries (M3)
- **One fresh Vibe ACP session and child per admitted primary turn.** The prompt is a delimited transcript of the
  visible OpenCode history: system content, then user, assistant and earlier tool results as text, then the new user
  message.
  - No warm session state, prefix hashing, `session/load` or fork.
  - Vibe tool results from earlier turns are text only. Nothing is ever re-sent as a tool RPC.
  - The cost is a re-read transcript per turn, which is acceptable for OMO task delegation, typically one turn per task.
- **Retry veto kept.** The `session.hook retry` hook returns `{retry: false}` for this provider. Every model ID
  registered is a Vibe model, so the decision is made per request (the claude-agent pattern).
- **No implicit resumption.** If the previous turn of a session ended interrupted (abort, error or crash) after a
  native call had started, a new turn is admitted only when the request ends with a new user message. Otherwise the
  stream fails with a clear error. This is in-memory only. After a host restart the transcript rule still prevents tool
  re-sending, and the model sees the earlier results as text.
- **Utility requests** (title, summary; request kind comes from the hook) run in their own child. Every native tool
  there is `permission = "never"`, the refusal path proven in G5, and the permission callback rejects. Utility turns
  never execute anything.

### 3.2 Streaming and usage
- A Vibe tool call is emitted **once** as a provider-executed `tool-call` as soon as its ID and input are known, and
  once as `tool-result` or error at `completed`/`failed`. Duplicate IDs, out-of-order updates and missing terminal
  states are handled deterministically: never two calls, and an unterminated call becomes an error at finish. This
  keeps a pending approval correlated in the UI (B4), and avoids the duplicate-call stop seen in #65489.
- Usage is `PromptResponse.usage`, passed through unchanged. Missing usage is reported as missing, not as zero.

### 3.3 Cancellation and process cleanup (B4, M2)
- **Abort** sends `session/cancel`, fences the turn so no further permission answer reaches Vibe, interrupts every
  pending assertion of this turn (§4.3), and then **always terminates the Job Object**. The same applies to stream
  close, `session.deleted`, plugin dispose and host exit. There is one bounded teardown, and no wait on an unbounded
  RPC.
- **Windows containment**:
  - an unnamed Job Object with `KILL_ON_JOB_CLOSE`, a non-inherited handle and neither breakaway flag;
  - assignment verified before the first ACP byte is written;
  - **fail closed** if Bun FFI is unavailable, assignment fails, or a parent job forbids it.
- Launch race: Bun cannot spawn suspended. The child receives no ACP input, and therefore can run no tool, before
  assignment is verified. Gate W7 must show that `vibe-acp` creates no child process before its first ACP message
  (pinned version 3.1.4). If that check fails, a native suspended launcher is required before release.
- Scope, documented: the job contains the child's process tree, not processes started through another service.
- POSIX: the child runs in its own process group and is killed with it. Windows 11 is the primary supported platform.
- The CIM/PowerShell/taskkill enumeration fallback is removed.

### 3.4 Agent binding and location (M1)
- The public `model.request` session hook passes the **effective agent ID, request kind and a per-request
  correlation id** into provider options (provider-scoped headers), as #65489 does. The id is generated per request
  and is the only key of the handoff: the hook records exactly one binding under it, the provider consumes (deletes)
  that entry on ingress, and a missing or already-consumed id is refused. Two requests on one session — a primary turn
  and a title, say — therefore cannot read each other's binding. Every `assert` carries that agent and the bound
  location. A request without a valid binding fails closed.
- The child's cwd is the authoritative session location from `ctx.session.get`. A remote or ambiguous location is
  refused.

### 3.5 Agent instructions
OpenCode puts AGENTS.md, environment and the OMO agent prompt in the request's system content, so the transcript's
system block carries them. Vibe keeps its own default system prompt. `include_project_context = false` and nothing is
trusted, so a repository `.vibe/` never loads (G5). The read scope of Vibe's built-in lazy AGENTS.md injection with no
trust is checked in W6 rather than assumed.

## 4. Permission design (no second permission engine)

### 4.1 Allowed native surface for v0.1.0 (B1)
Only these Vibe tools may act, and every effect is decided by OpenCode:

| Vibe tool | Vibe setting | OpenCode `assert` |
| --- | --- | --- |
| `read_file` | `permission = "ask"` | `read`, resource = the exact file path |
| `write_file`, `edit` | `permission = "ask"` | `edit`, resource = the exact file path |
| `bash` / Windows shell | `permission = "ask"`, empty allowlist **via the env layer** (§4.4) | `shell`, resource = the raw command; only under the §4.2 rule |
| any path outside the workdir | `outside_workdir = "ask"` | `external_directory`, resource = the absolute path, in addition to the tool's own action |

Everything else is `permission = "never"`, using the G5-proven call-time refusal: `grep`, `todo`, `skill`,
`web_fetch`, `web_search`, `ask_user_question` and `task`.

The user-input capability is not advertised. Subagents, background processes, connectors and `auto_worktree` are off.
The process routes are not reachable without background processes. The surface is verified positively and negatively
in W6, as a tool inventory plus direct and programmatic refusal.

**Runtime-owned state exception (documented).** Vibe's own scratchpad lives in a system temp directory outside the
workspace and is allowed by Vibe before policy evaluation (`utils.py:285`). It is runtime state, not a workspace
effect. It is listed as the one explicit exception, and the documentation says that a read-only role can still change
Vibe's own temporary notes.

### 4.2 Shell, only where it is exactly equivalent (B3)
An OpenCode `assert` on a raw command string is not the same as OpenCode's own shell checks (scanner, directory
requests, unverifiable-input refusal). The worker therefore enables shell only for agent rule shapes where the result
is provably the same:
- **No pattern-specific `shell` rules.** The effective agent and session rules, read via `ctx.agent.get` and
  `ctx.session.get`, have a single effect for every command.
  - Uniform **allow**: every Vibe command is allowed, as in OpenCode. Saved "always" rules are allows and cannot change
    that.
  - Uniform **ask**: every command asks. `save` is never supplied, so no new pattern is stored.
  - Uniform **deny**: the bash tool is set to `never` for that turn.
- **Any pattern-specific shell rule** in the effective rules: the turn is **refused at start** with an explicit
  "unsupported for Vibe workers" error naming the agent.
- Approved commands are not confined by file rules. The documentation says this plainly, as OpenCode's own shell does.
- **Fallback if W6 cannot demonstrate this**: ship v0.1.0 with shell disabled, and document it.

### 4.3 Answers, aborts and late replies (B4)
- Each request is matched by ACP session and tool-call ID to the call announced in the stream. The target in
  `_meta.required_permissions` or the tool input must equal the call's own arguments. On any mismatch, missing target
  or unmapped tool, the answer is `cancelled`.
- Allowed → `allow_once`. Denied → `reject_once`, and **the turn is stopped** when OpenCode's decision ends the step
  (a plain rejection). Vibe's fixed `reject_once` feedback cannot carry OpenCode's message; a correction from OpenCode
  is passed into the transcript of the next turn. The worker never selects `allow_always`, permanent or path-scope
  options, and never supplies `save`.
- **Interruptible assertion:** the assertion runs through the public Effect plugin API as a turn-owned fiber, and the
  fence interrupts and joins it on abort, stream close, `session.deleted` and dispose, so the host's finalizer runs
  and removes a pending approval. **Authorization is OpenCode's own:** the plugin neither evaluates rules nor
  suppresses or rewrites a prompt, so an `ask` that the host's effective policy resolves may be published as
  OpenCode's own approval prompt. That path is supported only after the packaged-host proof (§9.5), which is the
  first Phase 3 gate and has not run.

### 4.4 Home and effective configuration (B2)
- There is one plugin-owned `VIBE_HOME`. **The plugin owns and generates `config.toml` in full**, as today.
  - It refuses unexpected executable content: `hooks*`, `plugins/`, `skills/`, `tools/`, `agents/`, `mcp_servers`
    entries.
  - Trust files are deleted on start.
  - The incoming `VIBE_*` variables and interpreter/loader overrides are scrubbed (kept from `home.ts`).
- **The policy keys are pinned in the child environment**, which ranks above every TOML layer and skips migrations:
  `VIBE_TOOLS` is a JSON object of tool tables (permissions, an empty bash and Windows-shell allowlist), plus the
  scalar `VIBE_*` keys from §4.1. No bash allowlist appears in TOML, so neither migration, including the separate `find`
  insertion, has anything to rewrite.
  - W6 reads the **effective** settings in the pinned runtime: the shell allowlists, the approval mode selected over
    ACP, and each tool's permission. It fails if they differ.
- **Vibe MCP servers, skills, hooks and plugins are not supported in v0.1.0.** They start or read before any approval:
  hooks and MCP discovery run at session start, and the skill resolver returns ALWAYS. The README explains why, and
  what a future version would need.
- `~/.vibe` is never read or written. Authentication is Vibe's own keyring flow.
- Rollback: remove the plugin and its home.

### 4.5 Managed deployments (B5; owner decision 1)
The owner set the scope to local, non-managed deployments: *where an applicable policy is detected and cannot be
respected, fail closed; do not claim support for managed deployments.*
- After `session/new`, the worker calls Vibe's official `identity/read` and `account/read` ACP extensions. If either
  reports an organisation or workspace, or a plan the vendor documents as managed, it refuses.
- No registry, credential store, cache or private endpoint is inspected.
- Vibe reports no positive "unmanaged" signal, so the README states that an organisation policy applied silently by
  Vibe is outside the supported scope, and is not detected beyond those signals.
- This follows the owner's decision. The reviewer's stricter alternative, refusing whenever unmanaged status cannot be
  proven, would refuse every deployment.

## 5. Removal map (complete cleanup, no flags, no dormant modes)

| Item | Action |
| --- | --- |
| `src/bridge/*`, `src/sync/*`, `src/log.ts` | remove |
| `src/acp/sessions.ts` | replace with `acp/turn.ts`: one turn, one child, fence, teardown |
| `src/acp/permission.ts` | new: the §4 table, request matching, interruptible assert, answer choice |
| `src/acp/client.ts` | simplify; keep bounded stderr and error sanitisation at the user boundary |
| `src/runtime/process.ts` | Job-Object-only and POSIX group. Remove enumeration, snapshots and PID-identity code |
| `src/runtime/job.ts`, `locate.ts` | keep (provenance and validation) |
| `src/runtime/home.ts` | keep the guards, scrub and generation. Remove per-session homes, the prompt file and the bridge tool tables. Add the env policy |
| `src/catalog.ts` | keep, under the same startup restrictions (no-inference discovery) |
| `src/model/*`, `src/plugin.ts`, `src/config.ts` | adapt and prune: request-kind and agent handoff, retry veto, stream mapping |
| `@modelcontextprotocol/sdk` and its lockfile entries | remove |
| tests `bridge`, `cohort`, `loss`, `recovery`, `log`, `test/lib/bridge.ts` | remove |
| other tests, the fake agent and harness | adapt: native tool calls, permission requests, aborts, duplicates |
| `poc/g5_denial.ts`, `prompt_g5*.txt`, `turn_mcp.py`, `mcp_server.mjs` | remove (kept under the tag). Sanitised evidence stays in docs |
| `docs/SPEC.md`, `docs/PLAN.md`, README | rewrite for the worker. Old docs, research and reviews keep a "superseded" header where needed |

Target: about 2,000 production LOC. This is a measurement after cleanup, not a goal pursued at the cost of guards.

## 6. Functionality lost (accepted)

- OpenCode tool parity, OpenCode MCP servers and plugins on tool execution (`tool.execute.*`).
- Vibe MCP servers, skills, hooks and plugins (v0.1.0).
- Grep/glob/web tools in Vibe. The worker searches with shell where shell is allowed, otherwise with read.
- Pattern-specific shell rules for Vibe workers, which are refused.
- Any plugin-side control over an `ask` outcome: the host's policy and its own approval prompt own it, and the
  packaged-host proof (W6) is what would confirm the prompt and its finalizer under interruption.
- Warm Vibe sessions, `session/load`, fork and synchronized compaction.
- Vibe-backed orchestration and recursive delegation.

## 7. Supported roles

| Role | Rules | Support |
| --- | --- | --- |
| Explorer / read-only | read allow; edit deny; shell deny | full |
| Implementer / fixer | read and edit allow or ask; shell uniform allow or ask | full |
| Documentation | read and edit per rules; shell any uniform rule | full |
| Any role | pattern-specific shell rules | refused |

The final role list is confirmed against the pinned OMO Slim preset in W4.

## 9. Binding implementation conditions (revision 3, from the rev. 2 re-check)

1. **Shell is disabled in v0.1.0, unconditionally.** `bash`, `git_bash` and `powershell` are set to `never`, with their
   allowlists pinned empty. §4.2 is withdrawn: a uniform rule shape is not equivalent, because the host scanner, the
   external-directory checks and the unverifiable-input refusal would all be skipped. Shell may return only through a
   proven host-backed preflight for the actual interpreter, command and cwd.
2. **Positive native catalogue.**
   - `enabled_tools = ["read_file", "write_file", "edit"]`.
   - Explicit `never` for every other known native or provided route: `grep`, `todo`, `skill`, `web_fetch`,
     `web_search`, `task`, `ask_user_question`, `scratchpad`, `cron`, the shell keys above, and project/session routes
     if offered.
   - File-tool allowlists pinned empty.
   - Client capabilities advertised are none: no fs, terminal, elicitation, or session/project listing.
   - W6 records the compiled direct and programmatic inventories.
3. **Utility profile:** a separate child environment with `enabled_tools` naming only a harmless non-existent entry and
   every route `never`. The permission callback rejects. An empty `enabled_tools` is *not* deny-all, so it is never used.
4. **File resources in OpenCode's native forms** (mirror `packages/core/src/file-access.ts`):
   - targets are canonicalised (realpath of the file, or of its parent for a new file) against the bound session location;
   - an inside file is a workspace-relative, slash-normalised resource;
   - an outside file needs an `external_directory` check on its directory glob, plus the tool action;
   - a target that is not canonical, is ambiguous, or does not match the announced tool input is refused.
   Requests are correlated to the preceding `tool_call` update (ACP session plus call ID, matching `rawInput`). With
   nothing preceding, the request is refused.
5. **Interruptible assertion** through the public Effect plugin entry. A turn-owned fiber is interrupted and joined on
   abort, fencing, dispose and session deletion; only the fiber that completes deregisters itself, so overlapping
   assertions stay reachable, and every terminal path (clean finish, prompt failure, abort, deletion, dispose, ACP
   close) runs the same join. **Authorization is the host's, not the plugin's:** each mapped file action is asserted
   with `ctx.permission.assert` against OpenCode's effective policy, which may publish OpenCode's own approval
   prompt. The plugin does not scan rule effects at ingress and does not rewrite an `ask` through the `evaluate`
   hook: the host builds policy from agent and session rules plus saved approvals, the location used by `agent.get`
   need not be the one the assertion uses, and a later hook can flip the outcome, so neither a scan nor a hook can
   guarantee that no prompt is published. Packaged-host proof is part of W6 and is **the first Phase 3 gate, not yet
   run**: stop while asking removes the UI request, parallel approvals are handled, a late reply reaches no Vibe
   process, no save is persisted. Interactive approval is therefore supported only once that proof passes; until
   then the README and STATUS say so plainly and no claim of proven behaviour is made.
6. **Agent, kind and correlation-id handoff through provider-scoped headers** in the `model.request` hook, the same
   pattern as the existing kind header. The id is generated per request, the hook records one binding under it and the
   provider consumes that entry on ingress, so a missing or already-consumed id is refused and two requests on one
   session cannot share a binding. All of them are bound to session and provider on ingress. A missing, invalid,
   remote or ambiguous location is refused. Every assertion uses the same location-bound context.
7. **Crash-safe admission.**
   - Before the first effect is permitted, a minimal durable in-flight marker is written to public plugin storage:
     session ID, turn ID, and a hash of the admitted prompt. It is cleared when the turn finishes cleanly.
   - On the next request for that session, a present marker admits the turn only if the prompt extends the marked
     prompt with a new user message. Otherwise the request is refused with a clear "send a new message to continue"
     error.
   - The retry veto stays.
8. **Launcher controls shared by turns and discovery:**
   - generated home;
   - scrub of the `VIBE_*`, interpreter and loader variables, **and of every provider credential source that selects
     a different billing path** (`MISTRAL_API_KEY` and any other key or endpoint variable Vibe's selection reads, plus
     dotenv);
   - pinned official credential mode, checked before inference, otherwise refused;
   - effective-mode pin;
   - Job Object (fail closed).
   The adapter never reads or copies credentials.
9. **Managed policy and allowance:** select the final model, thinking level and approval mode **first**, then call
   `identity/read` and `account/read`, then decide the allowance, all before the first prompt. The order is part of
   the gate: Vibe builds `AccountView` from the session's *active* model (`_account.py:402` answers `unavailable` when
   `is_active_model_mistral()` is false, and a `ready` view is only built for the Mistral backend), so a read before
   the selection describes the previous model — the stale-lookup case. Refuse on an organisation, a workspace, a
   status Vibe does not report as ready for the selected model, a plan kind other than `chat`, an `apiKey` view whose
   scope is not `vibe`, a `budget` view with `paygEnabled`, and on a failure of either call. A subscription login is
   itself a Vibe-scoped key (`vibe/setup/auth/api_key_persistence.py` → `set_api_key_in_keyring`; `_KEY_SCOPES` maps
   `AccountPlanKind.CHAT` to `"vibe"`), so the gate admits a `vibe`-scoped key and an absent `apiKey` (user token),
   and refuses every other scope. Pay-as-you-go is refused because usage past the allowance would be billed instead
   of paused. The order, the provider check and the fixtures that pin every direction are recorded in
   `docs/STATUS.md` (fix round 3). What the gate does not check — the remaining allowance — stays documented.
10. **Lazy AGENTS.md reads and the scratchpad:** W6 establishes the open roots with no trust and what the lazy hook
    returns. If content is returned without a host read decision, restrict it (for example `include_project_context`
    or the hook surface) before enabling reads. The scratchpad tool is `never`. The file-route scratchpad exception
    remains documented and is tested for symlinks and utility turns.

## 8. Acceptance criteria for v0.1.0 (replace R1–R8 and G5–G7)

Additions from the rev. 2 re-check: exact install provenance; pre-assignment process tracing for turn and discovery
launches; stale home replacement; all three shell keys pinned; effective tool and programmatic inventories for primary
and utility turns; relative file denies and external-directory globs; crash-safe admission; and the
credential-origin check before live W2.

Each gate needs **new** evidence on the worker; earlier observations are context only.

| Gate | Requirement | Evidence |
| --- | --- | --- |
| W1 Install | Ordinary OpenCode V2 install from a path; provider registered natively, no wrapper LLM | real packaged OpenCode on Windows 11 |
| W2 Auth, allowance, usage | official runtime only; usage passed through, missing ≠ zero; clear setup/quota/rate errors; no paid fallback, no account switching, no retry after an ambiguous effect | one live inference; injected errors in fixtures; static audit of env and endpoint overrides |
| W3 Models | dynamic models and thinking levels; stale, empty and invalid catalogues handled | live discovery without inference; mocks |
| W4 OMO delegation | unchanged OMO Slim parent delegates to Vibe workers in two independent locations; read-only role denial honoured; one completion per task | real OpenCode + OMO preset, one real inference path; deterministic worker for parallel timing |
| W5 Streaming | text, reasoning and tool calls exactly once; failures, missing results, cancellation | mocks plus one real wire trace and host UI |
| W6 Permissions | effective-config check (allowlists, mode, permissions); tool inventory; direct and programmatic refusal of the "never" set; allow, deny and ask per tool family; external directory; shell rule-shape gate; abort while asking, late reply, no save; hostile project, home and env; refusal of managed identity (mock) and malformed requests | pinned live Vibe plus mocks |
| W7 Windows lifecycle | no child before the first ACP message; containment of nested children; FFI and assignment refusal; cancel, delete, reload and crash leave no members within a stated bound | **descendant termination** comes from the contained Windows process-tree fixture (`test/fake/tree.ts`: a grandchild, and a root that exits first) under the real Job Object code, joined by the committed fence and teardown fixtures; **live cancellation** comes from cancelling one permitted live ACP operation — a long generation or a pending file-permission assertion — because shell is disabled (§9.1) and no live native command exists to cancel. The spawn-to-assignment trace is part of the same gate |
| W8 Isolation and rollback | no `~/.vibe` read or write in a controlled fixture profile; OpenCode/OMO config backed up and restored exactly | fixture profile with an access trace; docs/CONFIG-CHANGES.md |
| W9 Docs | README per owner list, OMO preset, supported tool/platform/role matrix, refusal conditions, differences from Claude Agent | static review |
| W10 Code health | no bridge or recovery remnants; dead-code and dependency review; before/after metrics; `bun test` + `tsc` clean | static checks |
