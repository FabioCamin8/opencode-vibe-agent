# E — OMO Slim agent mechanics and Windows process lifecycle for a custom provider

Research for the Mistral Vibe ACP provider plugin (OpenCode v2.4.2, Windows 11).
Citations: `omo` = `C:\Users\User\.cache\opencode\packages\oh-my-opencode-slim\node_modules\oh-my-opencode-slim` (installed 2.2.18; `@latest` cache holds 3.0.4), `oc` = `.upstream/opencode` clone (v2.4.2).

Marks: [VERIFIED-SOURCE] read in installed/source; [NEEDS-RUNTIME-CHECK] plausible but unproven here; [ASSUMPTION] inference.

## 1. OMO Slim: how agents are defined and registered

- OMO Slim is loaded as a normal OpenCode plugin (listed in `opencode.json` → `plugins`). It registers preset agents via the plugin API at startup: `createAgents(runtime)` builds one `AgentDefinition` per agent (orchestrator + subagents: explorer, librarian, oracle, designer, fixer, observer, council, councillor) [VERIFIED-SOURCE] omo `dist/index.js` (~20920), names at 19050; aliases `explore→explorer`, `frontend-ui-ux-engineer→designer` at 19046.
- Final SDK configs are produced by `getAgentConfigs(runtime)` (~21148): each agent gets `mode` = `primary` (orchestrator) or `subagent`, plus `mcps` list, `displayName`, `hidden` for internal councillors [VERIFIED-SOURCE].
- Per-agent user overrides come from `~/.config/opencode/oh-my-opencode-slim.json` under `presets.<active-preset>.<agent>`: `model`, `variant`, `prompt`, `permission`, `temperature`, `color`, `options`, `inheritModelFrom` (`session` | `orchestrator`) [VERIFIED-SOURCE] `applyOverrides` (~20778), `applyModelInheritance` (~20816), `applyModelInheritanceToConfig` (~20827).

### Model + variant resolution

- `override.model` wins; then `inheritModelFrom` (`orchestrator` model or session primary model); then preset primary model; then `DEFAULT_MODELS[name]` (all `undefined` in 2.2.18) [VERIFIED-SOURCE] ~20932–20950.
- When `override.model` is an array, `_modelArray` gets `{id, variant?}` entries and `config.model` = first entry's `id` (non-orchestrator) [VERIFIED-SOURCE] ~20781–20783.
- `override.variant` (or the first array entry's variant) is copied verbatim to `config.variant` — OMO does NOT validate variant ids; validation happens in OpenCode core at `packages/schema/src/model.ts` `Model.Ref.parse` (`providerID/modelID#variant`) and in `withVariant` (`packages/core/src/model-resolver.ts:168`), which fails with `VariantUnavailableError` when the variant id is not in the model's `variants` list [VERIFIED-SOURCE].
- **Provider allowlist: none.** Model refs are plain strings split at the first `/` (omo `parseModelReference` ~27324; smartfetch `parseModelRef` ~44754). Any plugin-registered provider id works, e.g. `mistral-vibe/<model>` [VERIFIED-SOURCE].

### Subagent creation and result retrieval

- OMO does not spawn processes for subagents. Subagents are OpenCode-native `subagent`-mode agent configs; delegation rides OpenCode's session machinery (`client.session.create` / `client.session.prompt` via `@opencode-ai/sdk`) [VERIFIED-SOURCE] ~44937–44964.
- OMO hooks `session.created`/`session.updated` events to track child sessions keyed by `parentID`, `agent`, `model` (`providerID/modelID#variant` composite keys) [VERIFIED-SOURCE] ~27811, ~37174–37177, ~44778.
- Background delegation uses a task board: `task_cancel`, `task_message`, `task_status`, `task_result`, `task_revive` control tools (auto-allowed only for orchestrator; other agents default to deny) [VERIFIED-SOURCE] ~20720, `applyDefaultPermissions` ~20884.
- Wall-clock supervision: `wallClockTimeoutMs` on native `task(..., background: true)` child sessions, 0 = unsupervised, min 60 000 ms [VERIFIED-SOURCE] schema describe ~19361.

### Skills injection

- `applyDefaultPermissions` merges per-agent `skills_add` (from user config) into a `skill: {...}` permission object; `skills_include_local: true` adds local skills; `mcps` filters MCP servers per agent (`*` wildcard + `!name` exclusions, e.g. `["*", "!context7"]`) [VERIFIED-SOURCE] config schema + user config.
- The active user preset `claude-openai-mistral` assigns `mistral/zai-glm-5-3-flash` etc. — **note**: provider ids are user-chosen strings; a provider id equal to `mistral` refers to the `mistral` provider from `models.dev`, NOT our plugin. Our plugin must register a distinct provider id [VERIFIED-SOURCE] user config.

## 2. Windows process lifecycle (what our plugin must do)

Evidence: `.upstream/opencode/packages/util/src/cross-spawn-spawner.ts` (the spawner behind `Environment.Service`), `packages/core/src/mcp/stdio.ts`, `packages/core/src/persistent-pty/daemon.ts` [VERIFIED-SOURCE].

- **Spawn**: OpenCode v2 spawns MCP stdio servers through the location's `Environment` spawner: `ChildProcess.make(command, [...args], { cwd, env, extendEnv: true, stdin: stream, stdout: "pipe", stderr: "pipe", forceKillAfter: 2s })` — `stdio.ts:103–115`, `FORCE_KILL_AFTER = Duration.seconds(2)` (`stdio.ts:14`, applied via `handle.kill({killSignal: "SIGTERM", forceKillAfter})` at `stdio.ts:71–72`). Args array only — **never `shell: true`**; the spawner passes `shell` only when the command opts request it [VERIFIED-SOURCE] `cross-spawn-spawner.ts` `spawnCommand`.
- **windowsHide**: the spawner sets `windowsHide: process.platform === "win32"` (`cross-spawn-spawner.ts` spawn opts). Plugins calling `node:child_process` directly should set `windowsHide: true` too; oh-my-openagent does exactly this plus `shell: false` [VERIFIED-SOURCE] omo-openagent `dist/index.js` ~4877–4895.
- **Windows pipes**: on win32 all three stdio pipes use `"overlapped"` instead of `"pipe"` (`stdios()` in `cross-spawn-spawner.ts`). A raw `stdio: "pipe"` child still works, but matching overlapped avoids edge cases [ASSUMPTION] (derived from spawner code).
- **Process-tree kill**: on win32 the spawner's `killGroup` runs `taskkill /pid <pid> /T /F` (tree kill, forced); POSIX uses `process.kill(-pid)` on the detached group. Kill escalation: `SIGTERM` → force kill after `forceKillAfter` (spawner default `RELEASE_FORCE_KILL_AFTER = "3 seconds"`; MCP transport uses 2 s) [VERIFIED-SOURCE].
- **Scope-owned lifetime**: the MCP stdio transport acquires the child in the calling Effect scope; closing the scope kills the child regardless of transport state (`stdio.ts` `stop` + `close`, exit-grace `CLOSE_GRACE = 2s`) [VERIFIED-SOURCE].
- **Daemon example**: the persistent-pty daemon is spawned `detached: true, windowsHide: true, stdio: "ignore"`, then `unref()`ed and discovered by probing a runtime-dir file (`daemon.ts:275` region) — the pattern to use only for children that must outlive the host.
- **Parent-exit detection**: OpenCode does not notify children; the child must exit on stdin EOF (the stdio transport sets `endOnDone: true`, closing the write side on scope close) [ASSUMPTION] — vibe-acp.exe must treat stdin EOF as exit.
- **Plugin reload/dispose**: plugin sources are fingerprinted (sha256 per file) and re-imported on change; `createPluginSources(...).dispose` and `prepareSource.dispose` run cleanups on unload (`packages/plugin/src/source.ts`, `source.bun.ts` `require.cache` invalidation). Keep long-lived children tracked in a module-level registry killed in the plugin's dispose path [VERIFIED-SOURCE].
- **Plugin runtime**: plugins run in-process in the opencode binary's **Bun** runtime; `@opencode/plugin` and `effect` are provided by the host via `Bun.plugin` module registration (`runtime.ts` `ensurePluginRuntime`, `runtime-modules.ts`); foreign copies of `effect`/`@opencode/plugin` inside plugin `node_modules` are rejected [VERIFIED-SOURCE].
- **Provider registration API**: plugins receive a `Context` with `provider`, `model`, `mcp`, `agent`, `permission`, `skill` domains; `ProviderEditor.add({info, models})` registers a provider and its `Model.Info[]` (each with `capabilities`, `variants: Model.Variant[]`, `limit`, `cost`) [VERIFIED-SOURCE] `packages/plugin/src/promise/provider.ts`, `packages/schema/src/model.ts:143`.
- **Variant validation**: core `withVariant` rejects a variant absent from the model's `variants` array (`VariantUnavailableError`) — OMO's `"high" | "medium" | "max" | "xhigh"` variant strings must exist in our models' `variants` definitions or resolution fails [VERIFIED-SOURCE] `model-resolver.ts:168–176`.
- **Caveat**: 2.2.18's `.d.ts` declares `resolveAgentConfigModel` but the bundle only shows the `createAgents` fallback chain (`override.model` → librarian fallback → `primaryModel` → `DEFAULT_MODELS`); final `config.model` for non-orchestrator agents is the first `_modelArray` id [VERIFIED-SOURCE] ~20778–20870.

## 3. Compatibility requirements for our provider

1. Register a provider whose id does not collide with built-ins or the user-configured `mistral`, `openai`, `claude-agent`, `minimax-coding-plan`, `opencode-go`, `deepseek` ids [VERIFIED-SOURCE] (user config presets).
2. Expose every model with a `variants` array containing the ids OMO Slim's user config assigns (`high`, `medium`, `max`, `xhigh`) or the agent fails model resolution [VERIFIED-SOURCE] `model-resolver.ts` + `Model.Ref.parse`.
3. Accept model refs parsed as `providerID/modelID` (first-slash split; modelID may itself contain `/`) [VERIFIED-SOURCE].
4. Speak stdio JSON-RPC frames tolerant of `overlapped` pipes; exit on stdin EOF [VERIFIED-SOURCE] (spawner behavior); keep a dispose path that kills the child tree (`taskkill /T /F` equivalent) [VERIFIED-SOURCE].
5. Survive plugin reload: on file change the plugin module is re-imported; a stale long-lived child must be killed via the dispose cleanup, not leaked [VERIFIED-SOURCE] (source.ts + runtime.ts).

## 4. Open questions

- Whether OMO Slim 3.0.4 (`@latest` cache) changes variant/permission handling — 3.0.4 ships only bundles here; behavior compared against 2.2.18 only [ASSUMPTION].
- Exact `Model.Info` fields a provider plugin must fill for the model picker (`status`, `limit.context`, `cost[]`) — defaults exist (`Info.default`), but picker display needs `name` and `limit` [NEEDS-RUNTIME-CHECK].
- Whether `experimental.generate.text` (plugin Context) routes through arbitrary providers — untested here [NEEDS-RUNTIME-CHECK].
