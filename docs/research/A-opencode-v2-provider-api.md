# Research A: OpenCode V2 provider registration API and the native claude-agent provider

Research for: standalone OpenCode V2 plugin that registers a model provider backed by the
Mistral Vibe ACP runtime (`vibe-acp`), mirroring OpenCode's native `claude-agent` provider.

**Inspected source:** <https://github.com/anomalyco/opencode>, tag `v2.4.2`,
SHA `fc31a485317970bcf6be7b431a9830aaef875731`, shallow clone (depth 50) at
`.upstream/opencode/`. License of that repo: **MIT** (root `LICENSE`, `package.json` `"license": "MIT"`).
The clone was treated as untrusted data: no scripts run, no deps installed.

**Claim markers used:** `[VERIFIED-SOURCE]` (file path:line in the v2.4.2 tree), `[DOCUMENTED]`,
`[INTERNAL/EXPERIMENTAL]`, `[UPSTREAM-CLAIM]`, `[NEEDS-RUNTIME-CHECK]`.

---

## 1. TL;DR

A third-party plugin **can** register a genuine model provider in OpenCode V2. Both the
Promise (`@opencode/plugin`) and Effect (`@opencode/plugin/effect`) plugin APIs expose:

- `ctx.provider.transform(editor => editor.add({ info, models }))` — adds a provider + models to
  the registry. They appear in model selection and can be assigned to agents via
  `"model": "<provider>/<model>"`.
- `ctx.aisdk.hook("sdk" | "language", cb, { providerID })` — supplies the actual
  AI SDK **`LanguageModelV3`** implementation at request time.

The native `claude-agent` provider is an **internal plugin** (Effect-based, registered in core's
plugin list, receives extra core services), but nearly everything it does for provider
registration and model adaptation is achievable through the public API. What is *not* reachable
from a public plugin: `Environment.Service` (remote detection), and the fact that core itself
injects the request-kind/session headers via provider-scoped session hooks — which a public
plugin can equally do (`ctx.session.hook("model.request", ..., { providerID })` is public).

Precedent that this works for third parties: the published `opencode-kiro` plugin (v0.5.2) is an
ACP-backed provider plugin for OpenCode V2 using exactly this shape — `provider.transform` +
an AI SDK provider that speaks ACP to a local binary (`kiro-acp-ai-provider`). `[UPSTREAM-CLAIM]`
(GitHub issue anomalyco/opencode#54536, npm `opencode-kiro` package description).

---

## 2. Plugin SDK: package, versions, exports

- npm package: **`@opencode/plugin`**, version **2.4.2** = the OpenCode release version; `latest`
  dist-tag is 2.4.2 (checked against the npm registry on 2026-…; `npm view @opencode/plugin version`).
  `[VERIFIED-SOURCE]` for the repo side: `.upstream/opencode/packages/plugin/package.json`
  (`"name": "@opencode/plugin", "version": "2.4.2"`), tag v2.4.2. `[NEEDS-RUNTIME-CHECK]` that the
  installed binary `~/.bun/bin/opencode` (v2.4.2) loads external plugins against this exact SDK.
- The V1 package `@opencode-ai/plugin` (1.15.13 in `~/.config/opencode/package.json`) is the **V1**
  SDK. V1 plugins are migrated via `services/site/src/docs/content/build/plugins/migrate-v1.mdx`.
  Our plugin must depend on `@opencode/plugin` 2.4.2, not `@opencode-ai/plugin`.
  `[VERIFIED-SOURCE]` packages/plugin/package.json.
- Package exports `[VERIFIED-SOURCE]` packages/plugin/package.json `exports`:
  - `.` → `src/promise/index.ts` (Promise/classic API; also re-exports all `@opencode/schema/*`)
  - `./effect` → `src/effect/index.ts` (Effect API)
  - `./host`, `./runtime`, `./tui`, `./gui`, `./rpc`, and `./*` → `./src/*.ts`
- Key exported types for a provider plugin:
  - `Plugin.define` (both flavors) — packages/plugin/src/promise/plugin.ts:67-73,
    packages/plugin/src/effect/plugin.ts:65-70. Default export must be
    `{ id: string, setup(ctx) }` (promise) or `{ id: string, effect(ctx) }` (Effect).
    `[VERIFIED-SOURCE]` packages/core/src/plugin/module.ts:91-105 (`Module` schema: default export
    is a union of `{id, effect}` / `{id, setup}`; loadServer enforces "Plugin must export a default
    definition with an id and an effect or setup function", module.ts:206-210).
  - `Provider.Info`, `Provider.Info.empty(id)`, `Provider.ID.make`, `Provider.aisdk`-equivalent
    prefix `aisdk:` — packages/schema/src/provider.ts:124-136, packages/core/src/aisdk-native.ts:7-9.
  - `Model.Info`, `Model.Info.default(providerID, id)`, `Model.ID.make`, `Model.Variant` —
    packages/schema/src/model.ts:109-114 (Variant), 131-174 (Info + default).
  - `AISDKDomain` hooks (`sdk`, `language` events, `language?: LanguageModelV3`) —
    packages/plugin/src/effect/aisdk.ts (and promise/aisdk.ts), both typed on
    `@ai-sdk/provider` `LanguageModelV3`.
  - `ProviderEditor` (list/get/add/update/remove + models.set/update/remove) —
    packages/plugin/src/effect/provider.ts:12-25.
  - `Registration` with `dispose` — packages/plugin/src/effect/registration.ts:3-5.
- `@ai-sdk/provider` dependency of the SDK: `3.0.8` `[VERIFIED-SOURCE]`
  packages/plugin/package.json `"dependencies"`. `LanguageModelV3` is the adaptation surface —
  **not** LanguageModelV2, and not an OpenCode-specific interface. `[VERIFIED-SOURCE]`
  packages/plugin/src/effect/aisdk.ts (`language?: LanguageModelV3`).

---

## 3. Plugin loading (how ours will be loaded)

- Config V2 key is `plugins` (array of package names, `name@version`, local paths, or
  `{ package, options }`). `[DOCUMENTED]` services/site/src/docs/content/build/plugins/index.mdx
  ("Load" section) and `/build/plugins` docs at opencode.ai. User config `~/.config/opencode/opencode.json`
  already uses V2 keys (`plugins`, `permissions`, `providers`) per project context.
- Local directories resolve a `package.json` with `name` + `exports` like a published package;
  without them, conventional root files `server|index.(ts|tsx|js)`, `tui`, `rpc`,
  `gui-experimental.cjs`. `[DOCUMENTED]` plugins/index.mdx; `[VERIFIED-SOURCE]`
  packages/plugin/src/host.ts:33-64 (`Host.resolve`).
- Entry `./server` or `.` is the server part; it is loaded in-process by core
  (`packages/core/src/plugin/module.ts:load`, `loadServer`).
- Local plugin directories are file-watched and hot-reload (`watch`, `changes` PubSub, module.ts:28-50, 124-131).
- Policy: `plugin.use` managed policy can deny loading a target (module.ts:55-58).
  `[VERIFIED-SOURCE]` — our plugin directory must not be caught by a user's policy.
- Options given in config arrive as `ctx.options` (module.ts:159).

---

## 4. The V2 provider registration path (public API)

### 4.1 `ctx.provider.transform` + `editor.add`

`[VERIFIED-SOURCE]` packages/plugin/src/effect/provider.ts:12-33 (ProviderEditor, ProviderDomain);
packages/core/src/provider.ts:395-470 (the registry fold behind it).

- `editor.add({ info: Provider.Info, models: readonly Model.Info[], sourceConnection? })`.
  `info` fields that matter `[VERIFIED-SOURCE]` packages/schema/src/provider.ts:124-136:
  - `id` (branded string, any string is accepted — `Provider.ID` is `Schema.String` + brand),
  - `name`, `activation: "auto" | "enabled" | "disabled"`,
  - `package: string` — the provider package specifier,
  - optional `settings` (e.g. `baseURL`, `apiKey`…; unknown keys pass through as provider options),
    `headers`, `body`, `compatibility`, `canonical`, `integrationID`.
- Adding via `editor.add` stores the record **without** `AISDKNative.rewrite` (rewrite only runs in
  `editor.update` and `editor.models.update`), so a package value of `aisdk:<any-name>` survives
  untouched. `[VERIFIED-SOURCE]` packages/core/src/provider.ts:407-417 (`add` has no rewrite) vs
  418-437 (`update`/`models.update` call `AISDKNative.rewrite`).
- `aisdk:` prefix: `Provider.isAISDK(pkg)` = `pkg.startsWith("aisdk:")`
  `[VERIFIED-SOURCE]` packages/core/src/aisdk-native.ts:7-9. Config-side documentation of the same
  prefix: `services/site/src/docs/content/migrate-v1.mdx:389` (`"package": "aisdk:@ai-sdk/openai-compatible"`).
- After transforms, availability resolution, and model transforms, models become selectable;
  agents reference them as `"model": "<providerID>/<modelID>"`, with optional `"variant"`).
  `[DOCUMENTED]` build/plugins/server.mdx:101-135 ("Sources contribute providers and immutable
  model definitions through `ctx.provider.transform`") and its example with
  `package: "@opencode/ai/providers/openai-compatible"`.
- Model catalog refresh: mutate your data, then `ctx.provider.reload()` — invalidates the active
  model result and replays transforms `[DOCUMENTED]` packages/plugin/src/effect/README.md ("Reloading
  A Domain"), `[VERIFIED-SOURCE]` ProviderDomain.reload (effect/provider.ts:32-33).

### 4.2 Model.Info: variants / reasoning levels

`[VERIFIED-SOURCE]` packages/schema/src/model.ts:

- `Model.Variant = { id: VariantID, settings?, headers?, body? }` (110-114). Variant settings are
  `Model.Settings` minus `cache` (67-70) — i.e. generation keys plus arbitrary provider-option keys.
- Variants are declared per model: `info.variants = [{ id: "high", settings: { effort: "high" } }, …]`
  — exactly what claude-agent does with Claude Code effort levels
  (`provider.ts:175` in claude-agent/provider.ts: `variants: model.efforts.map(...)`).
- Resolution: `variantID` is matched against `model.variants`; `"default"` means no variant; unknown
  variant IDs are an error (`Variant unavailable for <provider>/<model>: <variant>`).
  `[VERIFIED-SOURCE]` packages/core/src/model-resolver.ts:168-190.
- Variant settings merge into model settings and end up in the AI SDK call as
  `providerOptions[optionKey]`, where `optionKey = providerID` for unknown (non-`@ai-sdk/*`)
  packages `[VERIFIED-SOURCE]` packages/core/src/aisdk.ts:329-344 (`providerOptionKey`). The
  claude-agent language model reads its options from
  `options.providerOptions?.[Provider.ID.claudeAgent]` `[VERIFIED-SOURCE]`
  claude-agent/language-model/claude-agent-language-model.ts:49-53.

### 4.3 `ctx.aisdk.hook("sdk" | "language")` — supplying the LanguageModelV3

`[VERIFIED-SOURCE]` packages/core/src/aisdk.ts:288-445 (the AISDK service that runs the hooks) and
packages/plugin/src/effect/aisdk.ts (the typed public surface):

- Hook event `sdk`: `{ model: RuntimeInfo, package: string, options, sdk? }`. `package` here is the
  **stripped** name (`aisdk:` removed). A hook filters by `event.package` (and/or `providerID`
  option) and sets `event.sdk`.
- Hook event `language`: `{ model, sdk, options, language? }` — set `event.language` to your
  `LanguageModelV3` to bypass `sdk.languageModel(modelID)`.
- Core's resolution flow (`AISDK.service.language`, aisdk.ts:378-424):
  1. Requires `Provider.isAISDK(model.package)` — only `aisdk:`-prefixed packages route through the
     AI SDK bridge. Otherwise: `InitError("Unsupported package ...")`.
  2. Builds `options` (name, settings, headers, body, a wrapped `fetch` with timeouts/TLS/middleware).
  3. `runSDK` — plugins' `sdk` hooks run in registration order; last writer of `event.sdk` wins;
     the SDK instance is cached per (provider, canonical, package, settings, headers, body) key.
  4. `runLanguage` — `language` hooks may replace the language model; fallback is
     `sdk.languageModel(modelID)`.
  5. If no hook produced an SDK: `InitError("No AISDK provider plugin returned an SDK")` — i.e. the
     package named in `Provider.Info.package` **never needs to exist on npm** if your plugin's
     `sdk` hook supplies the object. `[VERIFIED-SOURCE]` aisdk.ts:398-403.
- Claude-agent registers its SDK hook scoped `{ providerID: "claude-agent" }` and returns
  `evt.sdk = { languageModel: (modelID) => new ClaudeAgentLanguageModel.Model(...) }`
  `[VERIFIED-SOURCE]` claude-agent/aisdk.ts:15-36.
- There is also `DynamicProviderPlugin` (packages/core/src/plugin/provider/dynamic.ts), registered
  *after* external plugins so that it can load npm SDK packages for providers whose package is
  installed but which have no plugin hook — not needed for us since we supply our own SDK.
  `[VERIFIED-SOURCE]` packages/core/src/plugin/internal.ts:333-334 ("Run the dynamic npm SDK loader
  after ... external plugins register their `sdk` hooks").

### 4.4 Public vs internal — what claude-agent uses that plugins can also use

Everything claude-agent's registration uses is on the public Effect `Context`
(packages/plugin/src/effect/plugin.ts:20-59): `provider`, `aisdk`, `session`, `event`, `storage`,
`integration`, `agent`, `model`, `permission`, `experimental`, …

What is genuinely internal to claude-agent `[VERIFIED-SOURCE]`:

- `Environment.Service` via `Effect.serviceOption(Environment.Service)` to skip hosted/remote runs
  (claude-agent/index.ts:26-28) — a core service, not in the plugin Context. Not needed for us
  (vibe-acp must run in the same conditions claude does; we can gate on config instead).
  `[INTERNAL]`
- `PluginInternal.InternalPlugin` typing — internal plugins receive all core services
  (packages/core/src/plugin/internal.ts:317-319 `Requirements`). Public plugins get only the
  public Context. `[INTERNAL]`
- `ctx.event.subscribe({ types: [...] })` — this one **is** public (`EventDomain`), claude-agent
  subscribes to `session.execution.succeeded|failed|interrupted`, `session.deleted`
  (claude-agent/index.ts:30-47). `[VERIFIED-SOURCE]`
- Internal registration lists (pre/post plugin lists) only matter for ordering; external plugins
  are loaded after internals (`post` list includes the dynamic SDK loader for that reason).
  `[VERIFIED-SOURCE]` internal.ts:229-335.

---

## 5. How claude-agent works internally (the reference behavior)

### 5.1 Architecture in one line

`Provider registry entry (aisdk:@opencode/claude-agent)` → core AISDK service → plugin's `sdk`
hook returns `{ languageModel }` → `ClaudeAgentLanguageModel.Model` implements AI SDK
`LanguageModelV3` → each `doStream()` drives the Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`,
optional dependency, loaded lazily) against a per-session `claude` process.

`[VERIFIED-SOURCE]` claude-agent/index.ts, aisdk.ts, language-model/claude-agent-language-model.ts.

### 5.2 Provider + model registration

- Provider ID: `claude-agent` (`Provider.ID.claudeAgent` static). Package:
  `Provider.aisdk("@opencode/claude-agent")` = `"aisdk:@opencode/claude-agent"`. Activation `auto`.
  `[VERIFIED-SOURCE]` claude-agent/provider.ts:16-17, 60-73; packages/schema/src/provider.ts:31.
- Models come from a **saved catalog** in plugin storage (`ctx.storage`, key `"models"`), built from
  Claude's own model report (`state.probe.models`), persisted so model lists/costs are available at
  startup without running `claude`. Registered through `ctx.provider.transform(editor => editor.add(...))`;
  later refreshes call `ctx.provider.reload()`. `[VERIFIED-SOURCE]` claude-agent/provider.ts:60-120.
- `toModel()` builds `Model.Info` with: `limit.context` from Claude's report (200k default; output 0 =
  unknown), `capabilities { tools: true, input: ["text","image","pdf"], output: ["text"] }`,
  `variants = efforts.map(effort => ({ id: effort, settings: { effort } }))`, `family` for the title
  model, cost from the price-source provider's models, `status: "deprecated"` for hidden IDs.
  `[VERIFIED-SOURCE]` claude-agent/provider.ts:150-178.
- It is "registered before opencode's fallback for unknown providers" (issue #42788)
  `[UPSTREAM-CLAIM]` spec + internal.ts pre-list.

### 5.3 Request kinds (main turn / title / summary / compaction / generate)

- Request kinds exist in the public API: `SessionRequestKind = "primary" | "compaction" | "title" |
  "generate"` `[VERIFIED-SOURCE]` packages/plugin/src/effect/session.ts:69.
- Core sends them to the language model as **request headers** (model-request.ts:323 sets
  `x-opencode-session-id`; `x-opencode-parent-session-id`, `X-Session-Id`, `x-session-affinity`,
  `User-Agent`, `x-opencode-project`, `x-opencode-client` also set there). The claude-agent plugin's
  `model.request` session hook adds `x-opencode-claude-agent-kind: <kind>` and (for primary)
  `x-opencode-claude-agent-fork-source: <fork sessionID>`.
  `[VERIFIED-SOURCE]` claude-agent/session.ts:17-32; language-model/request-kind.ts:3-5;
  packages/core/src/session/model-request.ts:318-330.
- The language model reads `options.headers[RequestKind.HEADER]` etc. and branches:
  - `primary`: session-scoped, Claude transcript persisted, tools + Claude Code prompt.
  - `generate` | `compaction`: "branch" requests — copy the source chat's Claude session
    (`sourceID = session header`) and keep its tools/prompt for prompt-cache reuse; OpenCode supplies
    the task as user input.
  - `title` (and any other): standalone utility — no tools, OpenCode's system prompt replaces
    Claude Code's, throwaway process, transcript deleted after.
  `[VERIFIED-SOURCE]` claude-agent-language-model.ts:43-57, 76-83; spec "Titles, Summaries and Compaction".
- Titles/compaction can be fully intercepted without a custom model at all: public hooks
  `ctx.session.hook("title", cb)` and `hook("compaction", cb)` can set `event.result` /
  `event.result = { summary, ... }` and skip the model request
  `[VERIFIED-SOURCE]` packages/plugin/src/effect/session.ts:53-64 (SessionCompaction.result,
  SessionTitle.result). claude-agent does *not* intercept; it serves them as branches.

### 5.4 Tool bridging (park/resume)

- OpenCode's tools are offered to Claude as **one in-process MCP server** named `opencode`
  (`mcp__opencode__*`), built from the request's `LanguageModelV3FunctionTool[]` definitions, with
  `readOnlyHint: false` so Claude serializes calls, `_meta: { "anthropic/alwaysLoad": true }`.
  `[VERIFIED-SOURCE]` tools/server.ts:11-34; tools/names.ts (name shortening + 64-char limit).
- The park/resume cycle `[VERIFIED-SOURCE]` claude/session.ts:95-140 (readStep) + claude/sessions.ts:
  1. `readStep()` consumes SDK messages; when a reply contains tool_use for offered tools followed by
     `message_stop`, it returns `"tools"` — the AI SDK stream ends with `finishReason: tool-calls`
     (convert-claude-stream.ts:96-105) and **OpenCode's step ends with pending tool calls**.
  2. The PreToolUse SDK hook records Claude's `tool_use_id` (`pending.before`), the MCP
     `tools/call` handler awaits a promise for that ID (`pending.call`) — the call is *parked*.
     `[VERIFIED-SOURCE]` tools/hooks.ts, tools/pending.ts:31-49.
  3. OpenCode executes the tool (its own permission system), saves messages, and the next
     `doStream()` call arrives with the tool results in the prompt.
  4. `ToolResult.collect` maps prompt tool-results back to the parked IDs; if the process is still
     running and waiting, the turn is **continued** by resolving the parked promises
     (a "continuation", not a new Claude turn) — claude/sessions.ts:prepare/turn (lines ~380-450).
     If aborted, the Claude turn is interrupted and the next request starts fresh.
  5. The PostToolUse hook swaps in PDFs/images that MCP results cannot carry
     (`updatedMCPToolOutput`) `[VERIFIED-SOURCE]` tools/hooks.ts:14-20, tools/result.ts:80-110.
- Calls to tools that were not offered are answered by Claude Code itself ("No such tool
  available") and ignored by the plugin `[VERIFIED-SOURCE]` tools/names.ts:17-19 (returns undefined
  for unoffered), spec "Tools".
- Tool list changes require a process restart (`launch` fingerprint = JSON of
  [maxOutputTokens, connection, system, tools]) `[VERIFIED-SOURCE]` claude/sessions.ts:62-64,
  prepare() restart logic ~350-365.

### 5.5 Session synchronization with OpenCode history

- OpenCode's history is the source of truth; Claude's replies are stored in OpenCode's DB like any
  model's `[VERIFIED-SOURCE]` spec "History and Switching Models".
- The plugin keeps, per OpenCode session (and per `CLAUDE_CONFIG_DIR`), a `SessionRecord`:
  `{ claudeSessionID, history: [{ hash, claudeMessageID }...], interrupted? }` in plugin storage.
  `[VERIFIED-SOURCE]` sync/record.ts:7-14.
- `Fingerprint.groups()` hashes each visible message group of the LanguageModelV3 prompt (canonical
  JSON, ignoring reasoning and providerOptions so cross-model history still matches).
  `[VERIFIED-SOURCE]` sync/fingerprint.ts:65-117.
- `SyncDecision.decide()` compares the prompt's groups to the saved checkpoints:
  `fresh` (no match → new Claude session, full history as one user message via
  `ConvertToClaudeMessage.content`), `changed` (prefix diverged → fork Claude session at last safe
  checkpoint), `catch-up`/`continue` (some new groups → send only what Claude missed, wrapped as
  `<conversation-checkpoint>`), plus interrupted-reply handling where Claude's own transcript wins.
  `[VERIFIED-SOURCE]` sync/decide.ts:10-37; claude/sessions.ts prepare() ~370-410; spec "History".
- Native forks (OpenCode edit/undo) map to Claude transcript forks via `io.fork(sessionID, messageID)`
  (claude-folder-worker in a separate thread per config dir) `[VERIFIED-SOURCE]` claude/io.ts:30-64.

### 5.6 Usage accounting

- Claude reports usage repeatedly per response and once per turn. The plugin keeps the **max per
  message ID** and reports `inputTokens.total = last call's input+cacheRead+cacheWrite` (context
  occupancy), output summed over messages, thinking separated; result-message usage is applied only
  when the turn had a single model call. `[VERIFIED-SOURCE]` language-model/usage.ts:20-58;
  spec "Errors and Usage".
- Rate-limit info is forwarded as providerMetadata `{ [providerID]: { rateLimit } }`
  `[VERIFIED-SOURCE]` convert-claude-stream.ts:20-24, 129-137.

### 5.7 Compaction

- Claude Code auto-compaction is disabled (`DISABLE_AUTO_COMPACT=1`); OpenCode's compaction runs.
  Compaction/title requests are "branch" calls on a throwaway copy of the chat with the chat's tools
  and prompt (prompt-cache reuse). `[VERIFIED-SOURCE]` claude/query-options.ts:9-33 (ISOLATION_ENV),
  language-model lines 55-57, spec "Titles, Summaries and Compaction".
- Provider compaction policy can also be declared: `Provider.Settings.compaction:
  { type: "summary" } | { type: "native" }` `[VERIFIED-SOURCE]` packages/schema/src/provider.ts:36-42.

### 5.8 Cancellation / abort

- `doStream` wires `options.abortSignal` (plus an internal controller) into the run; stream
  `cancel()` aborts. In the session layer, an interrupt calls `session.interrupt()` on the Claude
  SDK, drains, clears parked tool calls (resolving them with "Cancelled by user."),
  `[VERIFIED-SOURCE]` claude-agent-language-model.ts:60-107; claude/sessions.ts interrupt() 71-79;
  tools/pending.ts clear() 60-72; claude/session.ts interrupt/shutdown 80-101.
- After interruption the Claude session keeps its partial reply; the sync layer marks
  `interrupted: true` so later requests don't resend what Claude already wrote
  `[VERIFIED-SOURCE]` claude/sessions.ts saveRecord ~340-355, decide.ts:26-31.

### 5.9 Process lifecycle

- One long-running `claude` process per OpenCode session (SDK limit: one process per conversation),
  stopped after 5 minutes idle (`IDLE_MS`), resumed next message from the saved Claude session;
  10s handover on plugin scope close. Process restarts when system prompt/tools/connection/max-output
  change (`launch` fingerprint). `[VERIFIED-SOURCE]` claude/sessions.ts:57-58, armIdle ~103-110,
  launch/prepare; spec "Processes".

---

## 6. What our vibe-acp plugin cannot copy 1:1

| claude-agent mechanism | Availability to a third-party plugin |
| --- | --- |
| `ctx.provider.transform` / `editor.add` / `reload` | Public, both APIs `[VERIFIED-SOURCE]` |
| `ctx.aisdk.hook("sdk"/"language", { providerID })` returning `LanguageModelV3` | Public `[VERIFIED-SOURCE]` |
| `ctx.session.hook("model.request"/"context"/"retry", { providerID })` | Public; that's how kind/session headers and providerOptions are injected `[VERIFIED-SOURCE]` claude-agent/session.ts |
| `ctx.event.subscribe` for session lifecycle | Public `[VERIFIED-SOURCE]` packages/plugin/src/effect/plugin.ts:36 |
| `ctx.storage` for catalog + sync records | Public (StorageDomain) `[VERIFIED-SOURCE]` |
| `ctx.integration.transform` + connection status (`needs_auth`) | Public IntegrationDomain `[VERIFIED-SOURCE]` integration.ts (claude-agent) + effect/integration.ts |
| `Environment.Service` remote-skip | Internal core service `[INTERNAL]` — not available; gate by config if needed |
| Registry ordering vs unknown-provider fallback (`pre` list) | Internal; external plugins load after internals `[VERIFIED-SOURCE]` internal.ts |
| `http.request`/`http.response` hooks never firing for claude-agent | Documented limitation of that provider only (the SDK makes the HTTP calls); irrelevant for us if vibe-acp speaks its own protocol `[DOCUMENTED]` spec "Limitations" |

The claude-agent **module layout itself** (provider registration / aisdk bridge / language model /
tool server+pending / sync fingerprint+decide / usage) is entirely re-implementable on the public
API — its imports of internal things are limited to core services (Environment, its own
ClaudeSessions registry living on core services) and are not needed for an ACP runtime of our own.

---

## 7. Upstream issues / PRs

- **#65867** (OPEN, area/providers, version/v2): "[FEATURE]: Mistral ACP integration" — user asking
  for OpenCode access to the Mistral Vibe (vibe CLI/ACP) allowance after the key change. Exactly our
  use case; no maintainer implementation yet. `[UPSTREAM-CLAIM]`
- **#66354** (OPEN, area/ide-acp, version/v2): "[FEATURE]: ACP client mode — drive external ACP
  agents from OpenCode". Re-file of #28991/#51646. Notes `@agentclientprotocol/codex-acp`,
  `@agentclientprotocol/claude-agent-acp`, `agy acp` as the ACP adapter ecosystem and proposes a
  configured agent type `acp`. No such feature exists in core v2.4.2 (no ACP client code in
  packages/core) `[VERIFIED-SOURCE]` grep of `.upstream/opencode/packages/core/src` — so ACP client
  support must come from a plugin, as we plan.
- Related found via search: #54536 (closed) — "Add Kiro provider to V2 (bundled opencode-kiro
  plugin)": third-party V2 plugin registering a provider whose AI SDK provider talks ACP to
  `kiro-cli`; published as `opencode-kiro` 0.5.2 (MIT). Strongest existence proof for our approach.
  #61248 (open) — plugin `context` hook edits don't reach claude-agent (a known gap in the
  instructions plumbing, worth reading if we mimic the instructions hook). #66729 (open) —
  claude-agent tool description 2048-char cut. Older provider-plugin PRs: #20221/#20254
  ("persist plugin providers after instance dispose"), #20777/#20776 — historical V1-era issues,
  likely stale relative to v2.4.2. `[UPSTREAM-CLAIM]`

---

## 8. Correct npm SDK dependency for our plugin

- `"@opencode/plugin": "2.4.2"` (exact pin to the OpenCode release we target; `latest` currently
  equals 2.4.2). `[VERIFIED-SOURCE]` npm registry + packages/plugin/package.json.
- Transitive needs we import ourselves: `@ai-sdk/provider@3.0.8` (LanguageModelV3 types) and, if we
  use the Effect flavor, `effect` (SDK dependency, version from opencode's catalog; for the Promise
  flavor `effect` is only needed for `Types.DeepMutable` typings — the Promise flavor avoids the
  Effect runtime entirely). `[VERIFIED-SOURCE]` packages/plugin/package.json dependencies.
- The installed `~/.config/opencode` `package.json`'s `@opencode-ai/plugin@1.15.13` is the stale V1
  SDK and is **not** what V2 plugins use. `[VERIFIED-SOURCE]` migrate-v1.mdx + package name diff.
  `[NEEDS-RUNTIME-CHECK]` whether the installed v2.4.2 binary resolves `@opencode/plugin` from the
  config dir's node_modules or bundles its own copy (see bundled builtins in
  packages/core/src/provider.ts:~120-186 — native provider packages are bundled; plugin SDK is
  imported from the plugin's own dependencies).

---

## 9. Minimal code sketch for our plugin (based on verified interfaces only)

Promise flavor (matches `@opencode/plugin` main export; no Effect runtime needed):

```ts
// package.json: { "name": "opencode-vibe", "exports": { ".": "./dist/index.js" },
//                 "dependencies": { "@opencode/plugin": "2.4.2", "@ai-sdk/provider": "3.0.8" } }
import { Model, Plugin, Provider } from "@opencode/plugin"

const PROVIDER_ID = "vibe"                     // any string; becomes "<provider>/<model>" IDs
const PACKAGE = "aisdk:@opencode/vibe"         // any name; never resolved from npm (we supply the SDK)

export default Plugin.define({
  id: "opencode-vibe",
  async setup(ctx) {
    // 1. Register the provider + models (appear in model selection; agents can pin them).
    const providerID = Provider.ID.make(PROVIDER_ID)
    const model = {
      ...Model.Info.default(providerID, Model.ID.make("vibe-model")),
      name: "Mistral Vibe",
      capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
      limit: { context: 256_000, output: 0 },            // output 0 = unknown, OpenCode picks a fallback
      variants: [
        { id: Model.VariantID.make("high"), settings: { effort: "high" } },
        { id: Model.VariantID.make("low"), settings: { effort: "low" } },
      ],                                                  // variant settings land in providerOptions.vibe
    }
    await ctx.provider.transform((editor) => {
      editor.add({
        info: {
          ...Provider.Info.empty(providerID),
          name: "Mistral Vibe",
          activation: "enabled",                  // or "auto"
          package: PACKAGE,                       // MUST be "aisdk:..." to route through the AI SDK bridge
          settings: { /* baseURL etc. */ },
        },
        models: [model],
      })
    })

    // 2. Supply the actual model implementation. Without this: "No AISDK provider plugin
    //    returned an SDK" at first request.
    await ctx.aisdk.hook("sdk", async (event) => {
      if (event.package !== PACKAGE.slice("aisdk:".length)) return   // event.package is stripped
      event.sdk = { languageModel: (modelID: string) => new VibeLanguageModel(modelID, event.options) }
    }, { providerID: PROVIDER_ID })

    // 3. Optional: session hooks scoped to our provider (mirroring claude-agent/session.ts)
    await ctx.session.hook("model.request", async (event) => {
      event.headers["x-opencode-vibe-kind"] = event.kind           // "primary"|"compaction"|"title"|"generate"
      event.headers["x-opencode-session-id"]                       // already set by core
    }, { providerID: PROVIDER_ID })
  },
})
```

```ts
// VibeLanguageModel: mirror of claude-agent-language-model.ts
import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3StreamResult } from "@ai-sdk/provider"

export class VibeLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3"
  readonly provider = "vibe"
  readonly supportedUrls = {}
  constructor(readonly modelId: string, readonly options: Record<string, any>) {}

  async doGenerate(): Promise<never> { throw new Error("streaming only") }

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    const abort = new AbortController()
    const signal = options.abortSignal ? AbortSignal.any([abort.signal, options.abortSignal]) : abort.signal
    const tools = (options.tools ?? []).filter((t) => t.type === "function")
    const kind = options.headers?.["x-opencode-vibe-kind"]          // request kind from our hook
    const settings = options.providerOptions?.["vibe"] ?? {}       // variant settings + our hook options
    // Spawn/connect vibe-acp (ACP over stdio), convert options.prompt -> ACP session/prompt,
    // stream ACP session/update -> LanguageModelV3StreamPart[] ("text-delta", "reasoning-delta",
    // "tool-call" with ToolNames-style prefixing, "finish" with usage), end the OpenCode step at a
    // tool boundary (finishReason { unified: "tool-calls" }) and answer parked tool calls from the
    // next doStream()'s prompt tool-results (claude-agent's park/resume pattern).
    const stream = new ReadableStream({ /* ... */ })
    return { stream }
  }
}
```

Effect flavor is identical in shape (`Plugin.define({ id, effect: Effect.fn(function* (ctx) { ... }) })`
with `yield* ctx.provider.transform(...)`, `yield* ctx.aisdk.hook(...)`, default export from
`@opencode/plugin/effect`); claude-agent shows the pattern
(claude-agent/index.ts:20-63).

Key runtime invariants to honor `[VERIFIED-SOURCE]` unless noted:

- `doStream` must emit `stream-start` first and a `finish` part; OpenCode's AI SDK bridge maps
  `finish.usage` into OpenCode's token accounting (aisdk.ts usage() ~940-960) and the step model
  ends the turn on `finish` (or tool-calls).
- Tool calls: emit `{ type: "tool-call", toolCallId, toolName, input: JSON.stringify(input) }` for
  offered tools only; OpenCode executes and re-enters `doStream` with tool results in
  `options.prompt` (role `"tool"` messages, `output: { type: "text" | "json" | "content" }`).
- `providerMetadata` keys must be plain strings; rate limits/plan info ride on
  `finish.providerMetadata[providerID]`.
- AbortSignal must actually stop the underlying ACP work; OpenCode cancels via stream cancel +
  abortSignal `[VERIFIED-SOURCE]` aisdk.ts streamLanguage() (onError maps to LLMEvent errors).

---

## 10. Open items / needs-runtime-check

1. Whether the installed v2.4.2 binary hot-loads a local plugin directory under `~/.config/opencode`
   without a restart, and whether `activation: "enabled"` + `ctx.model.list()` show the models in
   the TUI picker (`[NEEDS-RUNTIME-CHECK]` — everything above is source-verified on v2.4.2).
2. Exact `effect` version to pair with `@opencode/plugin` 2.4.2 if using the Effect flavor
   (`bun.lock` catalog in the upstream repo has it; the published package's peer/deps say
   `"effect": "catalog:"`, so check the installed `node_modules/effect` version at runtime).
3. Whether `plugins` entries support `{ package, options }` with arbitrary JSON options reaching
   `ctx.options` on local paths (docs say yes for packages; local dirs follow the same path in
   module.ts) `[DOCUMENTED]`.
4. The `x-opencode-claude-agent-kind` header names are claude-agent's private convention; core only
   guarantees `x-opencode-session-id` (and friends) plus `event.kind` on the `model.request` hook.
   Our plugin defines its own header names — nothing in core needs to know them.
   `[VERIFIED-SOURCE]` model-request.ts:323 + claude-agent/session.ts.
