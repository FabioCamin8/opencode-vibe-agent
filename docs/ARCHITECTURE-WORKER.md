# Vibe Worker Provider — architecture reassessment and v0.1.0 design

Status: **proposed** (owner approved the reduced scope on 2026-11-28; this document is under independent review before the transition).
Supersedes the MCP-bridge architecture "A" (SPEC v0.3). That implementation stays in Git history at the local tag `mcp-bridge-final`.

Evidence: research U (upstream providers), V (Vibe-internal boundary), W (other ACP integrations), X (worker permission
mapping), POC N1–N3 (native tools over ACP), P1/P2 (isolation, usage), G5 (call-time refusal), and reviews
re-check 1 and 2.

## 1. Why the bridge architecture is being replaced

| Complexity in the bridge architecture | Cause | In the worker |
| --- | --- | --- |
| MCP server, bearer, routes, generations, fencing | Vibe reaches host tools only through MCP inside `run_typescript` (B1, research J) | **gone**: Vibe uses its native tools |
| Park-and-resume, frozen cohorts, step boundaries | OpenCode executes tools between model steps, while Vibe expects synchronous results | **gone**: tools are provider-executed |
| Lost-request journal, unknown outcomes, reconciliation | a host call can outlive Vibe's 60 s program budget (B1) | **gone**: native tools have no 60 s cap (N1) |
| Cross-harness history fingerprinting and durable record | the replacement prompt had to rebuild Vibe's view of host tool results | reduced to "same Vibe session, or a fresh one with a transcript" |
| Defensive diagnostic log with redaction and containment | it carried bridge bearers and tool data | **gone**: no custom log file |
| Native-tool denial (`permission = "never"`) | OpenCode had to be the only executor | replaced by **every native action asks OpenCode** |
| Windows tree cleanup | Vibe leaves orphaned children (N3) | **kept**, simplified to Job-Object-only |

The table also sorts the complexity by cause. Rows 1–3 come from Vibe's runtime itself (B1, programmatic-only MCP)
combined with the requirement that OpenCode execute every tool. Rows 4–5 came from the public Plugin API, which has
no provider-owned execution identity or stop event other than `session.deleted` and `abortSignal`. Row 7 is
inherent to Vibe on Windows. OpenCode Core services would remove rows 4–5 only partly. No public API change would
remove rows 1–3, because B1 is a Vibe limit (upstream issue mistralai/mistral-vibe#1692).

## 2. Comparison with existing integrations

| | Bridge (current) | **Worker (proposed)** | T3 Code | pi-vibe-acp 0.3 | OpenCode #65489 (Antigravity, open) | OpenCode #58782 (Claude Agent, merged) |
| --- | --- | --- | --- | --- | --- | --- |
| Tool owner | OpenCode via MCP | Vibe native | Vibe native | Vibe native | agent native | OpenCode via in-process MCP |
| Permission | native tools denied | each Vibe request → `permission.assert` | own policy ladder, `allow_once` | auto-approve by default | `permission.assert` per request | OpenCode tools only (`dontAsk`) |
| Unasked actions | none possible | forced to ask by config (§4) | reads unasked | everything unasked | **open review point** | none |
| Process | per session, enumeration teardown | per session, Job Object | per thread, kill after 15 s cancel | POSIX group | lazy, SIGTERM | SDK-managed |
| Recovery | durable journal | none: fresh session + transcript | session/load | session/load gated | new conversation | park/resume |
| Size (prod) | ~5,050 LOC | target ≤ 1,800 LOC | n/a | n/a (W) | ~1,350 LOC | ~6,900 added |

Pi offers no capability that OpenCode V2's public Plugin API lacks for this design. Its distinctive mechanism, client
tools executed by the host, is the path Vibe never calls in ACP mode (W §3; N1 on 3.1.4, pi-vibe-acp on 3.1.5).
#65489 is the closest template. The worker adopts its shape and closes its open point: anything the agent's own
settings let it do without asking would not be checked by OpenCode.

## 3. Worker architecture

```
OpenCode session (OMO agent with model vibe-agent/<model>)
   │  doStream(prompt, abortSignal, headers: session id, request kind)
   ▼
VibeLanguageModel ──► WorkerSessions (one entry per OpenCode session; in memory)
                         ├── vibe-acp child in a Job Object (Windows) / process group (POSIX)
                         ├── ACP ClientSideConnection (initialize, session/new, set_config_option, prompt, cancel)
                         └── permission handler ──► ctx.permission.assert(sessionID, agent, action, resources)
   ◄── stream parts: text, reasoning, provider-executed tool-call + tool-result (once each), usage, finish
```

Modules (target):
- `plugin.ts`: registration, provider transform, `session.deleted` cleanup, dispose.
- `catalog.ts`: dynamic models and thinking levels from a short-lived discovery child (kept).
- `model/language-model.ts`, `model/stream.ts` (from `convert.ts`) and `model/prompt.ts`: AI SDK provider, ACP update → stream parts, prompt text.
- `acp/client.ts`: thin ACP connection wrapper with a permission callback (kept, simplified).
- `acp/sessions.ts`: rewritten as `WorkerSessions`, about 300 LOC. It covers lazy start, one in-flight prompt per session, cancel, divergence to a fresh session, and teardown.
- `acp/permission.ts`: new, about 120 LOC. It maps an ACP permission request to OpenCode's `assert` input and chooses the ACP option.
- `runtime/locate.ts`, `runtime/job.ts`, `runtime/process.ts` (Job-Object-only), `runtime/home.ts` (worker home): kept and simplified.
- `config.ts`: constants only.

### 3.1 Sessions and history (no journal)
- One Vibe ACP session per OpenCode session, keyed by the session header that already exists. Start it lazily on the
  first primary request, in the session's directory, which is the worktree OpenCode assigned. That gives independent
  sessions and worktrees.
- Each turn sends only the user content that is new since the last turn the worker consumed. The worker keeps an
  in-memory hash of the prompt prefix it has already sent. If OpenCode's history no longer extends that prefix
  (revert, edit, compaction, model switch into or out of Vibe, or a restart), the worker closes the Vibe session and
  opens a fresh one. Its first prompt carries a plain transcript of the visible OpenCode history, including earlier
  Vibe tool calls and results as text. Nothing is replayed or re-executed. `session/load`, fork and synchronized
  compaction are deferred.
- Utility requests (title, summary) run as an ephemeral session in the same child, with every permission request
  rejected.

### 3.2 Streaming and usage
- `agent_message_chunk` → text and `agent_thought_chunk` → reasoning. Each Vibe tool call is emitted exactly once as
  a provider-executed `tool-call` plus `tool-result` (or error) when it reaches `completed`/`failed`. This avoids the
  duplicate-tool-call bug from #65489 review 1.
- Usage comes from `PromptResponse.usage`. Vibe's cached-read tokens are reported as cached input. Values are passed
  through unchanged; the adapter never estimates them.

### 3.3 Cancellation and process cleanup
- When OpenCode's `abortSignal` fires, the worker sends `session/cancel` and waits for the prompt to settle within a
  fixed teardown bound. It then **always terminates the child's Job Object** and drops the Vibe session. The next
  turn starts a fresh child with a transcript (§3.1).
  - Why always: N3 showed that a cancelled native bash command survives both `session/cancel` and the exit of
    vibe-acp. Killing the job is the only uniform guarantee.
  - Cost: Vibe's in-memory context is lost after a cancel.
- On Windows the child is assigned to a Job Object with `KILL_ON_JOB_CLOSE` right after spawn, before the first ACP
  message. If the job cannot be created or assigned, the worker **refuses to start** with a clear error. The
  CIM/PowerShell/taskkill enumeration fallback is removed. On POSIX the child runs in its own process group and is
  killed with it.
- `session.deleted` and plugin dispose terminate the session's job. Nothing waits for an unbounded RPC.

### 3.4 Agent instructions
OpenCode already places AGENTS.md, environment and the OMO agent prompt in the system content of each request. The
worker sends that content in an `<opencode-system>` block in the first prompt of each Vibe session. Vibe keeps its own
default system prompt, which describes its native tools. `include_project_context = false`, and no folder is trusted.
As a result a repository's `.vibe/config.toml`, project skills and prompts never load (G5), and the custom
`system_prompt_id` file is removed.

## 4. Permission design (no second permission engine)

Principle: **every Vibe native action that can have an effect raises `session/request_permission`, and OpenCode
decides it.** The worker translates the request; it never decides. OpenCode's `ctx.permission.assert` evaluates the
session's agent and session rules, including OMO per-agent maps and saved "always" rules. On `ask` it shows the normal
approval UI and waits.

Vibe side, set by the worker:
- session mode `ask`, `bypass_tool_permissions = false`, never auto-approve;
- `permission = "ask"` for every native tool;
- the bash allowlist emptied, with `applied_migrations = ["bash_read_only_defaults_v1"]` so the migration does not
  refill it (X §2);
- denylist and sensitive patterns kept;
- `outside_workdir = "ask"`;
- `enable_subagents = false`, `enable_background_processes = false`, `auto_worktree = false`, `enable_connectors = false`.

Mapping, as a fixed table in `acp/permission.ts`:

| Vibe request | OpenCode `assert` |
| --- | --- |
| bash `command_pattern` parts | action `shell`, one resource per parsed part that Vibe reports (all must pass); a raw command if Vibe gives no parts |
| `write_file` / `edit` | `edit`, resources = target paths |
| `read_file`, grep or glob style reads | `read`, resources = paths (`*.env` rules apply naturally) |
| `outside_directory` scope | `external_directory`, resource = the absolute path, in addition to the tool's own action |
| `web_fetch` / `url_pattern` | `webfetch`, resource = URL |
| `web_search` | `websearch` |
| user-configured Vibe MCP tool | `mcp.<server>.<tool>` |
| anything unmapped, or a request with no parsable target | **reject** (fail closed) |

Answers:
- allowed → `allow_once`;
- denied or rejected → `reject_once`, with OpenCode's message where one exists;
- abort, ambiguity, or a choice OpenCode cannot express → `cancelled`.

The worker never selects `allow_always`, `allow_always_permanent` or path-scope grants, so nothing persists in Vibe.
A rejection with feedback ends the step, as OpenCode's own tools do.

Explicitly unsupported (start-up refusal or documented):
- **The `task` permission and recursive delegation.** Vibe subagents are disabled and the worker exposes no OpenCode
  tools.
- **OpenCode's per-tool enable or disable maps** (`tools: { write: false }` style), if v2.4.2 still has them as a
  separate mechanism from permissions. To be confirmed in review; refuse when present and the worker cannot honour it.
- **Managed or organisation deployments.** If Vibe reports an applied managed config (research V §6), refuse to
  start. Never bypass it.
- **Ungated Vibe internals.** `process.output/write/list/stop` exist only with background processes, which are off.
  Scratchpad reads are temp-only. `run_typescript`, `search_tool_functions` and `self.sleep` stay Vibe-internal
  (R8, research V: no independent side effects).

## 5. Vibe home and user configuration

- There is **one** plugin-owned `VIBE_HOME` (`%LOCALAPPDATA%\opencode-vibe-agent\vibe` or `$XDG_DATA_HOME/...`),
  shared by all worker sessions as `~/.vibe` is shared by Vibe's own CLI. `~/.vibe` is never read or written.
  Authentication comes from Vibe's own keyring flow (`vibe --setup`), as before (P1).
- **Policy keys are pinned through Vibe's `VIBE_*` environment layer**, which ranks above user and project config. The
  home's `config.toml` therefore stays the user's file for Vibe-native configuration such as `[[mcp_servers]]`, and
  `skills/` holds user skills.
  - The worker seeds `config.toml` once if it is missing, and never rewrites it.
  - At each start it parses it with `Bun.TOML.parse`, which adds no dependency. It refuses to start if the file
    widens permissions: `[tools.*] permission = "always"`, a non-empty bash allowlist, auto-approve or bypass,
    subagents or background processes enabled, or `include_project_context = true`.
  - *To verify: which keys the env layer accepts (nested `VIBE_TOOLS__...` names). If a key cannot be pinned through
    env, it is enforced by that validation instead.*
- Rollback: delete the plugin and its home directory. OpenCode config changes are only the provider and OMO preset
  entries documented in the README.

## 6. Removal map (complete cleanup, no flags, no dormant modes)

| Item | Action | Reason |
| --- | --- | --- |
| `src/bridge/invocations.ts`, `server.ts`, `result.ts` | remove | MCP bridge gone |
| `src/sync/decide.ts`, `fingerprint.ts`, `record.ts` | remove | journal and recovery gone; prefix hash moves into sessions (≤ 30 LOC) |
| `src/log.ts` | remove | no custom log. Errors surface as stream errors; OpenCode's plugin logging is used only if public, otherwise nothing |
| `src/acp/sessions.ts` | rewrite (~300 LOC) | generations, cohorts, park, fences, reconciliation, utility-lifetime sharing and bearer registry gone |
| `src/acp/client.ts` | simplify | permission callback delegates to `acp/permission.ts`; keep only the RPCs used |
| `src/runtime/process.ts` | simplify | Job-Object-only on Windows, process group on POSIX; remove CIM/PowerShell/taskkill enumeration, snapshots and PID-identity checks |
| `src/runtime/job.ts` | keep | proven launch-time ownership |
| `src/runtime/home.ts` | simplify | one home; seed and validate the user config; env policy. Remove per-session hashed homes, foreign-content refusal, trust-store deletion, prompt file and generated tool tables. Keep absolute-root, link/reparse-point refusal and the `~/.vibe` guard |
| `src/runtime/locate.ts`, `src/catalog.ts` | keep | binary lookup, dynamic models |
| `src/model/*` | adapt | stream mapping for provider-executed parts; prompt = system block, plus a transcript on a fresh session |
| `src/config.ts` | prune | drop the bridge, MCP, journal, log, prompt and budget constants (`DENIED_NATIVE_TOOLS`, `GONE_TOOL_MESSAGE`, `UNKNOWN_OUTCOME_MESSAGE`, `KIND_HEADER` if unused, ...) |
| `@modelcontextprotocol/sdk` (+ lockfile entries) | remove | no MCP server |
| tests `bridge`, `cohort`, `loss`, `recovery`, `log`, `test/lib/bridge.ts` | remove | removed features |
| tests `turn`, `lifecycle`, `plugin`, `catalog`, `home`, `process`, `locate`, `test/fake/agent.ts`, `test/lib/harness.ts` | adapt | the fake agent emits native tool calls and permission requests |
| `poc/g5_denial.ts`, `poc/prompt_g5*.txt`, `poc/turn_mcp.py`, `poc/mcp_server.mjs` | remove | bridge-era harnesses; results stay in docs and history |
| `poc/turn.py`, `turn_native.py`, `probe_home.py`, prompts, logs | keep | evidence for N1–N3/P1 |
| `docs/SPEC.md` | rewrite as v0.4 (worker) | old §7 bridge semantics are obsolete |
| `docs/PLAN.md` | rewrite | new plan |
| `docs/ARCHITECTURE-OPTIONS.md`, research, reviews, `gates/G5.md`, `upstream/ISSUE-DRAFT-B1.md`, `POC.md` | keep, with a "historical, superseded by ARCHITECTURE-WORKER" header where needed | decisions and evidence |
| README | rewrite | the owner's documentation list |

## 7. Functionality lost (accepted by the owner)

- OpenCode tool parity: Vibe workers use Vibe's tools, not OpenCode's (no LSP tools, no OpenCode MCP servers, no
  OpenCode `task` from inside Vibe).
- OpenCode-side plugins that hook tool execution (`tool.execute.*`) do not see Vibe's native calls. They are
  displayed only.
- After a cancel, a revert or edit, or a restart, Vibe starts over from a transcript rather than its own memory.
- No `session/load`, fork or synchronized compaction. Vibe's own auto-compaction runs inside its session.
- Vibe-backed orchestration (a Vibe agent delegating to OpenCode agents) is not supported.

## 8. Reduced acceptance criteria for v0.1.0 (replace R1–R8 and G5–G7)

- **W1 Install:** ordinary OpenCode V2 plugin install from a path or package; provider `vibe-agent` registered
  natively, with no wrapper LLM.
- **W2 Auth and allowance:** Vibe's official authentication only; no token handling. Usage reported from Vibe
  unchanged. Clear errors when Vibe is not set up or the allowance is exhausted. No paid-API fallback.
- **W3 Models:** models and thinking levels discovered dynamically; the OMO preset uses discovered IDs.
- **W4 OMO delegation:** an unchanged OMO Slim orchestrator delegates implementation, exploration and documentation
  tasks to Vibe-backed agents. Results return, parallel workers run in independent sessions in their own directories,
  and there is one completion per task.
- **W5 Streaming:** text, reasoning and Vibe tool calls are displayed once each, with a finish reason and truthful
  usage.
- **W6 Permissions:** every effectful native action of the tested kinds (shell, edit or write, read including
  `*.env`, outside-directory, webfetch) reaches OpenCode. Deny rules (including OMO read-only roles) are refused,
  `ask` shows the OpenCode prompt, and there is no unasked effect. A hostile `.vibe/config.toml`, AGENTS.md-in-`.vibe`
  and hostile `VIBE_*` have no effect. A widening user config is refused at start.
- **W7 Cancellation and cleanup (Windows 11 primary):** cancel during a long native command stops the turn as
  cancelled and leaves no Vibe, shell or grandchild process. The same holds for session deletion, OpenCode exit and
  plugin reload.
- **W8 Isolation and rollback:** the `~/.vibe` hash is unchanged. The user's OpenCode/OMO config is backed up before
  testing and restored afterwards (docs/CONFIG-CHANGES.md).
- **W9 Documentation:** the README covers the owner's list, the OMO preset, limitations and differences from Claude Agent.
- **W10 Code health:** no bridge or recovery remnants. A dead-code and dependency review is done, and before/after
  metrics are reported. `bun test` and `tsc` are clean.

## 9. Questions for the independent review

1. Is "every native action asks, OpenCode decides via `assert`" sufficient and sound? List any Vibe native path in
   3.1.4 that can still have an effect without `request_permission` under the §4 config.
2. Bash: is checking each Vibe-reported command part enough, given dialect and parser differences? Should compound or
   unparsable commands always be asked rather than allowed by a broad OpenCode allow rule?
3. Is pinning policy through the `VIBE_*` env layer, plus user-config validation, sound? Or should the plugin own
   `config.toml` and take MCP servers and skills some other way?
4. Is "always kill the job on cancel" the right simplicity trade-off?
5. Is the transcript-on-divergence rule safe against re-execution? (Vibe would see earlier tool results as text only.)
6. Does `assert` called from inside a provider's `doStream` work with OpenCode's runner, without deadlock or a lost
   prompt?
7. Is anything in the removal map still needed, or anything kept that is not?
