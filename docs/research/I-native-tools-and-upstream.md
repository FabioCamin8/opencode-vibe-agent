# I — Native Vibe tools vs the 60 s budget; upstream issue scan (orchestrator, 2026-11-28)

Source: mistral-vibe v3.1.4 @ e76235b2 (`.upstream/mistral-vibe`). Labels: [VERIFIED-SOURCE] read by the orchestrator.

## Native tools are NOT under the programmatic budget
- [VERIFIED-SOURCE] Exposure enum `Programmatic | Direct | DirectAndProgrammatic`; only the first and last are programmatic (harness/core/src/core/config.rs:47-56).
- [VERIFIED-SOURCE] Native file-system tools are exactly `read_file`, `write_file`, `edit`, `bash` (or the platform command tool) (harness/core/src/core/features/file_system/mod.rs:175-192) and are assembled with `file_system::Exposure::Direct` (harness/core/src/core/tools/resolved/assembly.rs:84-95, 128-135).
- [VERIFIED-SOURCE] Bash has its own timeout: default 120 s, max 300 s (harness/runtimes/python/python/mistralai_vibe_local_harness/vibe/_shell_tools.py:41-47), user-configurable via `tools.<bash>.default_timeout` / `tools.<bash>.max_timeout_seconds` (vibe/app_server/_runtime.py:205-229; vibe/core/config/vibe_schema.py:495-510). On timeout the command is stopped and output kept with `timed_out` (file_system/bash_timeout.rs:61).
- [VERIFIED-SOURCE] Vibe app tools (todo, scratchpad, cron, start_session, enter_worktree, projects, session peers, goals) are `direct` or `direct_and_programmatic` (vibe/app_server/_provided_tools.py:225-400); `ask_user_question` is `direct` (vibe/app_server/_runtime.py:2253-2264).
- [VERIFIED-SOURCE] Only externally supplied tools default to programmatic: MCP (`_host.py:5762,5783`), plugin catalog default (`vibe/core/plugins/_catalog.py:508-511`, overridable only by a plugin manifest override), app-server client tools (`_client_provided_tools.py:81`).
=> B1 is specific to host-supplied tools. Direct native tools run as their own model step with their own timeout.

## ACP client fs/terminal = execution backend for native Direct tools
- [VERIFIED-SOURCE] When the ACP client declares `fs.readTextFile`/`fs.writeTextFile`/`terminal`, vibe-acp declares app-server client tools `filesystem/read|write`, `terminal` (vibe/acp/agent.py:686-705). These are execution backends (`ClientToolHandler`: read/write text file, create/wait/output/kill/release terminal — vibe/app_server/client_tools.py) dispatched from session requests (vibe/app_server/session.py:1020-1090), not model-visible tool definitions. The model still sees native `read_file`/`write_file`/`edit`/`bash` (Direct).
- [INFERRED] So a host can execute Vibe's native bash/file tools in its own process (ACP terminal / fs), with bash's 120–300 s timeout and no 60 s program cap. Needs a P-class check (no LLM) and one live turn to confirm.
- Native-tool approval goes through ACP `session/request_permission` (vibe/acp/agent.py:915).

## Restriction caveats (upstream open issues)
- #1552 (open, 2026-11-18): under the unified runtime `enabled_tools`/`disabled_tools` do NOT remove filesystem builtins (`bash`, `write_file`, `edit`) from the model's catalogue; a filtered builtin is only denied when called. Reproduced on 3.1.3.
- #1431 (open, 2026-11-05): `run_typescript` and `search_tool_functions` cannot be disabled; `RustProgrammaticToolSettings.mode` exists but is not wired.
=> "Restrict native Vibe tools" is enforceable only at call time (deny), not at catalogue level, in 3.1.4.

## Upstream scan for B1 (gh search, mistralai/mistral-vibe, 2026-11-28)
Queries: "programmatic 60", "mcp timeout", "max_elapsed_ms", "MCP tool direct", "tool timeout acp", "programmatic budget", "tool_timeout_sec", "MCP tool 60 seconds", "timed out MCP", "run_typescript timeout", "search_tool_functions", "long running MCP tool", "tool_timeout"; plus all issues with "mcp" in title (~40).
- No existing issue or PR reports the 60 s programmatic budget for MCP / client tools or asks for direct MCP exposure.
- Related: #1431, #1552 (above); #1240 (open) MCP `tools/list_changed` ignored; #683 (open) MCP tools not executable after /resume; #1638 (open) crash on model-invisible MCP Apps tool; #1516 (open) MCP approval dialog lacks arguments.

## Addendum (2026-11-28, second pass)
- [VERIFIED-SOURCE] v3.1.5 (fb7511a) still hardcodes `max_elapsed_ms=60_000` (vibe/app_server/_runtime.py:2247).
- #1231 (open, 2026-10-11): `run_typescript` waiting on `subagent.wait` is killed by the "process safety deadline" (non-retryable). Resume then **re-executes the unrecorded tail of the program** (duplicate side effects). Same budget family as B1, and an argument against any design that parks host tools inside programs.
- Owner-provided: the Vibe plugin docs (https://docs.mistral.ai/vibe/code/cli/plugins) state that `toolOverrides.exposure` currently changes only the displayed catalogue, not the model-visible tools. Source shows the catalog override path (vibe/core/plugins/_catalog.py:508-511) but nothing contradicting the docs for model exposure. Not pursued for B1.
- [VERIFIED-RUNTIME, POC N1] Native tools run in-process even when the ACP client advertises fs/terminal: there are no fs/* or terminal/* callbacks. Native bash ran 75 s without a cap.
- [VERIFIED-SOURCE] Vibe's own workspace boundary: a path outside the workdir becomes an `ask` (OUTSIDE_DIRECTORY scope), or a refusal under `outside_workdir = "deny"` (global or per-tool) (vibe/app_server/_unified_permissions.py:377-413; vibe/core/config/vibe_schema.py:1043-1050, 2164-2167). A shell start whose cwd or env differs from the shell's own is asked unscoped (_unified_permissions.py:635-660). Command contents are matched by Vibe command-pattern rules, not OpenCode's bash parser.
- [VERIFIED-SOURCE] Bash timeout is configurable through supported config (`[tools.bash] default_timeout`, `max_timeout_seconds`) in the plugin-owned config.toml. Defaults are 120/300 s.
