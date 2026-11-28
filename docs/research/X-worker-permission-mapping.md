# X — Worker permission mapping: OpenCode rules → a Vibe worker over ACP

Can an OpenCode/OMO Slim orchestrator delegate to an OpenCode session whose model is a
Vibe-backed provider, with Vibe keeping its native agent loop and native tools
(docs/POC.md N1–N3), **without silently bypassing OpenCode's permission restrictions**?

Sources: OpenCode v2.4.2 (`.upstream/opencode`, `fc31a485`), Mistral Vibe v3.1.4
(`.upstream/mistral-vibe`, `e76235b2`), T3 Code (`.upstream/t3code`), OMO Slim
(`.upstream/oh-my-opencode-slim`). Paths below are relative to those checkouts unless
prefixed. Marks: VERIFIED-SOURCE (read this session), VERIFIED-RUNTIME (docs/POC.md),
INFERENCE. Companion docs: [G](G-t3-acp-integration.md), [I](I-native-tools-and-upstream.md),
[J](J-vibe-mcp-bridge-facts.md), [K](K-opencode-claude-agent-bridge.md).

## 1. OpenCode side — public plugin API only

**(a) Reading the effective ruleset — partially.** There is no "give me the merged ruleset"
endpoint. A plugin can reconstruct it:
- Agent rules: `ctx.agent.get(agentID)` → `Agent.Info` carries `permissions: Permission.Ruleset`
  ([schema/agent.ts:43](../../.upstream/opencode/packages/schema/src/agent.ts)); OMO Slim's
  per-agent maps compile into exactly this field ([E §1](E-omo-slim-and-windows.md);
  factory maps in `oh-my-opencode-slim/src/agents/permissions.ts:35-90`).
- Session rules: `ctx.session.get(sessionID)` → `Session.Info.permissions`, "evaluated after
  the agent's rules; the last matching rule wins"
  ([schema/session.ts:61](../../.upstream/opencode/packages/schema/src/session.ts)).
- "Allow always" saves are `permission.saved.*` on the HTTP/client API
  ([client.ts:1337-1358](../../.upstream/opencode/packages/client/src/effect/generated/client.ts))
  but are **not** in the plugin's `permission` domain (`Pick<PermissionApi, "list" | "get" | "reply">`,
  [permission.ts:12](../../.upstream/opencode/packages/plugin/src/promise/permission.ts)).
  [INFERRED] A plugin therefore cannot enumerate saved rules; it must delegate evaluation
  (see (b)) instead of re-implementing the policy.
- Live verdicts: the `permission.evaluate` hook fires on every evaluation and may **rewrite
  `effect`/`message`** ([plugin/promise/permission.ts:15-21](../../.upstream/opencode/packages/plugin/src/promise/permission.ts);
  trigger [core permission.ts:163-175](../../.upstream/opencode/packages/core/src/permission.ts)).
  [INFERRED] The hook's optional `providerID` filter does not apply here (the event carries no
  providerID; [hooks.ts:88-95](../../.upstream/opencode/packages/core/src/plugin/hooks.ts)), so a
  vibe-provider plugin must gate on `sessionID`/`agent` itself.

**(b) Asking through the normal approval UI — yes.** `ctx.permission.assert(input)` "evaluates
the session's permission rules and, when approval is required, prompts the user and waits for
the reply" ([plugin/promise/permission.ts:23-32](../../.upstream/opencode/packages/plugin/src/promise/permission.ts),
wiring [adapter.ts:535-543](../../.upstream/opencode/packages/plugin/src/promise/adapter.ts);
core implementation [permission.ts:301-347](../../.upstream/opencode/packages/core/src/permission.ts)).
Deny rules reject with `BlockedError`; a plain user rejection ends the step; rejection with
feedback becomes a typed `CorrectedError` a tool can catch. `permission.reply` lets a plugin
answer pending requests programmatically (the path a bridge uses to answer from OpenCode's
own ruleset without re-prompting).

**(c) Session cwd/worktree and agent name — yes.** `Session.Info.location` is
`{directory, workspaceID?}` ([schema/location.ts:9-12](../../.upstream/opencode/packages/schema/src/location.ts)),
plus `agent` and `permissions` on the same object; `ctx.session` also exposes
`switchAgent`; the plugin has a `worktree` domain (`create`/`list`)
([plugin/promise/worktree.ts:7-9](../../.upstream/opencode/packages/plugin/src/promise/worktree.ts)).

**(d) Provider-executed tool parts with approval state — split.** Tool parts record
`executed` (the `providerExecuted` flag; [session-message.ts:176](../../.upstream/opencode/packages/schema/src/session-message.ts),
mapping in `to-llm-message.ts:112`) and the usual streaming/running/completed/error states, so
OpenCode renders Vibe's native tool calls like claude-agent's. There is **no approval state on
the part itself**: approval lives in permission requests, correlated by
`source: {type: "tool", messageID, id}`
([schema/permission.ts:19-27](../../.upstream/opencode/packages/schema/src/permission.ts)),
pollable via `permission.list` (pending requests only;
[permission.ts:355-372](../../.upstream/opencode/packages/core/src/permission.ts)) and the
ephemeral `permission.asked`/`permission.replied` events
([schema/permission.ts:45-52](../../.upstream/opencode/packages/schema/src/permission.ts)).

**claude-agent's answer to the same problem** [VERIFIED-SOURCE]: it does *not* map OpenCode
rules onto the external agent — it removes the need. The local `claude` runtime is started
with `tools: []`, `settingSources: []`, `permissionMode: "dontAsk"`, and
`allowedTools: ["mcp__opencode__*"]`
([query-options.ts:95-106](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/claude/query-options.ts));
only OpenCode's own tools are offered, and permission is enforced at each tool's `execute`
(`permission.assert`, [mcp.ts:63-70](../../.upstream/opencode/packages/core/src/tool/mcp.ts),
[shell.ts:355-357](../../.upstream/opencode/packages/core/src/tool/plugin/shell.ts)).
The runner never executes provider-executed calls
([step.ts:145-146](../../.upstream/opencode/packages/core/src/session/runner/step.ts)); denial
rendering rides `flagToolError`/`execution-denied` ([K Q4](K-opencode-claude-agent-bridge.md)).
A Vibe worker that keeps native tools **cannot** reuse this "only my tools" shape — OpenCode
would have to gate requests *at the bridge* (§3).

## 2. Vibe side — official config + ACP (v3.1.4)

Per-tool controls under `[tools.<name>]`
([base.py:44-67](../../.upstream/mistral-vibe/vibe/core/tools/base.py)):
`permission = always | ask | never` (`ToolPermission`, [models.py:14-17](../../.upstream/mistral-vibe/vibe/core/tools/models.py)),
`allowlist`, `denylist` (→ NEVER), `sensitive_patterns` (ASK even under ALWAYS), `outside_workdir`
("ask" | "deny"). Defaults (VERIFIED-SOURCE): `read_file` ALWAYS with
`**/.env`-family sensitive patterns ([read_file.py:43-48](../../.upstream/mistral-vibe/vibe/core/tools/builtins/read_file.py),
[utils.py:39-46](../../.upstream/mistral-vibe/vibe/core/tools/utils.py)); `grep`, `todo`,
`ask_user_question`, `skill` ALWAYS; `write_file`, `edit`, `web_fetch`, `web_search`, `task` ASK.
`bash` is ASK with these fields ([bash.py:811-855](../../.upstream/mistral-vibe/vibe/core/tools/builtins/bash.py)):
- `allowlist` default prefixes `cd, echo, git diff/log/status, tree, whoami` + ~35 read-only
  commands per shell dialect ([bash.py:103-106](../../.upstream/mistral-vibe/vibe/core/tools/builtins/bash.py), 55-93).
- `denylist` (`gdb, pdb, passwd`, editors, interactive shells) and `denylist_standalone`
  (`python`, `bash`, …) (bash.py:109-135).
- `sensitive_patterns` default `["sudo"]`; `sensitive_file_patterns` default the `.env` family.

**Allowlist auto-approval survives `ask` mode**: `_is_unconditionally_allowed` returns true when
every parsed command part is allowlisted and nothing sensitive matched
([bash.py:1029-1036](../../.upstream/mistral-vibe/vibe/core/tools/builtins/bash.py)) — so `echo`
never asks even in `ask` mode (VERIFIED-RUNTIME, POC N2). Outside-workdir paths and sensitive
files still force a request (bash.py:1079-1081, 1147-1155).

**The refill migration (must cite):** on load, `_migrate_bash_read_only` refills **any existing**
`[tools.bash] allowlist` — including an explicitly empty one — with the default read-only set,
once, unless the same file already lists `bash_read_only_defaults_v1` in `applied_migrations`
([_migration.py:196-211](../../.upstream/mistral-vibe/vibe/core/config/_migration.py)).
`_migrate_bash_allowlist` additionally re-adds `find` and strips trailing ` *` from entries
(_migration.py:176-194). **A worker home that wants an empty allowlist must write
`applied_migrations = ["bash_read_only_defaults_v1"]` in the same config layer.** No migration
touches `denylist`/`denylist_standalone` → they survive (VERIFIED-SOURCE: only allowlist sites in
_migration.py).

**Outside-directory scope**: global `outside_workdir = ask | deny`
([vibe_schema.py:1043-1052](../../.upstream/mistral-vibe/vibe/core/config/vibe_schema.py)),
per-tool override; grants are `vibe-path:exact:<path>` / `vibe-path:directory_recursive:<path>`
([permissions.py:40-69](../../.upstream/mistral-vibe/vibe/permissions.py)); `deny` additionally
refuses a shell started with a cwd outside the workspace
([_unified_permissions.py:662-683](../../.upstream/mistral-vibe/vibe/app_server/_unified_permissions.py)).

**Session modes** = approval policies `ask`, `accept-edits`, `smart-approve`, `auto-approve`
([models.py:21-25](../../.upstream/mistral-vibe/vibe/core/agents/models.py)): accept-edits sets
`write_file`/`edit` to always (models.py:185-196), auto-approve sets
`bypass_tool_permissions` (models.py:197-203), smart-approve routes each call through a
classifier (models.py:204-212). Default is accept-edits (VERIFIED-RUNTIME, POC N1); set over ACP
via `set_session_mode` ([agent.py:1074-1081](../../.upstream/mistral-vibe/vibe/acp/agent.py)) or
`set_config_option("mode", …)` (agent.py:1088-1090).

**`session/request_permission`** carries `options` built by
[acp/utils.py:41-60,120](../../.upstream/mistral-vibe/vibe/acp/utils.py) (`allow_once`,
`allow_always`, `allow_always_permanent`, `reject_once`, plus the four path-scope options when
offered) and `_meta.required_permissions` — each a `RequiredPermission{scope,
invocation_pattern, session_pattern, label, path_scope_root?}` with scopes `command_pattern`,
`outside_directory`, `file_pattern`, `url_pattern`
([permissions.py:33-63](../../.upstream/mistral-vibe/vibe/permissions.py)). The client's choice
maps to `approve | approve_for_session | approve_permanently | deny (+path_scope)`
([agent.py:900-975](../../.upstream/mistral-vibe/vibe/acp/agent.py)); `reject_once` returns the
feedback "User rejected the tool call; provide an alternative plan" (agent.py:956-961).

**What never asks even in `ask` mode, and can it be forced?** (VERIFIED-SOURCE ladder in
`UnifiedPermissionResolver._decide`, [_unified_permissions.py:497-598](../../.upstream/mistral-vibe/vibe/app_server/_unified_permissions.py)):
- `read_file` inside the workdir with default config: permission ALWAYS → allow without request
  (POC N2). **Forcing works**: `[tools.read_file] permission = "ask"` makes the tool abstain
  (no scoping) and the resolver's ladder return a plain `decision="ask"`
  (_unified_permissions.py:569-587) — every read asks. [INFERRED live behavior; POC N2 marked
  it "still to be verified live".]
- Allowlisted bash: auto-approved by the allowlist, not by the mode (above). **Forcing works**:
  empty the allowlist (with the migration stamp) — then every command part falls into the
  `command_pattern` ask path (bash.py:1079-1099). Denylist entries become `never` refusals
  (bash.py:983-988).
- Never gated at all: `process.output/write/list/stop` (ungated by design —
  "a denied stop strands a runaway process",
  _unified_permissions.py:112-121) and scratchpad paths (utils.py:296-298).

## 3. Mapping table: OpenCode v2.4.2 keys → Vibe worker

OpenCode keys are normalized at config load: `bash→shell`, `task→subagent`,
`write|patch|apply_patch→edit` ([migrate.ts:29-41](../../.upstream/opencode/packages/core/src/v1/config/migrate.ts));
rules are `{action, resource, effect}`, last-match-wins, resources matched by `Wildcard`
(`*`→`.*`, `?`→one char, `[...]` escaped, `\`→`/`, case-insensitive on Windows;
[wildcard.ts:5-17](../../.upstream/opencode/packages/core/src/util/wildcard.ts),
[policy.ts:53-57](../../.upstream/opencode/packages/core/src/permission/policy.ts)).

| OpenCode key | Preserved how | Mechanism | Notes |
|---|---|---|---|
| `edit` | config-time | `[tools.edit]`, `[tools.write_file] permission` | In `ask`-mode policy both default ASK; accept-edits ≙ `always`. Vibe asks per write with a diff (POC N2). |
| `read` incl. `*.env` → ask | config-time + per-request | `.env` covered by Vibe `sensitive_patterns` (ASK by default even under ALWAYS, scoped to the exact file, utils.py:299-322); other read rules need `[tools.read_file] permission="ask"` (forces every read to ask) — there is no per-pattern read config, so OpenCode's `read` allow/deny *patterns* beyond sensitive files cannot be translated → decide per request at the bridge. | Dialect: Vibe sensitive globs via `PurePath.match`/`fnmatch`, case-insensitive (utils.py:49-52); OpenCode `*` crosses `/` (wildcard.ts). `**/.env` ≈ `*.env` here. |
| `bash` patterns (`"rm -rf *": "deny"`) | per-request | Denylist → `never` refusal at call time; everything else → `session/request_permission` with `command_pattern` (invocation = the part as written, session pattern = wildcarded prefix, `literal` for sensitive); the bridge answers from OpenCode's `shell` rules or forwards to OpenCode's UI. | Dialects differ: Vibe matches fnmatch-style per parsed command part with a trailing `" *"` optional-args rule ([permissions.py:10-15](../../.upstream/mistral-vibe/vibe/core/tools/permissions.py)); OpenCode matches its own parser's subcommand resources with escaped regex. Both have the optional-args rule; `[...]` is a class for Vibe, literal for OpenCode. OpenCode fails **unanalyzable** commands when a deny rule exists (`UnverifiableError`, [shell/permissions.ts:9-17,35-41](../../.upstream/opencode/packages/core/src/shell/permissions.ts)); Vibe instead scopes the raw command — the empty-allowlist config makes that an ask, which is the fail-closed equivalent. |
| `external_directory` | config-time + per-request | Global/per-tool `outside_workdir = ask` (default) reproduces "ask"; `deny` is representable; "allow all" needs `outside_workdir` set to allow? — no such value: allowlisted path grants only. So `allow` maps to the session grant options; `never`-style hard bans to `outside_workdir="deny"`. | Vibe's grants are `vibe-path:exact|directory_recursive` (not OpenCode's `external_directory` glob over normalized absolute paths). The bridge should answer scope choices itself (`exact`) and never let the model-driven grant widen scope. |
| `webfetch` | per-request | `[tools.web_fetch] permission="ask"` (default) → request per call; bridge answers from OpenCode's `webfetch` rules (resource = URL). | Vibe `url_pattern` scope exists ([permissions.py:33-38](../../.upstream/mistral-vibe/vibe/permissions.py)); OpenCode saves site rules ("allow always" = origin, permission.ts:102-110) — translate allow rules to `allow_always` only per origin. |
| `websearch` | config-time | `web_search` default ASK; OpenCode's key is action-only (v1 config actionOnly set) → single ask/allow/deny translates to `permission` directly. | — |
| `task` → `subagent` | unsupported, fail closed | Keep Vibe's native subagents disabled (`enable_subagents = false`, [vibe_schema.py:1453-1459](../../.upstream/mistral-vibe/vibe/core/config/vibe_schema.py)); OpenCode-side `task` permission governs *OpenCode* subagents, which the worker cannot see. | Vibe-native subagent calls would bypass OpenCode's ruleset entirely. |
| `doom_loop` | not applicable | OMO hook-managed key for the orchestrator (STRING_ONLY, [constants.ts:99-107](../../.upstream/oh-my-opencode-slim/src/config/constants.ts)); no Vibe counterpart. | The worker is a single delegated turn; loop detection stays OpenCode-side. |
| `question`, `todowrite`, `glob`, `grep`, `skill` | config-time | Vibe: `ask_user_question` ALWAYS (non-interactive ACP sessions disable it, agent.py:616-624), `todo` ALWAYS, `grep` ALWAYS; disable what OpenCode denies with `disabled_tools` ([J](J-vibe-mcp-bridge-facts.md) Q1 table). | OpenCode asserts tool-name actions ([glob.ts:68-76](../../.upstream/opencode/packages/core/src/tool/plugin/glob.ts) etc.); Vibe has no per-pattern grep/glob gates — treat `grep:"deny"` as `disabled_tools=["grep"]`. |
| MCP-tool actions (`mcp.opencode.slow` style, [mcp.ts:64](../../.upstream/opencode/packages/core/src/tool/mcp.ts)) | per-request | When the host's MCP tools reach Vibe (session `mcpServers`), Vibe asks per provided tool (POC P3) — bridge answers from OpenCode's ruleset. | 60 s program budget applies (POC P3); keep host tool calls short. |
| blanket `"permission": "*"` | config-time | Vibe `bypass_tool_permissions` stays **false**; never set `auto-approve`. | — |

## 4. How T3 Code answers `session/request_permission` (reference model)

[VERIFIED-SOURCE — spot-checked; full derivation in
G §3](G-t3-acp-integration.md). Disposition comes from the thread's runtime policy:
read/search/think always allowed; `approval-required` asks for everything mutating;
`auto-accept-edits` allows mutations only when every changed path stays inside the
workspace (symlink-aware canonicalization) else asks; `auto`/`full-access` allow
([clientPolicy.ts:190-213, 265-293](../../.upstream/t3code/packages/provider-acp/src/server/clientPolicy.ts)).
Allow answers the agent's `allow_once` (never `allow_always` — "can persist beyond the
session", [adapter.ts:1783-1790](../../.upstream/t3code/packages/provider-acp/src/server/adapter.ts));
asks render as UI cards, `acceptForSession` → `allow_always`, and grants are in-memory
turn/session-scoped only. Accepted compromises: reads never gated, no persisted rule
store, agent-side `allow_always` persistence deliberately avoided.

## 5. Cancellation and process cleanup (Windows)

- POC N3 [VERIFIED-RUNTIME]: `session/cancel` during a native `sleep 120` bash call failed the
  tool call ("client interrupt", 0.4 s) and returned `stopReason:"cancelled"`, but the
  `sleep.exe` child **survived** cancel *and* vibe-acp exit; a later tree-kill can't find it
  (parent link broken). The Rust runtime's process code is not in the v3.1.4 checkout, so
  "no tree kill on Windows" is runtime-observed, not source-read.
- Source side: cancel path is `cancel_prompt → app_server.interrupt`
  ([session.py](../../.upstream/mistral-vibe/vibe/acp/session.py), agent.py:1000-1006); the
  Python `tools.process` sandbox path got launch-time Job-Object containment with
  verified-empty teardown (our commit `dbb1a14`), but native `file_system.bash` has no
  equivalent config knob. T3 kills the agent process after a 15 s cancel timeout
  ([G §5](G-t3-acp-integration.md), AcpSessionRuntime.ts:2631-2670) — which the N3 orphan
  defeats.
- stdin EOF: vibe-acp exits 0 cleanly (POC P1, N3) without reaping grandchildren → EOF is not
  cleanup. Interim mitigations: run vibe-acp inside a Windows Job Object (KILL_ON_JOB_CLOSE) so
  the whole tree dies with it, or await an upstream fix; keep `enable_background_processes=false`
  to shrink the surface.

## 6. Worker essentials over official ACP

- **cwd/worktree per session**: `session/new {cwd, mcpServers, additionalDirectories}`
  ([agent.py:548-570](../../.upstream/mistral-vibe/vibe/acp/agent.py)); `additionalDirectories`
  become workspace roots. Set `auto_worktree = false` in the worker home so Vibe does not enter
  a managed worktree of its own ([vibe_schema.py:1407-1416](../../.upstream/mistral-vibe/vibe/core/config/vibe_schema.py)).
- **Project context / AGENTS.md**: loaded by Vibe itself (`include_project_context` default true,
  vibe_schema.py:1485; AGENTS.md injected via lazy post-tool hooks,
  [_agents_md_hooks.py](../../.upstream/mistral-vibe/vibe/app_server/_agents_md_hooks.py)).
- **Trust without touching the user's global store**: yes — the trust file is
  `$VIBE_HOME/trusted_folders.toml` ([_vibe_home.py:20](../../.upstream/mistral-vibe/vibe/core/paths/_vibe_home.py);
  manager [trusted_folders.py:229-260](../../.upstream/mistral-vibe/vibe/core/trusted_folders.py)).
  A plugin-owned VIBE_HOME (proven isolating, POC P1: `~/.vibe/config.toml` SHA unchanged)
  can pre-write a `trusted_folders.toml` listing exactly the worktree. `trust_for_session`
  grants are in-process only; over ACP the trust state is reported in
  `session/new → _meta.workspace_trust` (agent.py:569, 1702-1712) and there is no ACP method to
  answer the prompt — so pre-trusting the file (or running with no trustable files in the
  worktree) is the supported route. [INFERRED: an untrusted cwd still creates the session but
  skips project config layers ([project.py:16-37](../../.upstream/mistral-vibe/vibe/core/config/layers/project.py)).]
- **Models/thinking**: `set_config_option("model"|"thinking"|...)`; POC P1 verified the
  catalog-load quirk (one set_config_option before models advertise) and per-model thinking
  levels. T3 treats `category:"thinking"` as thought level ([G §1](G-t3-acp-integration.md)).
- **Usage**: `PromptResponse.usage` + `usage_update` notifications with `_meta` steps/tokens
  (agent.py:890, 1777-1795; POC P2 wire format).
- **Streaming**: `agent_message_chunk`, `agent_thought_chunk`
  ([session_updates.py:310-325](../../.upstream/mistral-vibe/vibe/acp/session_updates.py)),
  `tool_call`/`tool_call_update` with title/kind/rawInput/diff — enough to render as
  provider-executed tool parts (POC N1).
- **Subagents/background**: default on (`enable_subagents`, `enable_background_processes`,
  vibe_schema.py:1445-1452). Keep both **false** for the worker: native subagents bypass the
  OpenCode ruleset (§3 `task` row) and background processes extend the orphan surface (§5).

## 7. Conclusions

**(a) Preserved restrictions (with the §3 config):**
`edit`/`write_file` ask-or-allow semantics incl. accept-edits; `.env`-family read protection
(by Vibe sensitive patterns, even stronger than OpenCode's default); bash denylist and
sensitive patterns; outside-directory ask/deny; webfetch/websearch ask; per-call approval for
everything else under `ask` mode; OpenCode-level denials delivered to the model as tool
failures.

**(b) Needs explicit unsupported / fail-closed handling:**
1. OpenCode `read` pattern rules other than the `.env` family — no Vibe per-pattern read
   config; either force every read to ask or declare pattern-read rules unsupported for
   provider-executed reads. **Fail closed: `permission="ask"`.**
2. Bash *allowlist* preservation — OpenCode's bash allow rules cannot be translated exactly
   (dialect + parser differences); run with an empty Vibe allowlist (with the
   `bash_read_only_defaults_v1` migration stamp) so allow decisions come from OpenCode's
   ruleset, not Vibe's.
3. Native subagents and background processes — disable; OpenCode `task` rules can't reach them.
4. Vibe's ungated `process.output/write/list/stop` and scratchpad reads — accepted gaps; keep
   `process.start` gated (it is) so they cannot escalate.
5. Windows orphaned children after `session/cancel` — needs a Job-Object wrapper or upstream
   fix; until then the worker must run inside a containment the host owns.
6. Reading OpenCode's saved "allow always" rules from the plugin domain — unsupported; delegate
   via `permission.assert` instead of re-implementing evaluation.

**(c) Minimal policy design.** Worker Vibe home: `mode = ask` (default policy), empty bash
allowlist + migration stamp, denylist kept, `outside_workdir = ask`, `enable_subagents = false`,
`enable_background_processes = false`, `auto_worktree = false`, MCP servers only what the host
injects. The provider plugin: (1) answers every `session/request_permission` by calling
`ctx.permission.assert` — OpenCode's ruleset allows instantly, `ask` shows OpenCode's normal
approval UI, deny → answer `reject_once` with feedback; (2) never maps an OpenCode `allow` to
Vibe's `allow_always_permanent` (mirror T3: `allow_once`, session grants at most, in-memory);
(3) cancels the turn when a permission answer is ambiguous or times out; (4) config it cannot
express becomes a startup validation error that fails closed (refuse to spawn the worker).

## Summary (10 lines)

1. OpenCode's plugin API can gate a Vibe worker: `permission.assert` evaluates the real ruleset, prompts via the normal UI, and awaits the reply (plugin/promise/permission.ts:23-32).
2. The effective ruleset is reconstructable (agent + session rules; agent.get/session.get) but saved "allow always" rules are not enumerable from the plugin domain — delegate evaluation instead.
3. claude-agent solves the same problem by disabling the external agent's own tools (`permissionMode:"dontAsk"`, only `mcp__opencode__*`); a native-tools Vibe worker must gate at the bridge instead.
4. Vibe native tools are all configurable per call: `[tools.X] permission/allowlist/denylist/sensitive_patterns/outside_workdir`; ask mode still auto-approves allowlisted bash and inside-workdir reads (default ALWAYS).
5. Both can be forced to ask: `[tools.read_file] permission="ask"` (resolver falls back to ask) and an emptied bash allowlist — which the `bash_read_only_defaults_v1` migration refills unless `applied_migrations` is stamped.
6. The denylist survives all migrations; only the allowlist is rewritten.
7. Mapping is clean for edit/read-basename/.env/external_directory/webfetch/websearch; bash patterns and read patterns are dialect mismatches → per-request decisions; `task`/`doom_loop` are unsupported → fail closed.
8. T3's reference model: policy ladder (read-only auto, edits in-workspace auto, everything else asks), prefer `allow_once`, in-memory session grants only.
9. Windows cancellation: `session/cancel` fails the call but orphans the bash tree (POC N3); Job-Object containment (ours for tools.process) or an upstream fix is a hard prerequisite.
10. Worker home: `mode=ask`, empty bash allowlist (+ stamp), denylist kept, `outside_workdir=ask`, subagents/background off, plugin-owned VIBE_HOME with a one-entry trusted_folders.toml; plugin never auto-allows and cancels on ambiguity.
