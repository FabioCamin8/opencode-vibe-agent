# V — Vibe-internal tool boundary: `run_typescript`, `search_tool_functions`, `self.*`

Upstream tag `v3.1.4` (`.upstream/mistral-vibe`), read-only. Line refs are
`file:line` inside that tree. Labels: VERIFIED-SOURCE (read in this tree) or
INFERENCE (stated by source shape, not literally written).

## 1. The `run_typescript` executor

- Engine: **embedded V8, in-process**, not a subprocess. `harness/core/src/core/features/programmatic_tool_calling/code_mode/v8.rs` builds a `v8::OwnedIsolate` per round (`execute()`, v8.rs:490-500 area: `HeapLimitedIsolate::new`, `ExecutionWatchdog::start(isolate_handle, timeout)`). The host process is the `vibe-acp` Rust binary itself (deps: `deno_core = "=0.409.0"`, `deno_ast = "=0.53.3"` pinned in `harness/core/Cargo.toml`).
- Program delivery: TS is transpiled by `deno_ast` (`transpile()`, v8.rs:735-747) and compiled as the body of an `AsyncFunction` whose only declared parameters are `tools`, `step`, `input`, `console` (RUNTIME_TEMPLATE, v8.rs:1829-1830). No `require`, no `import` machinery, no module map is installed for it.
- Host APIs inside the isolate: only what RUNTIME_TEMPLATE defines. Verified in v8.rs:1073-1830:
  - `fetch` **replaced by a throwing stub** (v8.rs:1771: "fetch() is not supported in the sandbox").
  - `setInterval` throws; `setTimeout` is zero-delay-only, emulated via a microtask (v8.rs:1772-1786).
  - `Date`, `Math.random`, `performance.now`, `crypto.randomUUID/getRandomValues` are **deterministic shims** over the replay clock/seed (v8.rs:1729-1768), so a program cannot observe real wall time.
  - `WebAssembly` global deleted before any script runs and wasm mem pages set to 0 (`--wasm-max-mem-pages=0`, v8.rs:719-721); `SharedArrayBuffer` removed (v8.rs:1825); `ArrayBuffer` proxied to refuse resizable/growable buffers (v8.rs:1817+).
  - No filesystem, process, socket or env object exists in the context. A program reaches the OS **only** through entries of the `tools` object built from `__toolBindings` (v8.rs:1595-1602), and each such call becomes a recorded `pending_tool` operation that the host must dispatch (v8.rs:1414-1440, `__callTool`).
- A `console` shim only appends to in-memory buffers (v8.rs:1573-1586). `eval` is a throwing stub (v8.rs:1787).

**Answer to Q1's escape question:** within the isolate there is no path to the host OS other than the `tools` function table; outside the table, a program has no I/O at all (INFERENCE from the verified surface above; the context is created bare at v8.rs:488-500 with no host extensions registered).

**Claim labels (§1):** VERIFIED-SOURCE — engine, transpiler, template surface, all quoted line refs. INFERENCE — the "no escape path" conclusion, drawn from the verified absence of host extensions rather than an explicit statement in the source.

## 2. The tool table a program sees

- Descriptors are the session's *resolved* tools, projected into programmatic names: `context.descriptors()` -> `TypeScriptTool` list (`harness/core/src/core/features/programmatic_tool_calling/context.rs:71`); the `tools.<group>.<function>` object in the template is frozen after construction (v8.rs:1600-1602).
- Every program call goes through the **same resolver as a direct call**: `__callTool` records a `pending_tool`, the host resolves it against the immutable session snapshot and admits it in `harness/core/src/core/tools/context.rs:83` (`admit()` -> `PermissionPolicy::evaluate` -> `Run` / `Deny` / `Ask`). The comment there states it is "The one permission decision for an external call, direct or programmatic."
- `enabled_tools` / `disabled_tools` are applied upstream of this, when the tool list is built (`vibe/cli-rust/src/headless/config.rs:21-22` builds them from session options; the registry then filters what exists). A tool absent from the catalog still exists as a Rust builtin in the host (G5 live diagnostic: native builtins stay model-visible and are refused **at call time** with `approvalSource: never`; exclusion from `enabled_tools` does not remove the model's view, it only guarantees refusal).
- Consequence: `search_tool_functions`, `self.sleep`, connector tools, and MCP tools all funnel into the identical `admit()` gate; there is no second dispatch path that skips it.

**Claim labels (§2):** VERIFIED-SOURCE — descriptor build, single `admit()` resolver, and catalog filtering all read directly in this tree. INFERENCE — the "no second dispatch path" conclusion, from reading every route construction site rather than an explicit statement.

## 3. `search_tool_functions`

- Reads the in-memory discovery catalogue only: documents are pushed at session setup and by integration notices, and the tool runs `search_documents(&self.documents, request)` in-process (`harness/core/src/core/features/tool_discovery/mod.rs:143,162,175`).
- No network, no disk write, no install or MCP-connect capability. It cannot fetch code; it returns declarations that a *subsequent* `tools.*` call must still be admitted (section 2).

**Claim labels (§3):** VERIFIED-SOURCE — the catalogue read and the three cited lines. INFERENCE — "no network / no disk write / no install", stated from reading every `documents` mutation site; none of them performs I/O.

## 4. `self.*` builtins

- Exactly one is offered to programs: `self.sleep`. It is a projected builtin (`vibe/app_server/_unified_tool_projection.py:2510`) executed inside Core as a timed wait (`harness/core/src/core/features/programmatic_tool_calling/execution.rs`, `settle_sleep_result`, name `"self.sleep"` at execution.rs:1430).
- Bounded by `settings.tools.programmatic.max_sleep_ms` (default 30000; `harness/core/src/core/features/programmatic_tool_calling/settings.rs:28-36`) and fitted into the program clock before it starts (`harness/core/src/core/features/programmatic_tool_calling/time_budget.rs:89-110`, `ProgramClock::fit`).

**Claim labels (§4):** VERIFIED-SOURCE — all cited lines read in this tree; INFERENCE — that no other `self.*` builtin exists beyond the projection table's entries, which list `self.sleep` as the only `self`-namespace function a program can call (§2's single-gate finding covers the rest).
- It cannot write state, spawn work, or reach the network. Other `self.*` names in the projection table are read-only projections of host state (goal, scratchpad path checks), not OS effects. `self` is a reserved namespace a plugin cannot claim (`vibe/core/plugins/_native.py:95`).

## 5. Budgets

- Per V8 round: `DEFAULT_TIMEOUT = Duration::from_secs(2)` (v8.rs:27) enforced by a Rust watchdog thread (`ExecutionWatchdog::start`, v8.rs:490) that calls `terminate_execution`.
- Per program: `settings.tools.programmatic.max_elapsed_ms` (60000 in the default settings snapshot, `harness/core/src/core/prompt/context_snapshot.rs:42`; `max_sleep_ms` 30000) and `max_effects` 64 / `max_operations` 512 (`context_snapshot.rs:42`). When elapsed >= budget the program is stopped before its next tool call with `ProgramBudgetExceeded` (`time_budget.rs:17-35` and `execution.rs:194,1060,1148`).
- Memory: heap limit 16 MiB (`MAX_HEAP_BYTES`, v8.rs:9-13) with a one-time raise headroom, plus an `ArrayBuffer` budget (`MAX_ARRAY_BUFFER_BYTES`, v8.rs:19-23). A program cannot outlive its budget or leave host threads running: the watchdog terminates the isolate even if JS-level checks are bypassed.
- `bypass_tool_permissions` is config-gated. The v0.4 generated home set it `false` (that module is removed in v0.5, which writes no Vibe configuration at all), so with the ordinary home the user's own setting decides.

## 6. Network egress Vibe performs independently of tools

| Mechanism | Gate | Effect |
| --- | --- | --- |
| Telemetry | `enable_telemetry` (default true) | Sentry errors + usage events (`vibe/observability/sentry.py`, `vibe/core/telemetry/send.py`) |
| Experiments | GrowthBook eval via `ExperimentsService._fetch` (`vibe/app_server/_experiments_service.py:290`) | Feature-flag fetch keyed on plan/whoami caches |
| Managed/admin config | `vibe/app_server/_admin_config.py` fetch with `MANAGED_CONFIG_TIMEOUT` | Org layer applied on top of user config, enforced keys only tighten |
| Connector bootstrap | `vibe/app_server/connector_catalog.py:147` | Catalog fetch for connector tools |
| Model catalogue / whoami | caches `model_catalog_cache.json`, `whoami_cache.json` under VIBE_HOME | Model list and plan resolution |

None of these are reachable from a program; they are host-startup/session-lifecycle code paths, all disabled or inert when the corresponding config keys are off. Our generated config does not disable them (they are not tool-surface concerns), but none can act on the filesystem outside VIBE_HOME or the workspace.

## 7. Persistent writes Vibe makes on its own

| Path | Purpose | Inside workspace cwd? |
| --- | --- | --- |
| `VIBE_HOME/logs/session`, `vibehistory`, `cache.toml`, `projects.toml`, `trusted_folders.toml` | Session logs, typed-prompt history, trust store | No (VIBE_HOME only; `vibe/core/paths/_vibe_home.py`) |
| `vibe-scratchpad-<id>` | Scratchpad dir for `unified_harness_scratchpad` | No (`vibe/core/scratchpad.py:16` uses a system temp dir, cleaned after use) |
| `.vibe/config.toml` | Read-only project config layer; Vibe never writes it | Only if the project itself contains one (our G5 hostile test wrote it; Vibe refused to act on its `enabled_tools = ["*"]` because call-time refusal held) |

The scratchpad a program sees through `tools.vibe.unified_harness_scratchpad` is capability-scoped by `is_scratchpad_path` (`vibe/core/scratchpad.py:39-52`): a resolved path must be inside the runtime's own scratchpad dir.

## 8. Can project or environment input re-enable a denied tool?

- `.vibe/config.toml` in the workspace: read as the project layer, but a tool the catalog refuses is refused at **call time** regardless of the project layer's `permission = "always"` (G5 live diagnostic, `docs/gates/G5.md`: every native call returned `tool_denied`, `approvalSource: never`).
- `VIBE_*` env: our `childEnv()` scrub and `prepare()`-written config mean the parent's `VIBE_ENABLED_TOOLS` / `VIBE_BYPASS_TOOL_PERMISSIONS` never reach the child (G5: "no observable effect").
- Trust store: `trusted_folders.toml` lives in VIBE_HOME, which the plugin owns and recreates; a contaminated home is refused by `prepare()` before launch (`test/home.test.ts`).
- Admin/org policy (`_admin_config.py`) can only enforce keys on top of ours; enforced keys come from the platform, never from the workspace.

## Verdict table

| Mechanism | External side effect independently? | Evidence | Mitigation in our config, or recommended key / check |
| --- | --- | --- | --- |
| V8 program compute | No | Bare context, no host bindings (v8.rs:488-500, template 1073-1830) | None needed; keep the template as the only host bridge |
| `tools.*` from program | No — host re-admits every call through `admit()` | `tools/context.rs:83`, v8.rs:1595-1602 | v0.4 set `permission = "never"` per native tool in a generated config; v0.5 writes no Vibe config, so this rests on the user's own settings |
| `search_tool_functions` | No — in-memory catalogue read | `tool_discovery/mod.rs:175` | No key; catalogue is per-session, never persisted to disk |
| `self.sleep` | No — timed wait only, budget-fitted | `time_budget.rs:89-110`, execution.rs:1430 | `max_sleep_ms` bounds it; recommend asserting it stays enabled-only-with-cap in tests |
| Timers / WASM | No — deleted or stubbed | v8.rs:1771-1786, 1817-1825 | Keep `--wasm-max-mem-pages=0` and the `ArrayBuffer`/`SharedArrayBuffer` proxies |
| Network, FS, process outside tools | No — no such binding in the isolate | v8.rs template surface | `bypass_tool_permissions = false`; recommend a CI check that the template never gains a new host global |
| 60 s cumulative budget | Enforced pre-call and by watchdog | `time_budget.rs:17-35`, v8.rs:490 | `settings.tools.programmatic.max_elapsed_ms = 60000`; recommend asserting the watchdog fires in a test |
| Telemetry egress (Sentry + usage events) | Yes, host-only, not program-reachable | `vibe/observability/sentry.py`, `vibe/core/telemetry/send.py` | Recommend documenting `enable_telemetry` in the generated config as the one host egress switch we own |
| Admin/org config fetch | Yes, host-only | `vibe/app_server/_admin_config.py` | Org layer can only enforce keys on top of ours; recommend the plugin refuse launch if an admin layer injects `enabled_tools` beyond ours |
| Model catalogue / whoami caches | Host-only, read-after-write caches | `model_catalog_cache.json`, `whoami_cache.json` under VIBE_HOME | No key; recommend the trust-store check in G5 keep hashing `config.toml` so an attacker-planted catalogue cannot be accepted silently |
| Connector bootstrap fetch | Host-only | `connector_catalog.py:147` | `experimental_enable_*_connector` default false; recommend keeping those flags off in the generated config |
| Scratchpad writes | No — scoped temp dir, cleaned after the session | `vibe/core/scratchpad.py:16,39-52` | `include_project_context = false` keeps project scratchpads out of the model surface |
| `enabled_tools` / trust store tampering | Yes, if the host accepts a planted catalogue | G5 hostile test: planted `.vibe/config.toml` + trust entry had no effect | `prepare()` refuses a contaminated home; recommend hashing `config.toml` per launch (already done) and failing closed on mismatch |
