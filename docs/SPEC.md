# Specification: `vibe-agent` — native Mistral Vibe provider for OpenCode V2

Status: DRAFT v0.1 (2026-11-28), pre-review. Evidence lives in `docs/research/A–E` and `docs/STATUS.md`.
Markers: **[V]** verified in source/runtime, **[R]** needs runtime confirmation in the PoC, **[D]** design decision.

## 1. Goal and non-goals

A standalone OpenCode V2 plugin that registers provider `vibe-agent` whose models are served by the
**official `vibe-acp` runtime** over ACP, authenticated by the official Vibe login. Any OpenCode/OMO Slim agent can
use `"model": "vibe-agent/<model>", "variant": "<thinking>"` like any other provider. Functional reference: native
`claude-agent` (OpenCode `packages/core/src/plugin/provider/claude-agent`, MIT).

Non-goals: new harness, generic ACP framework, HTTP/OpenAI proxy, forwarding LLM, own DB/daemon, patching Vibe,
touching api.mistral.ai directly, V1 support.

## 2. Confirmed OpenCode interfaces (v2.4.2 @ fc31a485) [V]

- SDK `@opencode/plugin@2.4.2` (Promise flavor `{ id, setup(ctx) }`); `@ai-sdk/provider@3.0.8` `LanguageModelV3`.
- `ctx.provider.transform(e => e.add({ info, models }))`, `ctx.provider.reload()`; `info.package = "aisdk:@opencode-vibe/vibe-agent"`.
- `ctx.aisdk.hook("sdk", evt => evt.sdk = { languageModel }, { providerID })`.
- `ctx.session.hook("model.request", …, { providerID })` → request kind `primary|compaction|title|generate`; core sets `x-opencode-session-id`.
- `ctx.event.subscribe` (`session.execution.*`, `session.deleted`), `ctx.storage` (per-plugin KV).
- `Model.Info.variants = [{ id, settings }]`; unknown variant ids are rejected by core (OMO passes `variant` verbatim) → variants must equal what Vibe advertises.

## 3. Architecture and ownership

```
OpenCode core ──LanguageModelV3.doStream──▶ VibeLanguageModel ──▶ SessionManager (per OpenCode session)
     ▲  tool exec + permissions                      │                 │ spawn/kill, ACP client (official SDK)
     │  history (canonical)                          │                 ▼
     │                                               │           vibe-acp.exe  (VIBE_HOME = per-session dir)
     └── tool results in next doStream ◀── ToolBridge (MCP streamable-http on 127.0.0.1, park/resume) ◀── MCP tools/call
```

| Module | Responsibility |
|---|---|
| `plugin.ts` | define plugin; register provider, aisdk hook, model.request hook, event subscriptions; dispose kills all children |
| `runtime/locate.ts` | find `vibe-acp`: plugin option `binary` → env `VIBE_ACP_PATH` → PATH → `~/.t3/tools/mistral-vibe/<newest>/<platform>/vibe-acp(.exe)` → uv tool dir. Never downloads. |
| `runtime/home.ts` | create plugin-owned Vibe homes and generated `config.toml`/prompt files; never reads/writes `~/.vibe` except nothing (keyring is read by Vibe itself) |
| `runtime/process.ts` | spawn (no shell, `windowsHide`, args array, scrubbed env), stdin-EOF shutdown, `taskkill /T /F` tree kill, module-level registry, idle shutdown |
| `acp/connection.ts` | official ACP TypeScript SDK `ClientSideConnection`; honest `clientInfo {name:"opencode-vibe-agent", version}` |
| `bridge/server.ts` | MCP SDK streamable-http server; one route + bearer token per Vibe session; tools = current OpenCode tool defs |
| `bridge/pending.ts` | parked MCP calls keyed by bridge-generated call id; single resolution; cancellation |
| `model/language-model.ts` | V3 `doStream`: kind routing, sync decision, config apply, prompt/continue, event → stream-part translation, usage |
| `sync/*` | fingerprint/record/decide adapted from claude-agent (MIT, attribution) |
| `catalog.ts` | dynamic model + thinking discovery, cached in `ctx.storage`, background refresh + `provider.reload()` |

## 4. Vibe runtime, transport, authentication

- Transport: stdio JSON-RPC, ACP protocolVersion 1 (Vibe SDK `agent-client-protocol 0.11.0`) [V]. Client SDK: official ACP TS SDK (version pinned after compatibility check [R]).
- Auth: official only. Credential is in the OS keyring service `ai.mistral.vibe` [V]; Vibe reads it itself. If `session/new` fails with `-32000 "Missing API key…"` [V], the provider surfaces an auth error telling the user to run the official Vibe login (`vibe` CLI / `vibe-acp --setup`). We never read, copy or store credentials. Whether keyring auth works under a non-default `VIBE_HOME` [R] — PoC gate G1.
- Identity: honest `clientInfo`; Vibe itself stamps requests with `agent_entrypoint="acp"` + client name [V]. No `call_source`/clientInfo spoofing [D].
- Policy basis: Mistral (2026-11-23): "The use of Mistral harnesses via ACP with third-party tools is accepted." Owner's account already runs post-2026-12-01 attribution rules with API allowance exhausted, so a successful request ⇒ billed to Vibe allowance (verify with billing view) [R].

## 5. Isolation: per-session Vibe home [D]

Problem [V]: ACP `set_config_option(model|thinking)` persists into `$VIBE_HOME/config.toml` (no `session_only` over ACP).
Using `~/.vibe` would rewrite the user's global default and leak across sessions; concurrent processes sharing one home race on that file.

Decision: **one `vibe-acp` process per OpenCode session, each with its own `VIBE_HOME`** at
`%LOCALAPPDATA%\opencode-vibe-agent\homes\<sha(opencodeSessionID)>` (XDG equivalent elsewhere). Consequences:
- model/thinking writes are confined to that session; `~/.vibe/config.toml` is never touched (hash-verified in tests);
- Vibe session storage (for `session/load` resume) is per OpenCode session;
- user's `~/.vibe` MCP servers, skills, agents, trusted folders are NOT loaded (OpenCode owns those);
- child env is scrubbed of all inherited `VIBE_*` variables before we set our own (user env must not re-enable tools);
- homes deleted on `session.deleted`; idle process shutdown (claude-agent uses 5 min) with resume on next turn.
Discovery uses a separate `discovery` home.

Generated `config.toml` (per home) [R for exact keys/naming]:
- `enabled_tools = ["<bridge tool pattern>"]` — allowlist only bridge tools; Vibe filters before publishing, so disabled native tools (bash, edit, write_file, read_file, grep, task, web_*, skill, todo, `vibe.*` provided tools) never reach the model [V].
- bridge MCP server entry with `tool_timeout_sec` large enough that OpenCode (incl. human permission prompts) owns timing [D, §7].
- `auto_compact_threshold` = highest allowed value (cannot be disabled [V]) so OpenCode compaction leads.
- `system_prompt_id = "opencode"` + `prompts/opencode.md` (see §8).
- default approval mode `ask` + `tool_modes` allowing only bridge tools (defence in depth: any unexpected native tool permission request is rejected by our client).
Client capabilities: no `fs`, no `terminal`, no elicitation (auto-disables `ask_user_question`) [V].

## 6. Model and reasoning discovery

- Catalog is remote and dynamic (`/model-catalog`) [V]; never hardcoded. Discovery: start a discovery process, `session/new` in an empty temp dir, read `configOptions.model` options; for each model `set_config_option(model)` (writes only the discovery home) and read that model's `thinking` options and `usage_update.size` (context window); then delete the probe session. Cache in `ctx.storage`; refresh at most once per plugin start in the background; `provider.reload()` on change.
- `Model.Info`: id = Vibe model id/alias as advertised; `variants` = advertised thinking levels exactly (`off` included only if advertised); `limit.context` = reported window or unknown; cost unknown (subscription) — never invented; `capabilities.tools = true`, input text (images only if verified [R]).
- Selection: variant → `providerOptions["vibe-agent"].thinking`; before each prompt the session's current `configOptions` are compared and `set_config_option` is sent only on change, at a turn boundary [V: picks during a turn are parked].
- Acceptance targets (owner): DeepSeek V4.1 Flash, GLM 5.3 Flash — ids/levels confirmed at runtime, not coded.

## 7. Tool bridging and permissions

Lifecycle (park/resume, as claude-agent):
1. `doStream` passes the request's function tools to the session's bridge route (MCP `tools/list`; `notifications/tools/list_changed` when they change; if Vibe ignores list_changed [R], restart the process and `session/load`).
2. Vibe calls `tools/call` → bridge assigns a fresh call id (UUID), parks the call, and the active `doStream` emits `tool-input-start/delta/end` + `tool-call` with that id.
3. When Vibe's turn is blocked only on parked calls, `doStream` finishes with `finishReason: tool-calls` [R: step-boundary rule, see G4].
4. OpenCode evaluates permissions, executes, records history; next `doStream` carries `tool-result`s.
5. Results are matched **by call id only** (never by name/args) and resolve the parked MCP request exactly once; Vibe continues the same turn; new events stream into the new `doStream`.
- Late/duplicate results: ignored if already resolved; a result for an unknown id (e.g. after a Vibe-side failure) is delivered to Vibe as context in the next prompt, never re-executed.
- Errors: OpenCode tool errors → MCP `isError: true` content. Denied permission → OpenCode's denial result is passed through verbatim.
- Timeouts: we do not add timeouts. Vibe's default MCP `tool_timeout_sec=60` [V] is replaced in our generated config by a value well above any OpenCode tool budget; the exact behaviour beyond the old 60 s, cancellation, and repeated delivery are PoC gate G3.
- Cancellation: `abortSignal` → `session/cancel`; parked calls resolved with an MCP error "Cancelled by user."; Vibe's known limit: cancellation is not propagated to MCP servers [V] — our bridge handles it because it owns the parked state.
- Non-bypass: native tools absent from the published list [V]; no fs/terminal capability; scrubbed env; fresh untrusted home (no project `.vibe` config [R]); any `session/request_permission` for a non-bridge tool is rejected and logged.

## 8. System prompt and instructions [D, R]

There is no ACP way to set a system prompt [V]. Vibe's builtin prompt describes Vibe's own (disabled) tools.
Decision for PoC: per-home `system_prompt_id = "opencode"` with a short neutral prompt file stating that tools are
provided by the host and that host instructions arrive in `<opencode-system>` blocks; OpenCode's system messages are
sent as the first block of the session's first prompt and re-sent (as an update block) when their fingerprint
changes. Prompts never start with `/` (Vibe intercepts slash commands [V]). Alternative (per-agent Vibe agent
profiles with generated prompt files) evaluated only if G5 shows instruction-following problems.
Policy note: this uses Vibe's documented customization; flagged as part of the open policy question (§13).

## 9. Session identity, history, compaction, resume

- Key: `x-opencode-session-id`. Record in `ctx.storage`: `{ vibeSessionID, homeID, groups:[{hash, vibeMessageID?}], systemHash, toolsHash, interrupted? }`.
- Sync (adapted from claude-agent `sync/fingerprint|decide`): `continue` (pending tool results only), `catch-up` (send only groups Vibe has not seen), `changed` (prefix diverged: `session/fork` at last matching message if message ids available [R], else fresh), `fresh` (new Vibe session, history rendered as one user message).
- Kinds: `primary` as above; `compaction`/`generate` as branch (`session/fork`, prompt, delete fork) [R], fallback fresh throwaway session; `title` standalone throwaway session without tools, deleted afterwards. After OpenCode compaction the history diverges → `fresh` with the summary.
- Resume after OpenCode restart: respawn with same home, `session/load` → `catch-up`. Interrupted turns: Vibe transcript is kept; outcome of any tool call is taken from OpenCode history; nothing is replayed.
- Forks of OpenCode sessions get their own home/record (`changed`/`fresh` path).

## 10. Streaming and usage

- `agent_message_chunk` → text parts; `agent_thought_chunk` → reasoning parts; bridge calls → tool parts; Vibe-side compaction tool call → ignored in stream (logged); `stop_reason end_turn|max_tokens|cancelled|max_turn_requests` → finish reasons `stop|length|other|other`.
- Usage: Vibe reports **session-cumulative** prompt/completion/cached tokens (`PromptResponse.usage`, `usage_update._meta`) [V]. Per step we report deltas against the snapshot at step start; `inputTokens.cacheRead` = delta cached; `cacheWrite`, `reasoning` = undefined (not reported) — unknown ≠ 0. Context occupancy from `usage_update.used/size` in provider metadata. Exact wire numbers [R].

## 11. Errors and quota

Auth (`-32000 Missing API key`) → `LoadAPIKeyError`-like auth error with login instructions; quota/rate-limit (`402`/`2303`/`2304`, `_session/retrying`) surfaced verbatim with retryable flag as Vibe reports it; no retries, fallbacks or provider switching added by us. Process crash → current step fails with an error; next request respawns and resumes.

## 12. Windows process management

Spawn with args array, `shell:false`, `windowsHide:true`, cwd = session directory; kill = close stdin → 2 s → `taskkill /pid <pid> /T /F` (pattern from OpenCode `mcp/stdio.ts`) [V]. Module-level registry survives hot-reload re-import; plugin dispose and `process.on("exit")` kill all. Paths with spaces tested.

## 13. Open questions (owner / policy)

1. Policy: does Mistral's "harness via ACP with third-party tools" acceptance cover Vibe with all native tools disabled and a custom system prompt (Vibe used mostly for inference)? Measure billing (G2) and, if owner wants certainty, ask Mistral.
2. Provider id `vibe-agent` (mirrors `claude-agent`) — owner may rename.

## 14. PoC gates (must pass before full implementation)

- G1 Auth + streaming under a plugin-owned `VIBE_HOME`; `~/.vibe/config.toml` hash unchanged.
- G2 Billing: one minimal request; vibe_budget changes, api_budget (exhausted) unaffected.
- G3 Bridge tool call parked > 60 s (old default) and > configured budget behaviour; cancellation; no duplicate delivery.
- G4 Step-boundary rule for parallel tool calls (event ordering of `tool_call` updates vs MCP calls).
- G5 Native tools invisible and unusable (model asked to run bash/edit; project `.vibe` config ignored).
- G6 Plugin registers provider/models visible in OpenCode; an OMO agent uses it end-to-end through OpenCode permissions.

## 15. Acceptance criteria

Mission §13 + owner live-testing list (`docs/STATUS.md`), each with evidence class: mocked / protocol / live.
Compatibility matrix vs claude-agent maintained in `docs/COMPATIBILITY.md`.

## 16. Licensing

OpenCode (MIT): adapted sync/pending/usage logic carries attribution in `NOTICE`. Vibe (Apache-2.0) is not vendored.
Reuse from pi-mistral-bridge / acpbridge / t3code: pending research C.
