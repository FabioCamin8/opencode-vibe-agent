# SPEC v0.5: Vibe ACP Adapter (v0.1.0)

Status: draft for independent review, 2026-11-29. Replaces SPEC v0.4 (the file-only worker), which the owner rejected
on 2026-11-29 as having drifted from the approved direction (docs/STATUS.md, "Owner decisions, 2026-11-29"). v0.4 and
the earlier bridge SPEC remain in Git history (`mcp-bridge-final` tags the bridge). Evidence: docs/research/Y (T3 Code,
pi-vibe-acp, Vibe 3.1.4 permissions, persistence, caching), N1–N3 (native tools), V (programmatic surface), X
(permission mapping).

## 1. Product

An OpenCode V2 provider plugin that runs the official Mistral Vibe runtime (`vibe-acp`) over ACP as a practical coding
and research agent, comparable to T3 Code's Vibe integration. Vibe keeps its own agent loop and its native
capabilities: shell, file operations, search, agent context and `AGENTS.md`, skills, MCP, sessions and caching. The
plugin handles only the integration OpenCode cannot do itself, and leaves optional Vibe configuration to the user
through official Vibe mechanisms.

Out of the box: ordinary plugin install, provider registration, dynamic model and reasoning-effort discovery, official
Vibe authentication and allowance, direct assignment to OMO Slim agents, parallel independent sessions and worktrees,
streaming, available usage, cancellation, reliable Windows process cleanup.

Not in v0.1.0 (documented): OpenCode tool parity for Vibe's silent operations (§4.3), skills/MCP bridges or import from
OpenCode, configuration sync or management, transcript synchronisation beyond the divergence fallback (§3.3), fork,
provider switching mid-session with shared history, crash recovery beyond `session/load`, managed/organisation
deployments, client fs/terminal capabilities.

## 2. Principles

1. Prefer official Vibe behaviour over reproducing it. A README instruction beats custom code when the practical
   result is equivalent.
2. The plugin writes no Vibe configuration. It never answers a permission request with a persistent grant.
3. OpenCode evaluates every Vibe approval request through its own policy (§4). Nothing is presented as enforced that is
   not enforced; what bypasses OpenCode is documented plainly.
4. Fail closed only where the owner's constraints require it: credentials and billing (§5), containment (§3.4).
5. No second permission engine, no agent harness, no flags or dormant modes.

## 3. Architecture

### 3.1 Process and session
- One `vibe-acp` child per OpenCode session, spawned lazily on its first request, kept alive across turns, inside a
  Windows Job Object (kill-on-close) or a POSIX process group, assigned before the first ACP byte.
- One persistent ACP primary session per OpenCode session (`session/new` with the session's directory as `cwd`).
  `clientCapabilities` advertises no fs or terminal (Vibe keeps its native tools, as in T3 Code).
- The child uses the user's ordinary Vibe home (`~/.vibe`, or `VIBE_HOME` when the user set it). No generated home,
  no `VIBE_TOOLS` policy, no trust-store handling. Vibe's own write-backs (session logs, migrations, `active_model`)
  happen as they do for T3 Code and the Vibe CLI; documented (§6).
- Environment: inherited, minus `MISTRAL_API_KEY` (so the official keyring credential is used, §5). Nothing else is
  rewritten.
- Plugin storage keeps `opencodeSessionId → {vibeSessionId, historyHash}` so a restarted plugin can `session/load` the
  same Vibe session (supported by Vibe 3.1.4, research Y §4).
- Several children may share the Vibe home concurrently; Vibe's per-session leases make that safe (research Y §4).

### 3.2 Turns
- The model, reasoning effort and approval mode are applied with `set_config_option` before each prompt (T3 Code's
  pattern), so a value changed by another session sharing the home is corrected before use.
- Each turn sends only the latest user message. Vibe keeps the history, so the provider-side prefix cache is reused
  across turns.
- Request kinds come from the `model.request` hook (per-request header, consumed once). `title`, `compaction` and
  `generate` requests run in a second ACP session in the same child, in `ask` mode, with every permission request
  rejected; this keeps them out of the primary session's history. Vibe's silent read-only operations (§4.3) may still
  run there; documented.

### 3.3 History divergence (the only fallback)
The plugin stores a hash of the message prefix Vibe has seen. If an OpenCode request does not extend that prefix by
appended user content (edit, revert, compaction, fork, provider switch), the plugin ends the Vibe session and starts a
new one seeded with a rendered transcript of the OpenCode history, then continues normally. The first request after a
fallback is not cache-warm. No other recovery exists.

### 3.4 Cancellation and cleanup
- Cancel: `session/cancel`, then terminate the child's Job Object after a short grace (N3: a cancelled native command
  can outlive the cancel). The next turn respawns the child and `session/load`s the same Vibe session. History and the
  provider-side cache survive; only the process is new.
- `session.deleted`, plugin dispose and child crash terminate the job. Kill-on-close covers a plugin crash.
- No Vibe process this plugin did not start is ever signalled.

### 3.5 Streaming and usage
ACP updates map to OpenCode stream parts once each: text, reasoning, provider-executed tool calls (announced on first
sight, settled on completion), usage. `PromptResponse.usage` is cumulative per session; per-turn usage is the
difference. `usage_update.size` is Vibe's compaction budget and is not reported as the context window.

### 3.6 Models and efforts
Discovered from the installed runtime through a throwaway session with a short TTL cache; never hard-coded. The
discovery session sends no prompt.

## 4. Permissions

### 4.1 Ownership
Vibe owns tool execution and decides which operations need approval (its approval modes). Every approval request Vibe
sends (`session/request_permission`) is relayed to OpenCode's own `ctx.permission.assert`. OpenCode evaluates the
effective agent and session policy and saved approvals, and shows its own prompt when its policy says `ask`. The plugin
answers Vibe `allow_once` on allow, `reject_once` on deny, cancelled on abort. It never answers `allow_always` or
`allow_always_permanent`, so no grant reaches the user's Vibe config.

### 4.2 Action names
Each request is relayed under OpenCode's native action name where one exists, so ordinary OpenCode rules apply:
`write_file`/`edit` → `edit`; `bash` → `shell`; `grep` → `grep`; `web_fetch` → `webfetch`; `web_search` →
`websearch`; `read_file` → `read`; a Vibe `outside_directory` scope → `external_directory` first; any other tool
(MCP tools, skills, `task`, others) → `vibe` with the tool name in the resource. Resources are the paths, command or URL
from Vibe's request, slash-normalised relative to the session directory where inside it. This is a naming of the
request, not an evaluator: OpenCode decides. Parity with OpenCode's native tools (shell command scanning, pattern
semantics) is not claimed.

### 4.3 What OpenCode does not see
Operations Vibe performs without asking never reach OpenCode: in-workdir reads, allowlisted bash commands (Vibe's
read-only defaults, even in `ask` mode), process output/list/stop, scratchpad reads, and whatever the selected Vibe mode
auto-approves (`accept-edits`: in-workdir edits; `auto-approve`: everything). The README states this plainly.

### 4.4 Approval mode
The approval mode is a per-model option (`mode`: `ask`, `accept-edits`, `smart-approve`, `auto-approve`), settable per
OMO agent through ordinary OpenCode model options. Default: `ask` (OWNER DECISION D1, §8). In `ask` mode every
non-silent operation is relayed, so an OpenCode `allow` rule passes without a prompt and a `deny` rule refuses it.
`smart-approve` uses a Vibe utility model call (counts against the allowance); documented.

### 4.5 Read-only roles
A read-only OMO role (e.g. explorer) is supported in `ask` mode with OpenCode `edit`/`shell` deny rules: Vibe's asked
edits and commands are refused by OpenCode. Silent reads and allowlisted read-only commands still run. A read-only role
configured with `accept-edits` or `auto-approve` is not read-only; documented as unsupported.

## 5. Credentials and billing (owner-approved 2026-11-29)
- Authentication stays inside the official runtime: the plugin never reads, stores or forwards a credential.
  `MISTRAL_API_KEY` is removed from the child's environment so Vibe uses the official keyring sign-in.
- After the final model is selected and before the first prompt of each child, the plugin reads Vibe's
  `identity/read` and `account/read` and requires: status `ready`; plan kind `chat`; an API-key view absent (user
  token) or of scope `vibe`; no organisation or workspace tenancy; a budget view with `paygEnabled === false`. Missing
  or unknown values fail closed. Pinned Vibe derives `paygEnabled` with `bool(payg)`, so `false` is the strongest
  evidence available; the owner keeps PAYG disabled in the account settings.
- Honest ACP client identity; no paid-API fallback; no retry of a turn whose outcome is unknown (host retry veto).
- Remaining allowance is enforced by Vibe; the plugin reports Vibe's errors as they are.

## 6. Documented limitations
Vibe's silent operations (§4.3); session-grouped approval feedback (no OpenCode `source`); Vibe writes to its own home
(`active_model`, migrations, session logs) as it does under T3 Code; the user's Vibe defaults, skills, MCP servers and
hooks apply to every Vibe-backed agent; history divergence starts a new Vibe session (§3.3); cancel restarts the child
(§3.4); compaction of a Vibe-backed session triggers the divergence fallback; local, non-managed deployments only.

## 7. README scope
Install and sign-in; assigning Vibe models to OMO Slim agents (preset with DeepSeek V4.1 Flash and GLM 5.3 Flash, IDs
discovered); approval modes and permission ownership (§4) including what OpenCode does not see; read-only roles;
configuring Vibe skills and MCP with official Vibe mechanisms; Vibe limitations incl. B1 (MCP host tools programmatic
only, 60 s); config touched and rollback; differences from the Claude Agent provider.

## 8. Owner decisions (material tradeoffs)
- **D1 default approval mode.** Recommended: `ask`, so OpenCode rules govern every operation Vibe asks about, with no
  prompt where OpenCode already allows. Alternative: Vibe's default `accept-edits`, where in-workdir edits bypass
  OpenCode.
- **D2 shared Vibe home.** Recommended: the user's ordinary home, as T3 Code does; Vibe may rewrite `active_model` in it
  and concurrent sessions re-apply their own model before each prompt. Alternative: a plugin-owned home, which loses the
  user's skills, MCP and sign-in unless the user copies them.
- **D3 silent operations.** Recommended: document them (§4.3). Alternative: the user opts in to Vibe's own
  `[tools.read_file] permission = "ask"` and an empty bash allowlist in their Vibe config, documented in the README; the
  plugin does not write it.

## 9. Acceptance criteria (v0.1.0)
Deterministic tests (fake ACP agent) cover every item marked (T); live gates on Windows 11 with the owner's Vibe
allowance (L) use minimal prompts, with OpenCode/OMO config backed up and restored (docs/CONFIG-CHANGES.md).

- **A1 Install and registration (L).** Ordinary OpenCode V2 plugin install; the provider and its discovered models
  appear without a wrapper LLM.
- **A2 Discovery (T, L).** Models and reasoning efforts come from the installed runtime; no prompt is sent.
- **A3 Auth and billing (T, L).** §5 accepted and refused cases; a refused account never reaches a prompt.
- **A4 OMO Slim (L).** Two agents assigned DeepSeek V4.1 Flash and GLM 5.3 Flash; delegation from the orchestrator
  works.
- **A5 Coding worker (L).** In a disposable repository a Vibe-backed agent searches, edits a file and runs the test
  command, streaming its output.
- **A6 Persistent session (T, L).** A second turn sends only the new user message to the same Vibe session; usage shows
  cached input tokens; after a plugin restart the session is `session/load`ed.
- **A7 Divergence (T).** An edited or compacted history starts a seeded new session; no duplicate history.
- **A8 Parallel sessions (L).** Two sessions in two worktrees run concurrently without interference.
- **A9 Streaming and usage (T, L).** Text, reasoning, tool calls once each; per-turn usage is the cumulative delta.
- **A10 Cancellation and cleanup (T, L).** Cancel during a long native command ends the turn, leaves no live job member,
  and the next turn resumes the same session; delete and dispose leave no member; no foreign `vibe-acp` touched.
- **A11 Permissions (T, L).** In `ask` mode a Vibe edit request reaches OpenCode as `edit`; an OpenCode `deny` refuses it
  and an `allow` passes without a prompt; an `ask` shows OpenCode's prompt, and aborting the turn removes it from the
  pending list and the UI; no `allow_always*` answer is ever sent; the user's Vibe config gains no permission grant.
- **A12 Title and compaction (T).** Served by the secondary session; its permission requests are refused; the primary
  session's history is unaffected.
- **A13 Documentation.** README per §7; STATUS and CONFIG-CHANGES current.
