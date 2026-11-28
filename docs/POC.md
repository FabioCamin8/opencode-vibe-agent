# PoC report

## P1 — vibe-acp under a plugin-owned VIBE_HOME (2026-11-28, protocol test, no inference)
Script: `poc/probe_home.py` (initialize → session/new → set_config_option(model) per model; env scrubbed of `VIBE_*`, `VIBE_HOME` = fresh temp dir, `CREATE_NO_WINDOW`).
Runtime: vibe-acp 3.1.4 (`agentInfo {name:"@mistralai/mistral-vibe", version:"3.1.4"}`).

Observed [VERIFIED-RUNTIME]:
- Fresh home bootstraps itself (config.toml, caches, whoami_cache.json); `session/new` succeeds — no auth error under a non-default VIBE_HOME (keyring credential used by Vibe itself). Full auth proof still needs one inference turn (G1 part 2).
- `~/.vibe/config.toml` SHA-256 unchanged before/after (8901359e…f4).
- `set_config_option(model)` writes `active_model` into `$VIBE_HOME/config.toml` of the plugin home only.
- First `session/new` advertises only `mistral-large-4-0`, `mistral-medium-3.5` (catalog not yet loaded); after the first `set_config_option` the advertised list becomes the remote catalog: `mistral-large-4-0, mistral-medium-latest, zai-glm-5-3, zai-glm-5-3-flash, deepseek-v4-1-flash-1017` (= T3's list). Non-advertised catalog ids are accepted by `set_config_option`.
- Thinking levels per model (from `configOptions.thinking` after selecting the model):
  | model | thinking levels | default |
  |---|---|---|
  | mistral-large-4-0 | low, medium, high | high |
  | mistral-medium-latest (alias mistral-medium-3.5) | off, high | high |
  | deepseek-v4-1-flash-1017 | off, low, high, max | high |
  | zai-glm-5-3-flash | low, high, max | high |
  | zai-glm-5-3 | (not probed; catalog says low, high, max) | |
- Remote catalog payload (cached by Vibe in `$VIBE_HOME/model_catalog_cache.json`, internal file) carries `max_context_length` and `capabilities.vision` per model, e.g. deepseek 1,048,576; glm-5-3-flash 1,048,576. Not part of ACP; plugin should prefer ACP data (`usage_update.size`) and treat the cache as non-contract.
- Process exits 0 on stdin close; no stderr.

Design consequences: discovery = session/new + one set_config_option to trigger catalog load, then iterate advertised models (SPEC §6 holds, with the "trigger load" step added). Isolation design (SPEC §5) holds at protocol level.

## P2 — one inference turn under plugin-owned VIBE_HOME (2026-11-28 08:26 UTC, live, 1 request)
Script: `poc/turn.py`, model `zai-glm-5-3-flash`, thinking `low`, prompt "Reply with exactly the two letters OK…", default (unrestricted) generated home.
Observed [VERIFIED-RUNTIME]:
- `PromptResponse {stopReason:"end_turn", usage:{inputTokens:28234, outputTokens:3, totalTokens:28237}}` in 3.3 s; `agent_message_chunk "OK"`.
- **Auth G1 passed**: official runtime authenticated via keyring under a non-default VIBE_HOME; nothing read or copied by us.
- **Billing G2 (indirect)**: owner's account has api_budget exhausted and post-2026-12-01 attribution rules, and the request succeeded ⇒ it was not charged to the API allowance. Direct billing-view delta not observed by us (needs owner's console; a 28k-token request is likely below displayed precision). Status: PASSED-INDIRECT, owner confirmation welcome.
- Usage wire format: `PromptResponse.usage` has no `cachedReadTokens` field when 0; `usage_update` fires several times per turn: early ones zero, final `{used:28237, size:400000, _meta:{steps:2, promptTokens:28234, completionTokens:3, cachedTokens:0, totalTokens:28237, lastTurnTotalTokens:28237}}`. `size` = 400000 = catalog `auto_compact_threshold` for this model (catalog `max_context_length` is 1,048,576) ⇒ `size` is the compaction budget, not the raw context window.
- Cost finding: 28,234 prompt tokens for a trivial prompt = Vibe default system prompt + full native tool definitions. Restricting tools + neutral prompt (SPEC §5/§8) is also an allowance-efficiency requirement; measure after restriction.
- `session_info_update` sets a title from the first prompt (Vibe-side; harmless, not forwarded).
