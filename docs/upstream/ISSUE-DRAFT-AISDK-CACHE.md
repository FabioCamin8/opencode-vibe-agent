<!-- Not published as a new issue: https://github.com/anomalyco/opencode/issues/67116
already reports the root cause (open fix in #67129). Converted to a supporting comment,
posted 2026-11-29: https://github.com/anomalyco/opencode/issues/67116#issuecomment-7259973006.
Original issue draft retained for history. -->

# AISDK language-model cache survives the plugin scope that supplied it

### Component

Plugin host (`PluginSupervisor`, `Plugin.activate`), AI SDK bridge (`@opencode/AISDK`)

### Summary

`AISDK.hook` registers an SDK hook in an array and installs a finalizer that removes it when the plugin scope closes. `AISDK.language` resolves a model by first checking two caches and only then running the hooks:

- `d`: SDK by `{providerID, canonical, package, settings, headers, body}`
- `a`: language model by `{providerID, canonical, id, modelID, package, settings, headers, body, limit}`

Neither cache is invalidated when a hook is removed, when the hook set changes, or when a plugin scope closes. A language model built with a disposed plugin's objects therefore stays reachable for the life of the service:

1. Plugin instance P1 registers `sdk` and its language model is resolved and cached.
2. P1's scope closes (reload, config change, workspace recreation); its resources are disposed.
3. A later request for the same key returns the cached language model from step 1, before `runSDK` can offer the new hook.

The failure mode is a request reaching a disposed resource (in our case `vibe-agent: the plugin is shutting down`), and it persists until the process or service restarts.

A second, related lifecycle gap makes a local plugin unable to recover: a file target's revision is `JSON.stringify([target, version])` with `version` undefined, so a source change keeps the same revision. `Plugin.activate` compares by id and revision, sees no change, and keeps the previous activation. When a reload fails, `PluginSupervisor.resolve` keeps the previous entry so the plugin still shows as active, and the failed source is listed separately. That is exactly the observed UI: a green `opencode-vibe-agent` entry and a red local-path entry with `Plugin failed to load`.

### Reproduction

Deterministic, no model and no inference:

1. Register a plugin whose `aisdk.hook("sdk")` supplies a language model carrying a disposable object (a generation token, or a resource with a closed flag).
2. Resolve a model for that provider once, populating both caches.
3. Close the plugin scope (or re-activate the plugin) and register a new hook carrying a new object.
4. Resolve the same model key again and assert the language model carries the new object.

Expected: the new hook's language model. Current: the cached one from step 2. A host-level test can do this with a fake plugin and no provider call.

For the activation gap: register a local-path plugin, resolve a model, change the source in a way that makes the reload fail, and assert the plugin is deactivated or its effect re-run with a fresh scope. Current: the previous entry stays active while its scope is gone.

### Observed in a real run

OpenCode Desktop 2.4.2, one process, 2026-11-29 UTC. Our plugin was registered once, by local path (no duplicate plugin id in the log).

- 898 failed reloads of that path between 16:06:34 and 17:09:42, all `SyntaxError: Export named 'turnUsage' not found in module ...\src\model\convert.ts`, after the source file changed at 16:06:32. The stale Bun module graph kept an importer of a removed symbol.
- Last successful loads: 16:50:28.786 and 16:50:33.810.
- Ten worker sessions started at 16:54:45.42-.43. Four requests whose model settings selected thinking `max` were refused with the plugin's shutdown error between 16:54:46.38 and 16:54:47.72; five requests selecting `high`/`low` ran to completion; one failed for an unrelated configuration reason.
- A later session selecting `max` was refused identically at 17:07:25 and 17:07:37; a new message could not recover.

The variant maps to distinct `settings` (`{ thinking: level }`), hence distinct cache keys. The failed set corresponds to keys resolved before the last activation; the successful set corresponds to keys resolved after it. The exact disposal event is not logged, so that boundary is inferred from the last successful loads and the variant correlation, not observed directly.

### Expected behavior

1. Invalidate the SDK and language-model caches when the hook set changes or a hook scope closes, or key them by a hook-generation value.
2. Do not retain an activation whose scope has closed. A failed reload should deactivate the plugin or re-run the previous effect in a fresh scope, not keep a stale entry marked active.
3. Give local file targets a content-derived revision so `Plugin.activate` notices a source change.

### Impact

Any plugin that supplies a language model from a disposable scope can hand a dead resource to later requests after a reload. In a host with parallel sessions this surfaces as intermittent, model-setting-dependent failures rather than a clean plugin error, and no session-level retry can recover it. A plugin cannot correct it from its own scope without keeping resources alive past disposal, which would defeat the lifecycle contract.
