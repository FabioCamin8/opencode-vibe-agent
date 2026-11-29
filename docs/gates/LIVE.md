# Live gates A1–A12 (2026-11-29, Windows 11, OpenCode 2.4.2, Vibe 3.1.4)

The owner's own OpenCode configuration and plugins, on the owner's Vibe Pro subscription (PAYG off, live gate L0). A
standalone `opencode serve` on 127.0.0.1 with a private password. The plugin entry, `agents.title`/`agents.compaction`
(`claude-agent/haiku`) and the host flags reach it through the process environment only (`docs/CONFIG-CHANGES.md`).
Workspace: a throwaway git repo with one failing test (`calc.ts` returns `a - b`). Prompts were kept minimal. Lifecycle
evidence comes from `VIBE_AGENT_DEBUG=1` (README, Diagnostics). The runs are archived sessions; logs stay in the
session scratchpad and are not committed.

| Gate | Result | Evidence |
| --- | --- | --- |
| A1 install | PASS | The absolute-path plugin entry loads; the provider `vibe-agent` ("Vibe Agent") registers. |
| A2 discovery | PASS | One throwaway child; 5 models with Vibe's own levels: `deepseek-v4-1-flash-1017` off/low/high/max, `zai-glm-5-3-flash` low/high/max, `zai-glm-5-3`, `mistral-large-4-0`, `mistral-medium-latest`. `~/.vibe/config.toml` unchanged by discovery. |
| A3 auth | PASS | The gate admitted the account before the first prompt of each session (L0 shape); cost 0 on every turn. |
| A4 OMO Slim | PASS | Preset `vibe-test` (extends the owner's preset): orchestrator `claude-agent/opus`, `fixer` → Vibe DeepSeek V4.1 Flash `low`, `explorer` → Vibe GLM 5.3 Flash `low`. The orchestrator delegated both as background subagents; they ran in parallel on two children; the fixer edited and tested, the explorer answered; the orchestrator reported both correctly. The explorer received a second turn from OMO on the reused session. Both worker prompts begin with OMO's subagent instructions. |
| A5 coding | PASS | Fixer on DeepSeek: `bash` (ls/cat), `read_file`, `edit`, `bash bun test` → 1 pass; `edit` and `bash` relayed and allowed by the owner's rules. |
| A6 persistence | PASS | A follow-up in the same server reused the session (`session.reused`, same child). After a server kill and restart, the next turn spawned a child and `session/load`ed; the model recalled the first request. |
| A8 parallel worktrees | PASS | Two sessions in two git worktrees at once, one child each; each `pwd` answered its own worktree. |
| A9 usage | PASS, with a note | Per-turn deltas reported (e.g. input 69 539, output 916, cache read 492 928), cost 0. A fenced turn reports zero, and one GLM turn that emitted a tool call as plain text reported input 0. |
| A10 cancel / cleanup | PASS | Interrupt during `sleep 90`: fenced in under 1 s, prompt settled, 5 job members → child retired, `sleep.exe` gone. The next turn (API) respawned, `session/load`ed, answered "Yes." to "was it interrupted", with no tool call: nothing resubmitted. Two hard kills of the server left no `vibe-acp.exe`. |
| A11 permissions | PASS | `deny` edit+shell: `write_file` and `bash` both `denied`, no file. `ask` edit: the request appeared in OpenCode's pending list (`edit asked.txt`, tool `write_file`); Reject fenced the turn, nothing saved, no file. An automatic `external_directory` denial answered `reject_once` without fencing. |
| A12 title/compaction | PASS (title) | An untitled session was renamed through `agents.title` (`claude-agent/haiku`); no title request reached Vibe. Compaction was not triggered live; its refusal is covered by tests. |

A7 (lineage) is a test gate (T) and was not exercised live; A13 (documentation) is the README, STATUS and
CONFIG-CHANGES update that accompanies this file. The D4 research-role rule set (`edit`/`shell` deny) is what A11's deny
run used.

## Findings
1. **Git Bash paths on Windows (Vibe/model).** DeepSeek passed `/c/Users/...` to `edit`/`write_file`; Vibe flagged it
   as outside the workspace, the relay asked `external_directory` on `C:/c/Users/...`, the auto-deny held. README
   limitation added.
2. **`opencode run` stalls (OpenCode CLI).** After an interrupted turn, and intermittently otherwise, `opencode run
   --server` posted nothing and waited; the same request through the server API proceeded. Not a provider path: the
   plugin received no call. README limitation added; the remaining gates used the API.
3. **Host reload storms (environment).** OpenCode reloads every plugin when a watched plugin directory changes; another
   local plugin was being rebuilt during the run, which disposed this plugin's children mid-turn (`turn.fenced
   reason=dispose`). Claude Code's skill sync under `~/.claude/skills` triggers the same. The test server ran with
   `OPENCODE_DISABLE_FILEWATCHER=1` and `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=1`. README limitation added.
4. **Selections persist into `~/.vibe/config.toml`** (documented). The per-turn `thinking=low` became the default for
   two models (`max` before); restored from the backup afterwards.
5. **Every Vibe child has a helper process**, so a job always holds at least two members and every cancel retires the
   child; the next turn loads. Expected by design.
6. **GLM 5.3 Flash once emitted a `<tool_call>` as text** instead of calling a tool (model behaviour).

## Restore
`opencode.json` 171aeef4…, `oh-my-opencode-slim.json` 71dee982…, `~/.vibe/config.toml` 3108a3c9… — all three match the
pre-run backups. No `vibe-acp.exe` and no test server remain. The owner's background OpenCode service and T3 sessions
were not touched.

# Round 2 gates (2026-11-29 afternoon, owner's Desktop backend, Vibe 3.1.4, OpenCode 2.4.2)

Run against the owner's running OpenCode Desktop service (port from `~/.config/opencode/service.json`). Every gate
below used `vibe-agent/*` models, so the Vibe side cost nothing; the only host-model calls were one orchestrator turn
before the owner's quota instruction and one `claude-agent/haiku` compaction.

| Gate | What was run | Result |
| --- | --- | --- |
| Skills root cause | A `fixer` session, prompt `Reply with exactly: skills-off-ok`, config varied three ways | Loaded `ponytail-review` + `rust-skills` (65 185 input tokens) with `skill_paths` set; loaded **the same two** with `skill_paths` removed (they also live in `~/.agents/skills`); 52 649 input tokens only once both were disabled globally, which was then reverted as the wrong scope |
| Skills catalogue | Counted the `<available_skills>` block in the request Vibe received | 204 skills advertised to the role; `fixer`'s own `skills_add` lists 11 and contains neither `rust-skills` nor `ponytail-review` |
| Skills lever | `skills_include_local: false` on the ten Vibe-backed roles of `vibe-test` | Applied, **not observable yet**: a fresh session in a fresh location still advertised 204, and `/api/location/reload` does not re-run OMO Slim's config hook. Needs a backend restart |
| Auto compaction | Project `opencode.json` with `session.compaction.buffer = 1048512` (threshold ≈ 64 tokens) in two workspaces, one of them fresh; 160 s event listener | **Did not fire**; the turn answered normally and reported 67 674 input tokens. No `session.compaction.*` event |
| Manual compaction | `POST /api/session/{id}/compact` on that Vibe session | Works: `session.compaction.started` → 52 `delta` → `ended`, message `completed`, reason `manual`, `keepID` set. So the summary agent and `agents.compaction.model` are sound; the project threshold override is what did not apply |
| Cancel | Long shell turn, `POST /api/session/{id}/interrupt` after 12 s, then a follow-up prompt | Turn ends `finish: "error"` with the tool `status: "error"`; `vibe-acp` count 8 → 10 → 8; the same session answers the next prompt (`after-cancel-ok`, cache read 25 728) |
| Delegation surface | Read the installed client/protocol/plugin types and the live `openapi.json` | Native background delegation is the job with `kind: "subagent"`; the public surfaces expose `job.list` and `job.cancel` only. Nothing public starts one — the model-facing `task` tool does. No `subagent`/`delegate`/`spawn` HTTP route exists (152 paths) |
| Hindsight | `hindsight_sync_status` + a search through this session's connector | Connected both ways: Vibe spawns the server from `~/.vibe/config.toml` (`HINDSIGHT_MCP_HARNESS=vibe`, 8 tools), and OpenCode's Hindsight plugin injects a synthetic `<hindsight_pages>` instruction that the provider forwards |

Findings this round, in order of cost:

1. **Two skill loads per session were prompt-driven, not config-driven.** The forwarded OpenCode prompt advertises a
   204-skill catalogue and the `superpowers` plugin prepends a bootstrap to the first user message saying a skill should
   be loaded if there is even a 1% chance one applies. A cheap model obeys: it loads `ponytail-review` and `rust-skills`
   for a JavaScript edit, ~12.5K input tokens. `rust-skills` is not in `fixer`'s `skills_add` and appears nowhere in
   OMO Slim's package — it is picked off the catalogue on its generic "writing, reviewing, refactoring code" description.
   The correction belongs to OMO Slim (`skills_include_local: false` per role), not to Vibe, and needs a restart.
2. **A project-level `session.compaction.buffer` did not take effect**, while manual compaction works on the same Vibe
   session. Automatic compaction therefore relies on the per-model `auto_compact_threshold` Vibe reports, not on an
   aggressive project override. *Root cause, from source after the fact:* OpenCode 2.4.2 reads `compaction` at the
   **top level** of the config document (`compaction.auto`, `compaction.buffer` as a `"20%"`-style share or a token
   count, `compaction.keep.tokens`, `compaction.background` — `packages/schema/src/config/compaction.ts`,
   `packages/core/src/session/compaction.ts:96-105,466-474,1209-1220`). `session.compaction` is not a key of that schema,
   so the override was dropped before any threshold was computed. `buffer = 1048512` against a 1 048 576-token window
   would have been accepted at the top level (ceiling 64 tokens), so the live gap was a misplaced key, not a provider
   defect and not an unusable value.
3. **Cancellation is correct in effect, wrong in presentation**: the session survives and the child is retired, but the
   turn lands as `error` rather than an interrupted finish.
4. **Full Vibe-backed OMO orchestration has no small supported path.** `session/new` with `parentID` produces a child
   session and the host does deliver its completion, but that is the transport, not the mechanism: agent routing,
   permissions and job bookkeeping belong to the `task` tool, which a plugin cannot invoke, and the job API has no start
   verb. The remaining options are a plugin-owned MCP server injected over ACP `session/new` (our client currently sends
   `mcpServers: []`), which Vibe's ACP server would have to honour — unverified — or exposing the service password to
   the model, which is refused. Deferred; see `docs/STATUS.md`.
