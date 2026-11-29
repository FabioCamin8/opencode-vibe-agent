<!-- Published 2026-11-29 as https://github.com/mistralai/mistral-vibe/issues/1704
(owner-authorized), reviewed against 3.1.5. Original draft retained below. -->

# ACP model and thinking selection writes the shared user config; expose session-scoped selection

### Component

ACP configuration negotiation (`session/set_config_option`), app-server model configuration

### Summary

ACP has no session-scoped model or thinking pick. `set_config_option` calls `resources.config.set_thinking`, which sends `config/model/write` with `reasoning_effort` but never `session_only`:

- `vibe/acp/agent.py:1085-1122` handles `"thinking"` by calling `set_thinking(level)`; the reply is `_config_options(session)`.
- `vibe/app_server/_runtime_resources.py:185-186` turns that into `write_model(reasoning_effort=level)`.
- `vibe/app_server/_unified_harness_backend_adapter.py:10794-10900` defaults to a durable write: `model_config_write_ops` sets `active_model` and `models/<alias>/thinking` in the user's writable config, plus an `OverridesLayer` entry when the session may own the level.
- `vibe/app_server/_config_write.py:39-75` is where those paths are chosen.
- `admin_config_lock` is a process-local `asyncio.Lock` (`_unified_harness_backend_adapter.py:1379`); `ConfigOrchestrator.apply_patch` documents that writes are not atomic across layers (`vibe/core/config/orchestrator.py:449-462`).
- The ACP reply reads `config.active_model.thinking` after a runtime reload (`vibe/acp/utils.py:202-213`).

The app-server already implements the capability ACP lacks: `ModelConfigWriteParams.session_only` and `_write_session_model_config` exist, but the ACP handler cannot request them. So every ACP client that selects a model or level writes the shared user configuration.

With several `vibe-acp` processes sharing one `VIBE_HOME`, the last writer wins. The session override protects most reads, but the global file changes under other sessions, and a reply can report a level the caller did not select.

### Reproduction

Official ACP only, isolated `VIBE_HOME`, no prompts, no credentials:

1. Start two `vibe-acp` processes with the same temporary `VIBE_HOME`.
2. `initialize`, then `session/new` in two temporary working directories.
3. Concurrently call `session/set_config_option` for the same model with opposite thinking levels; repeat with different models.
4. Record each reply's `configOptions` and read both sessions back.

Observed on 2026-11-29 with 3.1.4: eight concurrent same-model pairs and eight concurrent model+thinking pairs all returned the caller's own model and level, and each session's readback kept its own values. The session override layer prevented cross-session changes in this test, so the low-to-max refusal seen in production was not reproduced. At the file level the shared `config.toml` ended with only the last writer's state (`active_model` plus one model's `thinking`), confirming that the durable path is shared, last-writer-wins.

This is the gap: the session layer hides most of the race, but there is no ACP way to keep a pick out of the shared file, and no cross-process coordination for the durable path.

### Expected behavior

1. Expose `session_only` for model and thinking through `session/set_config_option` (or a session-scoped config option), matching the already implemented app-server capability. A pick made by one session must not rewrite another session's defaults.
2. If a durable write is kept, return the effective value for the session and an explicit error when a higher layer shadows the pick, rather than a reply that looks successful but reports another level.
3. For the durable path, coordinate across processes or use a compare-and-set so concurrent writes cannot interleave a read-modify-write.

### Why it matters

Parallel workers sharing a Vibe home are a supported ACP deployment. Today one worker's model or thinking selection can change the shared default for every other worker, and the affected client sees a refusal under a setting it did not choose. Clients that verify the reply (as ours does) fail safely, but the parallelism is lost and the cause is not visible to the user.

### Deterministic test

Two `vibe-acp` processes, temporary `VIBE_HOME`, no inference. Assert:

- with `session_only`, each session's reply and readback equal its own pick, and the shared `config.toml` is unchanged;
- without it, the shared file reflects the last writer while each session's readback still equals its own pick;
- concurrent opposite picks never produce a reply whose effective value differs from the request.

The second case reproduces today; the first is the requested behavior.
