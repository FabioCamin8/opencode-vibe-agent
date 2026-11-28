# Architecture options after B1 (2026-11-28)

Evidence: research A–I (`docs/research/`), PoC P1–P3 and N1–N3 (`docs/POC.md`), Oracle and Council reviews.

**Decision (owner, 2026-11-28): option A (MCP-only), with documented limits.** B and C are not to be implemented. Independent review: `docs/reviews/2026-11-28-oracle-architecture-options.md`. Correction from that review: OpenCode's shell permission action is `shell` (per parsed sub-command, plus `external_directory`), not `bash` as written in option B below. The release conditions are in `docs/SPEC.md` §17.

## Facts that drive the choice
1. **B1**: host-supplied tools (MCP via ACP, app-server client tools) are `programmatic` only. They run inside `run_typescript` programs under a fixed cumulative 60 s budget, which includes time spent waiting for approval. The model reaches them through `search_tool_functions`, adding 2+ extra model requests per call (P3: 4 requests and ~115k input tokens for one tool call). Still present in 3.1.5 source.
2. **Native Vibe tools** (`read_file`, `write_file`, `edit`, `bash`) are `Direct`. They are not under the budget (live N1: a 75 s bash call completed). Bash timeout is 120/300 s, configurable via `[tools.bash]`. Over ACP, Vibe **does not** delegate their execution to the client even when fs/terminal are advertised (N1). They can't be hidden from the model, only denied when called (#1552). `run_typescript` can't be disabled (#1431).
3. **OpenCode V2 delegation is already asynchronous**. The built-in `subagent` tool always returns `{sessionID, status:"running"}` at once. Completion is a synthetic `<background-result kind="subagent">` message plus `wake(parentID)`, which starts a new parent turn (H §1; verified subagent.ts, subagent-completion.ts, run-coordinator.ts). OMO Slim 2.2.18 on V2 bridges to this and has **no synchronous delegation** (H §2). This matches T3's `delegate_task` and completion-wake model. No OMO change is needed.
4. A Vibe-backed child is a normal OpenCode session. Each step is one `doStream`, and OpenCode runs its tools between steps. There is **no total-runtime cap** (H §3). B1 applies per tool call inside the child, never to its lifetime.
5. OpenCode's own tools that can exceed 60 s in normal use: `shell` (120 s foreground default, then it moves itself to the background with notification), `webfetch` (up to 120 s), `question` (waits on the user), plus any permission prompt or user MCP tool (H §5).
6. OpenCode V2 public API: `providerExecuted` tool-call/tool-result stream parts are recorded, displayed and replayed, and never executed locally. A duplicate success dies. An aborted or unsettled call is failed (verified publish-llm-event.ts, step.ts:145, to-llm-message.ts). `ctx.permission.assert({sessionID, agent, action, resources, save, metadata})` evaluates the session's rules and prompts the user (verified packages/plugin/src/*/permission.ts). There is no public "execute an OpenCode tool" API, and no ACP-host support in core.
7. T3 (origin/main 2e023e15) gives agents `fs:false, terminal:false`: native tools run inside the agent. It answers `session/request_permission` with its own policy ladder. It injects only short orchestration tools (blocking waits capped at 45 s, #30006) and delivers completion as a new user message (G).

## The three options

### A. MCP-only (current SPEC)
All OpenCode tools are exposed through the bridge MCP server. Vibe's native tools are denied (call-time deny rules, because #1552 prevents hiding them). Park/resume: each bridged call ends the OpenCode step and OpenCode executes the tool; the result goes back to the waiting MCP call on the next `doStream`.
- **Compatibility**: delegation is fine (`subagent` returns at once). Fails for any tool call whose OpenCode step finalization, permission prompt, execution and next `doStream` together exceed 60 s:
  - shell commands longer than about 60 s
  - `question` and permission prompts the user takes time to answer
  - slow `webfetch`
  - long user MCP tools

  When Vibe gives up at 60 s, OpenCode may already have run the tool and recorded its result. The two histories then diverge (OpenCode has a result, Vibe's model saw `tool_timeout`), and Vibe may replay the program on resume (#1231).
- **Permission ownership**: entirely OpenCode, because OpenCode executes every tool. The Vibe-side approval must be auto-approved for bridge tools, and native tools must be denied.
- **Complexity**: an MCP server, park/resume with batch-boundary detection, call-identity mapping across Vibe reconnect retries, and recovery when histories diverge.
- **Cost/latency**: every tool call, including trivial reads, goes through programmatic discovery and execution, adding 2+ extra model requests per call. This is the most expensive option per tool call.
- **B1 remaining**: all of it.

### B. Hybrid: Vibe-native file/shell tools + MCP bridge for the rest
Vibe runs `read_file`, `write_file`, `edit` and `bash` itself, directly. The plugin streams them to OpenCode as `providerExecuted` tool-call/tool-result parts, so they appear in history and the UI and are not run a second time. Vibe's `session/request_permission` for these is answered by `ctx.permission.assert`, using OpenCode's rules and prompt with no second rule engine. Mapping: bash → action `bash`, resource = command; edit/write → `edit`, resource = path; read → `read`; outside the workdir → `external_directory`. OpenCode-only tools (`subagent`, skills, `question`, `webfetch`, todo, user MCP servers) stay on the MCP bridge with park/resume.
- **Compatibility**:
  - Long shell work (up to the configured bash maximum) works.
  - File edits work without the 60 s risk.
  - Delegation works.
  - The bridged OpenCode tools keep the B1 limits from option A.
  - OpenCode's own shell semantics are lost for Vibe sessions: self-backgrounding with notification, and PTY handling. Vibe's own background-processes feature must stay off, because it is Vibe-owned execution OpenCode can't track.
  - OpenCode's edit pipeline is lost: formatter, file-time locks and LSP diagnostics. Per-step snapshots and diffs are still captured, because OpenCode snapshots the workspace at the end of each step.
- **Permission ownership**: OpenCode's rules and UI decide, but through a translation layer.
  - Fidelity gap: OpenCode's shell permission splits a command into parsed sub-commands with external-directory detection. Vibe hands over a whole command plus its own `command_pattern`. Coarser resources mean a different match than native OpenCode for compound commands.
  - Vibe must run in `ask` mode with no auto-approval, so every native call is asked. Whether `ask` mode asks for `read_file` is **unverified**.
  - Workspace boundaries for native calls are Vibe's (`outside_workdir`) plus our mapping, not OpenCode's resolver.
- **Complexity**: everything in option A for the bridged tools, plus the permission translator, the providerExecuted translator and Vibe permission-mode configuration. It is **not less code than A**. It moves the most frequent and the longest calls off the capped path.
- **Cost/latency**: native calls are direct with no discovery round-trips (N1: 3 native calls in one turn, 4 model requests). Bridged calls are as in option A.
- **B1 remaining**: bridged OpenCode tools: `question`/permission waits, `webfetch`, long user MCP tools. Not delegation.

### C. T3-style full agent
Vibe is the agent: its native tools, its own permission policy (answered by plugin policy or a UI ladder), Vibe skills, Vibe MCP and Vibe subagents. OpenCode only renders. Only orchestration tools are injected, kept short.
- **Compatibility**: highest raw capability for Vibe. **Breaks OpenCode ownership**: OpenCode agents' tool lists, permissions, skills, user MCP and OMO Slim roles no longer control what Vibe does. T3 can do this because T3 is the host app. An OpenCode provider is one participant in a session OpenCode owns.
- Applied to OpenCode with OpenCode's permissions and tools kept, C reduces to option B: T3's actual pattern is native tools in the agent plus short injected orchestration tools. Without them it violates the mission's ownership requirements.
- **Complexity**: the lowest code for us, but at the price of the product requirements.

## Assessment (orchestrator, before review)
- Owner's question: **can the T3-style approach keep the actual workflow with less complexity than all tools over MCP?** For delegation, yes: delegation needs no special handling in any option, because OpenCode V2 `subagent` is already T3-style (handle now, wake later). For tools, the T3 pattern means option B. B keeps the workflow better than A for long shell and edit work, and costs fewer model requests per file or shell call. It is **more** code than A, not less, and it trades exact OpenCode shell and edit semantics for a permission translation layer with known fidelity gaps.
- Lean (subject to review): **B, built in stages.** Stage 1 is A's bridge restricted to the OpenCode-only tools, which is required in every non-C option. Stage 2 adds native file/shell, the providerExecuted translation and the `ctx.permission.assert` translation. Each stage is gated by a live check of `ask`-mode coverage, outside-workdir behaviour and compound-command permission behaviour. If stage-2 checks show unacceptable permission fidelity, fall back to A with documented limits. In every case, publish the upstream issue after owner approval.
- Open items to verify before any decision: P-checks for `ask`-mode prompts on read, write and edit; outside-workdir prompts; how cancellation of a running native bash call behaves over `session/cancel`; and re-running the `~/.vibe` isolation check with no concurrent T3 Vibe delegates.

## Late evidence (N2, N3; added while the review was running)
- N2 (`ask` mode): outside-workdir reads, writes and edits are asked. Reads inside the workdir and allowlisted bash (`echo`, `git status`, ...) are **not** asked. Option B therefore also needs Vibe config to remove the bash allowlist and force `read_file` to ask, and that config still needs a live check.
- N3: cancelling a running native bash call on Windows **leaves an orphan** (`sleep.exe` survived both the cancel and the vibe-acp exit). This is a hybrid-only Windows blocker until containment is solved. Option A is unaffected: there OpenCode's own shell runs commands with its existing tree-kill.
