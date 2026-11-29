<!-- Draft. Not published. Owner approval required before filing.
Target: anomalyco/opencode. Prepared 2026-11-29 against v2.4.2 (commit fc31a48531, tag v2.4.2). -->

# Provider interface cannot report context occupancy separately from cumulative token consumption

### Component

Provider interface (AI SDK bridge), session usage, automatic compaction

### Summary

OpenCode reads two unrelated numbers from one `tokens` object on one assistant message:

- the context meter sums it — `input + output + reasoning + cache.read + cache.write`
  (`packages/tui/src/util/session.ts:46-60`, `packages/client/src/solid/usage.ts:8-21`,
  "Every client shows context usage from this step", so the TUI and the desktop app agree);
- automatic compaction measures the same object against the model window
  (`packages/core/src/session/compaction.ts:1178-1202`, `:315`);
- session totals add the same object up (`packages/core/src/session/usage.ts:11-20,43-64`).

A provider whose **one host turn performs many internal inference requests** therefore has to choose. Its turn's
consumption is not its context, and the interface has no second field.

OpenCode's own Claude Agent provider resolves this by reporting the final API call's input and summing only the output,
with the reason stated in the code (`packages/core/src/plugin/provider/claude-agent/language-model/usage.ts:44-55`):

```
// Context occupancy is the last API call's input, not the sum of repeated contexts.
const inputTotal = lastCall ? lastCall.input + lastCall.read + lastCall.write : undefined
```

An internal field for the other half already exists and is unused by anything downstream:

```
// packages/ai/src/schema/events.ts:64-73
/** Effective input size of the final message iteration, when reported; not billed totals. */
contextTokens: Schema.optional(Schema.Number),
```

It is populated only by the native protocol mappers (`packages/ai/src/protocols/anthropic-messages.ts:1115`,
`packages/ai/src/protocols/google-interactions.ts:443`, merged at `packages/ai/src/loop.ts:101`). The AI SDK path maps
six fields and no more (`packages/core/src/aisdk.ts:879-893`), so an AI SDK provider cannot set it, and no session,
meter or compaction code reads it.

### Reproduction steps

Deterministic, no model needed:

1. Register a provider whose one stream ends with
   `usage = { inputTokens: { total: 157736, noCache: 157736 }, outputTokens: { total: 50177 } }` and, in the same
   message, several earlier step usages summing to `cache.read 9316736` (any ACP client agent does this: one host turn,
   many internal requests).
2. Point a 1,000,000-token model at it and run one turn.
3. Observe `session_message.data.tokens` for the assistant message:
   `{"input":157736,"output":50177,"reasoning":0,"cache":{"read":9316736,"write":0}}` — one message for the whole turn.
4. The meter reads `157736 + 50177 + 9316736 = 9,514,249` against a 1,000,000 window: **100% — 9.5M of 1.0M**, and
   automatic compaction fires at the 850,000 ceiling (`RESERVE_SHARE = 0.15`) on a conversation whose real prompt was
   under 200k.

The same arithmetic runs in `estimatePrompt`, so the wrong number also drives background summaries and shrinks a
conversation that did not overflow.

### Expected behavior

1. A provider can report the final request's prompt size separately from the turn's accumulated consumption.
2. `contextUsage` and `estimatePrompt` prefer that value when present, and keep using the token sum otherwise.
3. Session totals keep accumulating consumption from the same tokens, unchanged.

### Proposal

Map a provider-supplied occupancy into the existing `Usage.contextTokens`, carry it to `SessionMessageAssistant`, and
read it in `contextUsage`/`estimatePrompt` when present:

- `packages/core/src/aisdk.ts:879-893` — accept it (a `providerMetadata` key or a new provider field) and pass it through;
- `packages/ai/src/schema/events.ts:64-73` — it already exists;
- `packages/tui/src/util/session.ts:46-60` and `packages/core/src/session/compaction.ts:1178-1202` — use it when set.

Until then every SDK-hosted agent must choose between a wrong context meter and under-reported input/cache totals, and
OpenCode's own provider chooses the former by dropping the accumulated input.
