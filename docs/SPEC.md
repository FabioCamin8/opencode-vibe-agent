# SPEC v0.5 (revision 1): Vibe ACP Adapter (v0.1.0)

Status: revision 1 after the GPT-6.2 Sol Medium architecture review of 2026-11-29 (verdict: go with changes;
docs/reviews/2026-11-29-oracle-architecture-v05.md). Replaces SPEC v0.4 (the file-only worker), which the owner
rejected on 2026-11-29 (docs/STATUS.md, "Owner decisions, 2026-11-29"). Earlier SPECs are in Git history. Evidence:
docs/research/Y (T3 Code, pi-vibe-acp, Vibe 3.1.4 permissions, persistence, caching), N1–N3, V, X.

## 1. Product

An OpenCode V2 provider plugin that runs the official Mistral Vibe runtime (`vibe-acp`) over ACP as a practical coding
and research agent, comparable to T3 Code's Vibe integration. Vibe keeps its own agent loop and native capabilities:
shell, file operations, search, agent context and `AGENTS.md`, skills, MCP, sessions, compaction and caching. The
plugin does only the integration OpenCode cannot do itself and leaves optional Vibe configuration to the user through
official Vibe mechanisms.

Out of the box: ordinary plugin install, provider registration, dynamic model and reasoning-effort discovery, official
Vibe authentication and allowance, direct assignment to OMO Slim agents, parallel independent sessions and worktrees,
streaming, available usage, cancellation, reliable Windows process cleanup.

Not in v0.1.0 (documented): enforced read-only roles (§4.5); OpenCode native-tool parity (§4.3); skills/MCP bridges or
imports; configuration sync or management; title/compaction/generate served by Vibe (§3.3); fork and provider switching
with shared native history; crash recovery beyond `session/load`; OMO host tools (e.g. `task_report`) inside Vibe;
managed/organisation deployments; client fs/terminal capabilities.

## 2. Principles

1. Prefer official Vibe and OpenCode behaviour over reproducing it; a README instruction beats custom code when the
   practical result is equivalent.
2. The plugin writes no Vibe configuration and never answers a permission request with a Vibe grant.
3. OpenCode evaluates every approval request Vibe sends (§4). Nothing is presented as enforced that is not enforced;
   what bypasses OpenCode is documented at setup.
4. Fail closed only where the owner's constraints require it: credentials and billing (§5), containment (§3.4).
5. No second permission engine, no agent harness, no flags or dormant modes.

## 3. Architecture

### 3.1 Process and session
- One `vibe-acp` child per OpenCode session, spawned lazily, kept alive across turns, inside a Windows Job Object
  (kill-on-close) or a POSIX process group assigned before the first ACP byte.
- One persistent ACP session per OpenCode session (`session/new`, `cwd` = the session directory).
  `clientCapabilities` advertises no fs or terminal, so Vibe keeps its native tools.
- The child uses the user's ordinary Vibe home (`~/.vibe`, or the user's `VIBE_HOME`). No generated home, no tool
  policy, no trust-store handling. The environment is inherited minus `MISTRAL_API_KEY`; Vibe still selects the
  credential itself (it may load its own home `.env`), and §5 checks what it selected.
- Plugin storage keeps `opencodeSessionId → {vibeSessionId, seen, messages, inflight}` (`seen` = the count and hash of
  user messages already delivered; `messages` = how many user messages the Vibe session has accepted, one per prompt).
  `inflight` is written **before** a prompt is sent, carrying the `messages` count it starts from, and is replaced by
  the new `seen` and `messages` as soon as Vibe's first notification that can only follow an accepted prompt arrives:
  Vibe journals the user message and echoes it as a `user_message_chunk` before it runs anything, so a turn cut off
  mid-flight leaves a row that already says what was delivered. Only acceptance is recorded, never dispatch: the one
  error taken as "nothing ran" is a request JSON-RPC rejects before dispatch (`-32600`, `-32601`, `-32602`), whose
  marker is removed so those messages are sent again. Every other outcome leaves the marker, because the outcome is
  unknown: an abort, a fence, a runtime that died, and any code Vibe can raise *inside* a turn — rate limit,
  configuration, conversation limit, context too long, refusal, compaction failure (`vibe/acp/exceptions.py:1-30`).
  A row that still carries `inflight` is never resumed on trust. The saved session is reopened with `session/load` and
  the marker is settled against that replay, which proves delivery only when the replay ends with exactly the payload
  the marker describes **and** holds one user message more than the marker started from — the count is what tells a
  repeated message apart from the request that never arrived. Then the counts catch up and the turn continues on that
  session with only the messages it adds. A replay that does not prove it keeps the safe refusal with an explanation,
  because a compacted or trimmed replay lacks what would show the arrival, absence is not proof of non-delivery, and a
  row written before the count was kept cannot be settled at all. Nothing is resent and no marker is cleared without
  that evidence, and a recovery that cannot be recorded refuses the request instead of running on a count storage never
  took. After a plugin restart the same Vibe session is reopened with `session/load`; replayed updates are suppressed
  except for this check; a busy lease (another live owner) or a missing saved session is reported clearly.
  The turn is refused before anything is sent when the marker itself cannot be written.
- Prompts for one session are serialised. Different sessions share the Vibe home through Vibe's per-session leases;
  two sessions in the same checkout are the user's responsibility (use worktrees).

### 3.2 Turns
- While idle, the plugin applies `model`, then `thinking`, then `mode` with `set_config_option` and checks the returned
  effective values. The first negotiation of each ACP child writes `model` and `thinking` even when they already match:
  Vibe keeps both in the shared user configuration, so an unwritten value is another session's pick and can become this
  one's effective value before the turn runs. A write leaves the session owning the model, and the level only for the
  model it landed on; a model switch, `session/load` and an unsolicited `config_option_update` write the level again,
  while later turns that repeat the same values skip both. `mode` is the session's own and stays conditional. Vibe
  persists model and thinking as the user's defaults (documented, §6).
- The first prompt of a Vibe session carries the OpenCode system/role instructions for the task, followed by the user
  input. Later prompts carry every user input admitted since the last delivered one, in order (normally one message).
  Vibe keeps the history, so the provider-side prefix cache is reused.

### 3.3 Utility requests
OpenCode `title`, `compaction` and `generate` requests are not served by Vibe in v0.1.0. The `model.request` hook marks
the request kind in a request header; a non-primary request reaching the provider fails with a clear error naming the
OpenCode setting to change. The same hook writes the effective agent and the serving plugin generation, which is what a
cached language model routes by (§3.8). The README configures OpenCode's title and compaction agents to a non-Vibe
model. Vibe compacts its own session history natively.

### 3.4 History lineage (the only fallback)
If an OpenCode request does not extend the delivered user messages (edit, revert, fork, provider switch, host
compaction), the plugin starts a new Vibe session seeded with the OpenCode messages rendered as plain text (the
existing `model/prompt.ts` render), and the stream begins with a short visible notice that the Vibe session was
restarted. The first request after that is not cache-warm. No other recovery exists.

### 3.5 Cancellation and cleanup
- Cancel: `session/cancel`, wait for the prompt to settle (bounded). If it does not settle, or the job still has a
  member other than `vibe-acp`, or membership cannot be read, terminate the job; the next turn respawns the child and
  `session/load`s the session. A prompt with an unknown outcome is never resubmitted; the cancelled turn, its external
  effects and a cache hit are not guaranteed.
- `session.deleted`, dispose and child crash terminate the job; kill-on-close covers a plugin crash. No Vibe process the
  plugin did not start is ever signalled.

### 3.6 Streaming and usage
ACP updates map to OpenCode stream parts once each: text, reasoning, provider-executed tool calls (announced on first
sight, settled on completion), usage. `PromptResponse.usage` and the `usage_update` `_meta` counters are cumulative for
the session. A turn reports two different kinds of number, because OpenCode reads two different things from one message.

`outputTokens` is the turn's accumulated output: the difference from a baseline initialised at `session/new` or
`session/load`, tolerant of absent counters, errors and resets. Output does not repeat from call to call, so this is
also its consumption.

`inputTokens` is context occupancy, not consumption. OpenCode shows occupancy from one assistant message's token sum and
compacts on that same anchor (`packages/tui/src/util/session.ts:46-60`,
`packages/core/src/session/compaction.ts:1178-1202`), so its own Claude Agent provider reports the final API call's input
there and sums only the output (`packages/core/src/plugin/provider/claude-agent/language-model/usage.ts:44-55`). This
plugin reports the final *internal* call's prompt and cache read the same way: the delta between the two `usage_update`
snapshots that bracket that call, accepted only when it reproduces `usage_update.used`, which is Vibe's own measurement
of its newest call (`vibe/app_server/_unified_harness_backend_adapter.py:19252-19261`, whose docstring says the
cumulative counters "climb past the window on their own"). When that check fails, when no measurement was reported, or
when a counter reset, the prompt stays unknown rather than being guessed.

Consequences, stated rather than worked around: `cacheWrite` is never reported (Vibe publishes no cache-write counter);
`usage_update.size` is Vibe's compaction budget and is not reported as the context window; and accumulated input and
cache consumption cannot travel beside occupancy through this interface, because OpenCode offers one `tokens` object for
both. The reported occupancy is close to, not identical with, the meter's sum while a turn's accumulated output is part
of that sum.

### 3.7 Models and efforts
Discovered from the installed runtime through a throwaway session with a short TTL cache; never hard-coded; no prompt.
Each model's context window is read from Vibe's own catalogue, `<vibe home>/model_catalog_cache.json`
(`max_context_length`), because ACP publishes none and `usage_update.size` is the compaction budget (§3.6). An exact id
wins; a unique alias is accepted; an id claimed by several entries with different windows counts as unknown. Every
failure — no file, unreadable, malformed, unusable size — leaves OpenCode's own default rather than a guess, and nothing
is inferred. Output metadata is OpenCode's default 32 000 because Vibe publishes no cap; no officially verified Vibe output limit
exists, so the figure is metadata for the host, never a capability claim. Advertised thinking levels are exactly the
ones Vibe reports, with `Default` meaning no variant. `CATALOG_VERSION` is bumped whenever the shape changes, so a cache
written without limits is discarded instead of served.

### 3.8 Plugin reload and generation routing
OpenCode caches one language model per location and serves it again after this plugin's hooks are replaced, so a model
created by a retired generation would otherwise run on a disposed runtime
(`packages/core/src/aisdk.ts:270-271,337-338`). Each activation therefore registers its runtime in a module-scope
router under a fresh generation id, and the `model.request` hook — which OpenCode reads from the live generation on
every request (`plugin/hooks.ts:88-96`, `session/model-request.ts:355`) — writes that id into a provider request header.
The language model holds no runtime of its own: it resolves the generation per request, which keeps locations and
sessions isolated. A request that no live generation backs is refused with a message stating that nothing was sent.
Each generation still owns its children, permissions and storage. Disposal retires the generation before it disposes
the runtime, and a stale finalizer cannot remove a newer registration of the same id. A reload still ends a turn that
was running: the models are routed, the interrupted stream is not resumed.

## 4. Permissions

### 4.1 Ownership
Vibe owns tool execution and decides which operations need approval. Each `session/request_permission` is correlated
with its `tool_call` by session and `toolCallId` and relayed to OpenCode's `ctx.permission.assert` with the effective
OpenCode agent and session. OpenCode evaluates its policy and saved approvals and shows its own prompt on `ask`. The
plugin answers Vibe `allow_once` on allow, the reject option on deny or user decline, cancelled on abort. It never
answers a session or permanent grant and never sets `save`.

### 4.2 Relay
The action is OpenCode's native name where a verified mapping exists, taken from the runtime-announced tool name:
`write_file`, `edit` → `edit`; `bash`, `process.start` → `shell`; `grep` → `grep`; `web_fetch` → `webfetch`;
`web_search` → `websearch`; `read_file` → `read`; a Vibe `outside_directory` scope → `external_directory` first. Any
other tool → `vibe` with the tool name as the resource. Resources are the invocation values (path, command, URL, query)
from the tool call, never Vibe's wider session patterns, slash-normalised relative to the session directory where
inside it. A known action whose resource is missing is refused, never downgraded.

### 4.3 What OpenCode does and does not decide
OpenCode decides whole-action rules and the stated resources for relayed requests. It does not reproduce its native
tool checks for Vibe (shell command parsing and path extraction, web redirect checks), and it never sees operations
Vibe performs without asking: in-workdir reads and search, allowlisted shell commands (even in `ask` mode), skills,
todo, process output/list/stop, scratchpad reads, anything the user's Vibe config, skills or MCP servers allow, and
everything the selected mode auto-approves (`accept-edits`: in-workdir edits; `smart-approve`: asks a Vibe utility
model first; `auto-approve`: everything). The README states this at setup.

### 4.4 Approval mode
A per-model option (`mode`: `ask`, `accept-edits`, `smart-approve`, `auto-approve`) settable per OMO agent through
OpenCode model options. Default `ask`. `smart-approve`'s utility model can use another provider and credential route,
outside §5's check; documented.

### 4.5 Roles
Vibe-backed agents are coding and research agents. There are no enforced read-only Vibe roles. A research role may use
Vibe in `ask` mode with OpenCode `edit` and `shell` deny rules; that refuses the edits and commands Vibe asks about,
but it is not a read-only guarantee (§4.3) and is labelled so in the README (OWNER DECISION D4).

## 5. Credentials and billing (owner-approved 2026-11-29)
- Authentication stays inside the official runtime; the plugin never reads, stores or forwards a credential.
- Before the first prompt of each Vibe session and after any effective model change, the plugin reads `identity/read`
  and `account/read` and requires: status `ready`; plan kind `chat`; an API-key view absent or of scope `vibe`; an
  identity id, and not the organisation-managed chat plan `Team` (personal accounts also report their own workspace
  and organisation, live gate L0); a budget view with `paygEnabled === false` exactly. Anything missing, malformed or
  unknown fails closed before any prompt. The owner keeps PAYG disabled in the account settings.
- Honest ACP client identity; no paid-API fallback; the host retry veto stays.

## 6. Documented limitations
§4.3 and §4.5; session-grouped approval feedback (no OpenCode `source`); Vibe writes model and thinking defaults,
migrations and session logs to its own home, so starting or changing an adapter session can change the user's Vibe CLI
defaults; the user's Vibe skills, MCP servers and hooks apply to every Vibe-backed agent; lineage changes restart the
Vibe session (§3.4); a forced cancel restarts the child (§3.5); title/compaction need a non-Vibe model (§3.3); local
non-managed deployments only. The context window is catalogue-derived, not protocol-derived (§3.7), so a model Vibe does
not list keeps OpenCode's 200 000 default. A project-level `session.compaction.buffer` did not take effect in either of
two live workspaces while manual compaction on the same session succeeded, so automatic compaction relies on the
per-model `auto_compact_threshold` Vibe reports. A cancelled turn ends with `finish: "error"` rather than an interrupted
finish, although the session survives and the child is retired (§3.5). Skills are advertised by both sides: OpenCode's
catalogue is forwarded with the system prompt while Vibe lists what it discovers itself, so a role whose catalogue is
broad can load skills the host already described; the per-role catalogue belongs to the host's agent configuration.
A plugin reload interrupts a running turn and does not resume its stream (§3.8): the delivered messages survive, so the
next message continues the session, but the interrupted answer is not continued. Reconciliation is positive-only — a
replay that does not end with the marker's payload keeps the session refused rather than risk a second execution
(§3.1). A request served while no plugin generation is registered, as when the plugin fails to load, is refused with a
message stating that nothing was sent; reloading the location or restarting OpenCode recovers it (§3.8).

## 7. README scope
Install and sign-in; assigning Vibe models to OMO Slim agents (preset with DeepSeek V4.1 Flash and GLM 5.3 Flash, IDs
discovered; title and compaction on a non-Vibe model); approval modes and what OpenCode does and does not decide;
roles; optional Vibe settings that reduce silent operations (read asks, empty shell allowlist; Vibe's migration may
refill an empty allowlist once); configuring Vibe skills and MCP with official Vibe mechanisms; Vibe limitations incl.
B1; what is written where and rollback; differences from the Claude Agent provider.

## 8. Owner decisions (all decided 2026-11-29)
- **D1 default mode:** `ask` — decided.
- **D2 Vibe home:** the ordinary home — decided.
- **D3 silent operations:** document at setup plus optional user-owned Vibe settings — decided.
- **D4 research roles:** Vibe allowed in `ask` mode with OpenCode `edit`/`shell` deny rules, labelled "not enforced
  read-only" — decided by the owner, recorded verbatim as "Yes, use Vibe. Continue".

## 9. Acceptance criteria (v0.1.0)
(T) deterministic with the fake ACP agent; (L) live on Windows 11 with minimal prompts, config backed up and restored
(docs/CONFIG-CHANGES.md); (D) diagnostic, recorded but not pass/fail.

- **A1 Install (L).** Ordinary OpenCode V2 install; provider and discovered models appear.
- **A2 Discovery (T, L).** Models and efforts from the runtime; no prompt.
- **A3 Auth and billing (T, L).** §5 accepted and refused cases; absent or malformed budget data never reaches a prompt.
- **A4 OMO Slim delegation (L).** DeepSeek V4.1 Flash and GLM 5.3 Flash agents; role instructions reach Vibe; the parent
  receives the native child result; a follow-up in the same child works; a research delegation uses a Vibe-configured
  tool.
- **A5 Coding (L).** In a disposable repository a Vibe agent searches, edits and runs the test command.
- **A6 Persistence (T, L).** Later turns deliver only new input to the same Vibe session; after a clean plugin restart
  `session/load` resumes with correct context, no replay duplication and correct usage; a busy lease gives a clear
  error. Cache hits (D).
- **A7 Lineage (T).** Edit or revert starts a seeded new session with a visible notice; no duplicate history.
- **A8 Parallel (L).** Two sessions in two worktrees with different models and efforts run concurrently and keep their
  own effective settings.
- **A9 Streaming and usage (T, L).** Parts once each; a turn's output from the baseline, including after load; its
  prompt from the final inference call, accepted only when `used` confirms the bracket, and unknown otherwise.
- **A10 Cancel and cleanup (T, L).** Normal stop; cancel during a native command; cancel while awaiting approval; forced
  retirement leaves zero job members and completed history is recovered; delete and dispose leave no member; no foreign
  `vibe-acp` touched.
- **A11 Permissions (T, L).** Correlation by `toolCallId`; each §4.2 mapping incl. `process.start` and outside-directory
  scope; missing resource refused; effective agent policy applied (deny refuses, allow passes without prompt, ask
  prompts); user Reject; abort while asking removes the pending request, with the UI dismissal verified live; no grant
  option ever sent; a silent operation never reaches the relay.
- **A12 Utility routing (T, L).** A non-primary request fails with the documented error; with the README configuration
  OpenCode selects the non-Vibe model for title and compaction.
- **A13 Documentation.** README per §7; STATUS and CONFIG-CHANGES current.
