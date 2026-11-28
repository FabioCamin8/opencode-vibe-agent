# K — OpenCode `claude-agent` provider bridge (v2.4.2)

How OpenCode's built-in `claude-agent` provider bridges an external agent runtime (the local
`claude` binary) into OpenCode's AI-SDK pipeline — the pattern `vibe-agent` must reuse, with
attribution (MIT), not a re-invention.

- Source: OpenCode v2.4.2 checkout (`fc31a485 release: v2.4.2`) at `.upstream/opencode/`.
- Paths are relative to that checkout root unless prefixed. `claude-agent/*` =
  `packages/core/src/plugin/provider/claude-agent/`.
- `@ai-sdk/provider` is `3.0.8` (LanguageModelV3) and `@opencode/plugin` is `2.4.2`
  ([packages/plugin/package.json](../../.upstream/opencode/packages/plugin/package.json)), matching
  the target versions for `vibe-agent`.
- Everything is VERIFIED-SOURCE (read in this checkout) unless marked INFERRED.

## Q1 — Plugin registration and external loading

### What claude-agent registers (all public `Context` API)

The plugin is one `define({ id, effect })` ([index.ts:16-62](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/index.ts)). Registration calls, in order:

| Call | Where | What |
|---|---|---|
| `ctx.provider.transform(editor => editor.add({ info, models }))`, later `ctx.provider.reload()` | [provider.ts:53-77](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/provider.ts), reload at 151 | Adds the provider: `info: { id, name: "Claude Agent", activation: "auto", package: Provider.aisdk(PACKAGE) }` and `models` mapped through `toModel` with `variants: model.efforts.map(effort => ({ id: Model.VariantID.make(effort), settings: { effort } }))` (provider.ts:176). The model list is cached in `ctx.storage` under `"models"` and refreshed from `ClaudeStatus` state changes (provider.ts:50-119). |
| `ctx.aisdk.hook("sdk", cb, { providerID })` | [aisdk.ts:15-35](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/aisdk.ts) | Supplies the LanguageModelV3 factory: `evt.sdk = { languageModel: (modelID) => new ClaudeAgentLanguageModel.Model(modelID, dependencies, connection) }`, only for `evt.package === ClaudeProvider.PACKAGE` ("@opencode/claude-agent"). `evt.options` already carries the model's settings spread in next to configured `headers`/`body`. |
| `ctx.session.hook("model.request" / "context" / "retry", cb, { providerID })` | [session.ts:23-65](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/session.ts) | Sets the request-kind headers (`model.request`), edits prompt messages before they are built (`context`: drops `maxTokens`, flags tool error/aborted status), disables OpenCode-side retries (`retry`). |
| `ctx.event.subscribe({ types: [...] })` | [index.ts:35-47](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/index.ts) | Execution lifecycle events: `session.execution.succeeded/failed/interrupted`, `session.deleted` → `sessions.idle`/`remove`. Public: `SessionEvent.Definitions` are in the manifest's foundation inventory ([event-manifest.ts:34-38, 66-84](../../.upstream/opencode/packages/schema/src/event-manifest.ts)), so `PluginHost.make`'s `event.subscribe` filter passes them ([plugin/host.ts:53, 273-283](../../.upstream/opencode/packages/core/src/plugin/host.ts)). |
| `ctx.integration.transform` + `connection.active/status` | [integration.ts:19-49](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/integration.ts) | The login method (`claude-login`, external type) + needs-auth status. |
| `ctx.storage.get/set/remove` | [provider.ts:50, 74, 88](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/provider.ts) | Model catalog persistence. `PluginHost.storage` namespaces keys per plugin ID ([plugin/host.ts:681-695](../../.upstream/opencode/packages/core/src/plugin/host.ts)). |

All are on the public `Context` ([packages/plugin/src/promise/plugin.ts](../../.upstream/opencode/packages/plugin/src/promise/plugin.ts), effect variant [effect/plugin.ts](../../.upstream/opencode/packages/plugin/src/effect/plugin.ts)); hooks scope to one provider via `ModelHooks`' `{ providerID?: string }` ([packages/plugin/src/promise/registration.ts:5-19](../../.upstream/opencode/packages/plugin/src/promise/registration.ts)).

### Internal-only (not reachable through `@opencode/plugin`)

- `PluginInternal.InternalPlugin = Plugin<Requirements | Scope.Scope>` ([internal.ts:265](../../.upstream/opencode/packages/core/src/plugin/internal.ts)): internal plugins' `effect` receives the **core service context** — `PluginInternal.list()` captures it and `Effect.provide(context)` supplies it (internal.ts:334-347). claude-agent uses exactly one core service: `Environment.Service` to skip starting `claude` on remote environments ([index.ts:25-31](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/index.ts)). The public `Context` never exposes core services.
- Everything else claude-agent does goes through the public domains above; `ClaudeIO`/`ClaudeSessions` are its own module-internal services, not host API.

### Minimal external-plugin skeleton (public API only)

Config: `"plugins": ["@acme/vibe-agent"]` ([schema/config/plugin.ts:11-14](../../.upstream/opencode/packages/schema/src/config/plugin.ts); legacy `"plugin"` accepted, [normalize.ts:203-208](../../.upstream/opencode/packages/core/src/config/normalize.ts)); local absolute path also works. The server entrypoint (default export) registers a provider whose `package` is `"aisdk:<its-own-package>"` and supplies the LanguageModelV3 factory through the same `sdk` hook claude-agent uses:

```ts
// src/index.ts — server entrypoint (default export)
import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { VibeAgentLanguageModel } from "./language-model.js"

export const ID = "acme.vibe-agent"

export default define({
  id: ID,
  effect: Effect.fn(function* (ctx) {
    yield* ctx.provider.transform((editor) => {
      editor.add({
        info: {
          id: ID, // Provider.ID.make(...) form
          name: "Vibe Agent",
          activation: "auto",
          package: "aisdk:@acme/vibe-agent-sdk",
        },
        models: [
          {
            ...Model.Info.empty(ID, Model.ID.make("vibe-1")),
            name: "Vibe Agent 1",
            capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"] },
            variants: { max: { settings: { effort: "max" } } }, // -> options.effort
          },
        ],
      })
    })
    yield* ctx.aisdk.hook(
      "sdk",
      (evt) =>
        Effect.sync(() => {
          if (evt.package !== "@acme/vibe-agent-sdk") return
          evt.sdk = {
            languageModel: (modelID: string) =>
              new VibeAgentLanguageModel(modelID, evt.options), // reads options.effort / options.*
          }
        }),
      { providerID: ID },
    )
  }),
})
```

(Effect-variant `define<R = Scope.Scope>` at [packages/plugin/src/effect/plugin.ts:69](../../.upstream/opencode/packages/plugin/src/effect/plugin.ts); the promise variant takes `(context) => Promise<Cleanup|void>` ([promise/plugin.ts:66-73](../../.upstream/opencode/packages/plugin/src/promise/plugin.ts)).) The plugin package: `@opencode/plugin` 2.4.2 exports `.` → `./src/promise/index.ts`, `./effect`, `./host` ([packages/plugin/package.json](../../.upstream/opencode/packages/plugin/package.json)), with `@ai-sdk/provider` `3.0.8` as a dependency.

Loading of an external plugin: [module.ts:101-160](../../.upstream/opencode/packages/core/src/plugin/module.ts) — `local = path.isAbsolute(operation.target)`; absolute = a local file, or a directory whose `package.json` maps `exports` like a published package ([packages/plugin/src/host.ts:26-46](../../.upstream/opencode/packages/plugin/src/host.ts)); otherwise installed through `Npm` (module.ts:107-113). Entrypoint load: `loadServer` (module.ts:168-185).

## Q2 — doStream contract

`ClaudeAgentLanguageModel.Model` implements `LanguageModelV3` (`specificationVersion = "v3"`) and throws on `doGenerate` — streaming only ([claude-agent-language-model.ts:26-28](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/language-model/claude-agent-language-model.ts)).

### What OpenCode passes in (doStream's `options`, [claude-agent-language-model.ts:41-63](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/language-model/claude-agent-language-model.ts))

- `prompt: LanguageModelV3Prompt` — the full conversation every step: `system`/`user`/`assistant`/`tool` messages. `tool-result` parts carry `output: LanguageModelV3ToolResultOutput` (`text | error-text | json | error-json | execution-denied | content`) plus `providerOptions[providerID]` flags (`toolError`, `toolAborted`) set by the `context` hook ([session.ts:38-50](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/session.ts)).
- `tools: LanguageModelV3FunctionTool[]` — dropped entirely when `toolChoice.type === "none"`, otherwise filtered to `type === "function"` (lines 42-46).
- `headers` — request-kind headers set by the `model.request` hook ([request-kind.ts:3-5](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/language-model/request-kind.ts)):
  - `x-opencode-claude-agent-kind`: `"primary" | "generate" | "compaction"` (the session request kind, session.ts:32-33).
  - `x-opencode-session-id`: the sessionID for primary calls.
  - `x-opencode-claude-agent-fork-source`: the fork lineage's session for branches.
- `providerOptions[Provider.ID.claudeAgent]` — `effort` (`low|medium|high|xhigh|max`, parsed at lines 91-110), `claudeCodeAgent` (agent role) and `claudeCodeInstructions` (instructions hook output) ([system-prompt.ts:6-8](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/language-model/system-prompt.ts)).
- `maxOutputTokens`, `abortSignal` (bridged with an internal controller via `AbortSignal.any`, lines 41-44).

### What OpenCode expects out ([claude-agent-language-model.ts:68-106](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/language-model/claude-agent-language-model.ts))

A `ReadableStream` of `LanguageModelV3StreamPart`, converted from SDK messages by `ConvertClaudeStream.make(tools)` ([convert-claude-stream.ts:25-139](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/language-model/convert-claude-stream.ts)):

1. `{ type: "stream-start", warnings: [] }` first (claude-agent-language-model.ts:68).
2. `{ type: "response-metadata", id, modelId }` per API message (convert-claude-stream.ts:47-49).
3. `{ type: "text-start" | "text-delta" | "text-end", id, delta?, providerMetadata? }` for text blocks (lines 53-60, 71-86); `reasoning-start/-delta/-end` for thinking blocks (lines 61-69). Complete assistant messages repeat streamed content — only replay them when nothing was streamed (lines 111-133).
4. `{ type: "tool-call", toolCallId, toolName, input: string /* JSON */, providerMetadata }` per `tool_use` block (lines 99-108) — **the exact tool name OpenCode passed in `options.tools`**, restored from the `mcp__opencode__` prefix + short name via `ToolNames.original(name, tools)` ([names.ts:15-22](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/tools/names.ts)).
5. `{ type: "finish", finishReason: { unified, raw }, usage, providerMetadata? }` — terminal, exactly once per doStream. Two forms: `{ unified: "tool-calls", raw: "tool_use" }` at the Claude reply's `message_stop` when an offered tool was called (convert-claude-stream.ts:91-104), else `max_tokens → "length"` / `stop` at the SDK `result` message (lines 126-138). `providerMetadata` may carry `{ rateLimit }` for plan status (lines 17-22, 30-31).
6. `{ type: "error", error }` parts on failure (line 31 via `ClaudeAgentError.make`, [claude-agent-error.ts](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/language-model/claude-agent-error.ts)).

### Unknown tools

- `ToolNames.original(name, tools)` is `undefined` for a tool OpenCode did not offer (names.ts:18-19). The bridge drops those `tool_use` blocks entirely — no tool-call part, and the step boundary ignores them ([session.ts:124](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/claude/session.ts), verify at [convert.test.ts:29-33](../../.upstream/opencode/packages/core/test/plugin/provider/claude-agent/language-model/convert.test.ts)) — Claude Code answers those calls itself, without OpenCode's hooks or server.
- A tool removed after the process started is still on its tool server; the turn answers it locally and goes on ([sessions.ts:277-287](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/claude/sessions.ts)) — "A tool removed after this process started is still on its tool server; answer here so the turn goes on" (sessions.ts:277-281). A tool-result for such a call is still matched by `toolCallId` on the next doStream (collect matches by `toolCallId` regardless of the tool set, result.ts:82-110).
- A stray `tool-call` for a name never offered (`PREFIX`-shaped but unknown): the emit handler parks it (`pending.expect`) and answers it locally with `"This tool is no longer available."` so the turn goes on ([sessions.ts:280-287](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/claude/sessions.ts)).

### Tool results arriving in the prompt

`tool-result` parts reach the model as `<tool-result>` text tags wrapping JSON `{id, name, output}` — with earlier turns' roles as text tags, since Claude can't be given roles ([convert-to-claude-message.ts:12-17](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/language-model/convert-to-claude-message.ts)). Attachments stay real content blocks; PDF/images map to `document`/`image` blocks (lines 48-60).

## Q3 — Park/resume in claude-agent

The mechanism is `PendingTools` (the park) + `ClaudeSession.readStep` (the boundary) + the sessions registry (the resume).

### Park ([pending.ts](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/tools/pending.ts))

- `PendingTools.make()` returns `Map<id, { name, result: PromiseWithResolvers<ToolResult.Result> }>` (lines 8-20).
- `expect(id, name)` registers/validates the parked call: "Mismatched Claude tool call ${id}" on a name collision (lines 23-28).
- `before(id, name)` records the call as `next` so the MCP `tools/call` handler knows which parked call the PreToolUse hook belongs to (lines 30-34); `call(name)` consumes `next`, awaits the promise, applies the PostToolUse replacement, deletes the entry, and returns the MCP `CallToolResult` to Claude (lines 42-51).
- Resolution is exactly once: `resolve` for an unknown id throws `No waiting Claude tool call ${id}` (line 51).
- `after(id)` pops the PostToolUse replacement (lines 52-57); `clear()` resolves every parked handler with `{ isError: true, content: [{ type: "text", text: "Cancelled by user." }] }` — "Call only after interrupt-and-drain; resolving these handlers earlier can start another model call" (lines 56-70).

### The step boundary ([claude/session.ts:108-145](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/claude/session.ts))

`readStep(emit, tools)` walks the SDK message queue (the only reader, including during cancel) and returns:

- `"tools"` — the step boundary — when `calledTools && replyEnded` (session.ts:124-129): the top-level assistant reply carried a call to a tool OpenCode offered, and the reply ended. This is the "the agent is waiting only on parked calls" signal: the Claude turn does **not** end; it waits for the tool_result messages OpenCode will send as its next user input.
- the SDK `result` message otherwise — the turn completed without OpenCode tools (line 130).

### OpenCode-side park ([sessions.ts:297-321](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/claude/sessions.ts))

`parked = outcome === "tools"` → `live.waiting = parked ? waiting : undefined` (line 310). The turn's finalizer skips the interrupt when parked (`interruptUnlessParked`, lines 314-321), so the Claude turn stays parked while OpenCode runs its tools. `interrupt()` = `session.interrupt()` + `pending.clear()` + `waiting = undefined` (lines 76-82).

### Resume on the next doStream ([sessions.ts:377-447](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/claude/sessions.ts))

- `prepare()` detects a parked turn (`live.waiting && live.session.running`, line 424-425) → `ToolResult.collect(request.prompt, start)` matches `tool-result` parts by `toolCallId` into `continuation.results`, ordered by `live.waiting` (lines 440-449).
- `turn()` re-enters `readStep` on the same Claude turn with a continuation: resolve each parked promise with its result (`pending.resolve(item.id, item.result)`, line 303) **before** any new user input (`addUser` only when the prompt added one, lines 296-306); no new process. The awaiting `tools/call` handlers settle, Claude's turn continues, and the transcript UUIDs come back through `emit`'s tool_result tracking (sessions.ts:290-295).
- A branch's continuation comes from its snapshot's `sourceID` (sessions.ts:63-64); the fork lineage itself rides the `x-opencode-claude-agent-fork-source` header.

### Late, duplicate, unknown results

- **Missing result** (a parked call OpenCode never resolved — denied, interrupted, or a launch change): `stop(entry)` + record cleared → fresh Claude turn (sessions.ts:443-449).
- **Aborted tool** (`toolAborted` flag, from an OpenCode turn the user stopped): a fresh Claude turn too — `addUser` would only steer the old one (sessions.ts:447-451).
- **Unknown result** (a `tool-result` for a call OpenCode never parked): `collect` only keys `live.waiting` ids, so a stray result is ignored (result.ts:82-110); `pending.resolve` throws `No waiting Claude tool call ${id}` (pending.ts:51).
- **Duplicate results**: `results.set(tool.toolCallId, ...)` — a repeated toolCallId's last value wins (result.ts:107); the parked promise itself resolves once (`calls.delete(id)`, pending.ts:46).

### Process restart ([sessions.ts:402-407](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/claude/sessions.ts))

`needsRestart = entry.process.session.ended || (entry.process.launch !== launch(request) && !parked)` (line 407): a parked turn keeps its process across a settings change; anything else restarts, and `stop()` makes Claude Code record the waiting calls as refused by the user (sessions.ts:402-404 comment). A parked turn that outlives a settings change also keeps its tool server offering ([sessions.ts:277-281](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/claude/sessions.ts)).

### Cancellation ([sessions.ts:76-90](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/claude/sessions.ts))

`interrupt()` = `session.interrupt()` + `pending.clear()` + `waiting = undefined`, uninterruptible (lines 76-82). `clear()` resolves parked handlers with `{ isError: true, content: [{ type: "text", text: "Cancelled by user." }] }` — "Call only after interrupt-and-drain; resolving these handlers earlier can start another model call" (pending.ts:56-70). `stop()` closes the process and is what a process restart's `needsRestart` path waits for (sessions.ts:85-90).

## Q4 — Permission and execution ownership

OpenCode owns the whole path: the provider only sees tool-call parts, and later tool-result parts.

1. **Tool-call parts are events, not executions.** The runner's stream consumer forks an execution per non-provider-executed call — `if (event.type !== "tool-call" || event.providerExecuted) return` ([step.ts:145-146](../../.upstream/opencode/packages/core/src/session/runner/step.ts)) — and publishes the outcome as a tool result (`publisher.toolExecution`, step.ts:151-157); OpenCode's history owns it.
2. **Permission + execution happen inside OpenCode**, in each tool's execute: `permission.assert` before the effect ([mcp.ts:63-70](../../.upstream/opencode/packages/core/src/tool/mcp.ts); [shell.ts:355-357](../../.upstream/opencode/packages/core/src/tool/plugin/shell.ts)). Asks (`Permission.Ask`) surface through the permission service; declines settle as declined errors so tools cannot catch a "no" (model-request.ts:439-460 catches them as defects).
3. **Denial result text** the model sees next turn: in the claude-agent bridge, `{ type: "error", value: { type: "aborted", ... } }` renders as `Tool execution was denied by the user.` (result.ts:26-28, `execution-denied` at result.ts:34) — or, for a call that never ran, `{ type: "aborted", message: "The user declined this tool call" }` (step.ts:263-269). `flagToolError` preserves the error/aborted status the AI-SDK bridge would otherwise flatten to plain text ([claude-agent/session.ts:11-20](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/session.ts)).
4. **A user rejection of a parked call** = a `tool-result` with error output `{ type: "aborted" }` next turn → fresh Claude turn (see Q3 late results). VERIFIED-SOURCE for the recording side (`isAborted`/`flagToolError`); the exact permission-ask surface (asks, denial shapes) is documented in the permission service, not re-derived here.
5. **Session abort during a parked ask or a running tool**: the step's `stopTools` asks each tool awaiting `cancel` to stop and interrupts the rest (step.ts:97-108); OpenCode settles the calls `{ type: "aborted" }` (`TOOLS_INTERRUPTED`, step.ts:66) and publishes `session.execution.interrupted` (SessionEvent, [session-event.ts:252-259](../../.upstream/opencode/packages/schema/src/session-event.ts)). The claude-agent provider learns of it on the next doStream via the `toolAborted` flag → fresh turn. VERIFIED-SOURCE for the recording side; the exact interrupt→doStream abort wiring (whether OpenCode also aborts the LLM stream's own signal, or only interrupts after the step's stream ends) is INFERRED from step.ts's `stopTools` + `Effect.uninterruptibleMask` teardown (step.ts:203-206).
6. **Retries**: the `retry` hook answers `{ retry: false }` for claude-agent (session.ts:53-65) — "Claude Code already retries API failures. Replaying the whole turn here also retries permanent billing errors" (session.ts:58-59). For other providers a retry re-runs the step with the same prepared request — the AI SDK re-sends the same prompt including tool results ([model-request.ts:439-460](../../.upstream/opencode/packages/core/src/session/model-request.ts) is where the same `executeTool` binding is rebuilt per attempt). No path re-delivers identical tool results twice to the provider outside a retry the hooks declined; the runner's `SessionRunnerRetry.isRetryable` gates the proposal ([retry.ts](../../.upstream/opencode/packages/core/src/session/runner/retry.ts)).

## Q5 — Shell tool background mode

[packages/core/src/tool/plugin/shell.ts](../../.upstream/opencode/packages/core/src/tool/plugin/shell.ts):

- Input: `{ command, workdir?, timeout?, background? }` (shell.ts:60-77). `background` is an optional boolean: "Run the command in the background and return immediately (useful for dev servers and long-running builds). You do not need to use '&'… You will be notified when it completes. DO NOT poll for completion." (shell.ts:65-69).
- Default foreground timeout: `DEFAULT_TIMEOUT_MS = 2 * 60 * 1_000` (shell.ts:30) — 120 s, then the call self-backgrounds. Code Mode calls get `CODE_MODE_TIMEOUT_MS = 10 * 60 * 1_000` and **no `background` parameter** (shell.ts:23, 68-77).
- Foreground timeout expiry self-backgrounds: the command keeps running, the call returns `backgroundResult(info, now, timeout)` (shell.ts:136-150) — `{ output: "Command moved to the background (shell ID: …)… The command did not finish within its timeout of N seconds…", shellID, outputPath, pid?, wallTimeSeconds, truncated: false, status: "running" }` (shell.ts:145-150, 473-495). `timeoutBackgrounds` is false under `context.automation` — there the timeout stops the command and fails the call instead, since nobody hears the notice (shell.ts:414-421, 451-458).
- Immediate background result (`background: true`, shell.ts:441-444): `jobs.background(job.id)` + `notifyWhenDone(...)` → `backgroundResult(info, now)` without the timeout note (shell.ts:136-150). `metadata` carries `{ shellID, status: "running", truncated: false, pid? }` (shell.ts:152-159).
- Completion notification wakes the session: `notify()` → `jobs.wait({ id })` → `sessions.synthetic({ sessionID, description: command, ...ShellResult.notification({ jobID, shellID, command, state, text, output }) })` (shell.ts:104-133) — a synthetic message with the command's output, admitted into the same execution. `session.execution`-level background shell notices are also listed for the idle hook (`SessionIdle.background` kind "shell", [plugin/session.ts:155-166](../../.upstream/opencode/packages/plugin/src/promise/session.ts)).
- BACKGROUND_INSTRUCTION (shell.ts:35-36) tells the model: "You will be notified automatically when the command finishes… DO NOT poll for completion… end your response; you will be resumed automatically when the command finishes."

## Q6 — Usage and finish

- Usage ([usage.ts](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/language-model/usage.ts)): tracked per API message id with `Math.max` per component (update, lines 14-27); the SDK `result`'s turn-total usage only applies when there was a single model call (lines 24-26). `snapshot()` → `LanguageModelV3Usage`: output summed across messages, input = the **last** API call's `input + cacheRead + cacheWrite` — "Context occupancy is the last API call's input, not the sum of repeated contexts" (lines 39-56).
- Finish reasons: `{ unified: "tool-calls", raw: "tool_use" }` at the reply's `message_stop` when an offered tool was called (convert-claude-stream.ts:91-104); `max_tokens → "length"` / `stop` at the SDK `result` (lines 125-138), each with `raw` passthrough.
- OpenCode consumes usage at the finish part → `SessionUsage.record(record.finish.usage, model.cost)` and publishes `SessionEvent.Step.Ended` with it (step.ts:308-325).
- OpenCode's own retry policy is overridden by the `retry` hook — `{ retry: false }` — "Claude Code already retries API failures. Replaying the whole turn here also retries permanent billing errors" ([claude-agent/session.ts:53-65](../../.upstream/opencode/packages/core/src/plugin/provider/claude-agent/session.ts)).

## Q7 — Test harness

Under [packages/core/test/plugin/provider/claude-agent/](../../.upstream/opencode/packages/core/test/plugin/provider/claude-agent/):

- **Fake `claude` binary**: [lib/fake-claude.ts](../../.upstream/opencode/packages/core/test/plugin/provider/claude-agent/lib/fake-claude.ts) — implements `spawnClaudeCodeProcess` (lines 222-247): a `FakeProcess` (PassThrough stdin/stdout) speaking the SDK's stdin/stdout JSON protocol, driven by scripts of steps — `expectStartup` / `expectTurn` / `expectInterrupt` / exchange steps with `hold`/`beforeResult` gates — or recordings replayed via `replay(recording)` (lines 45-74). Tracks `runs` (args/env/received), `transcripts`, `forks`, `removed`; `check()` fails on unexpected messages or unfinished steps (lines 278-288).
- **Recorded fixtures**: [lib/recorder.ts](../../.upstream/opencode/packages/core/test/plugin/provider/claude-agent/lib/recorder.ts) (`Recorder.load`, `startupReply`) over `packages/core/test/plugin/provider/claude-agent/recordings/`.
- **Driving doStream without a real model**: [lib/sessions.ts:44-56](../../.upstream/opencode/packages/core/test/plugin/provider/claude-agent/lib/sessions.ts) builds `ClaudeAgentLanguageModel.Model` against `ClaudeSessions.Interface.run` (or `ClaudeAccounts` rotation) with a fake; `start(claude)` attaches a full sessions registry with the fake ([sessions.ts:58-90](../../.upstream/opencode/packages/core/test/plugin/provider/claude-agent/lib/sessions.ts)).
- **FakeIO**: [lib/fake-io.ts](../../.upstream/opencode/packages/core/test/plugin/provider/claude-agent/lib/fake-io.ts) stubs `ClaudeIO` (process spawning, forks, removals).
- **Reusable utilities outside the provider**: `packages/core/test/lib/effect.ts` (`testEffect`), `packages/core/test/plugin/fixture.ts` (`PluginTestLayer`), `packages/core/test/lib/eventually.ts`. For an external-plugin test, mirror plugin.test.ts's `addPlugin` — `PluginHost.make(Plugin.Service, ID)` + `make(io, registry).effect(host)` (plugin.test.ts:40-45) — with `PluginInternal.list()`'s resolve path for built-ins.
- Suite layout: [claude/](../../.upstream/opencode/packages/core/test/plugin/provider/claude-agent/) — plugin.test.ts, claude/{accounts,probe,session,sessions,status}.test.ts, claude/{branches,sync}.test.ts, claude/tools.test.ts, sync/sync.test.ts, tools/tools.test.ts, language-model/{convert,error}.test.ts, websearch.test.ts. `bun test packages/core/test/plugin/provider/claude-agent` runs them.
