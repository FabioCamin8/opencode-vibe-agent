# opencode-vibe-agent

An OpenCode V2 provider plugin that registers the provider **`vibe-agent`**. Each of its models is the official Mistral
Vibe runtime (`vibe-acp`) driven over ACP on stdio, authenticated by the official Vibe login.

Vibe keeps its own agent loop and its native capabilities: shell, file operations, search, `AGENTS.md` and project
context, skills, MCP servers, sessions, compaction and caching. The plugin does only the integration OpenCode cannot do
itself: it starts one `vibe-acp` child per OpenCode session, keeps one persistent Vibe session inside it, relays each
approval request to OpenCode, and reports usage. It writes no Vibe configuration, generates no Vibe home and has no
tool policy of its own.

Contract: [`docs/SPEC.md`](docs/SPEC.md) (v0.5, revision 1; §9 is binding). Status and every open item:
[`docs/STATUS.md`](docs/STATUS.md). Tests: `test/` — a scripted fake Vibe over a real contained child, no model calls.

## Requirements

- OpenCode V2 (built against `@opencode/plugin` 2.4.2 and the AI SDK `LanguageModelV3` interface).
- The official `vibe-acp` runtime 3.1.4 or compatible, installed. The plugin never downloads it.
- A Vibe subscription account, signed in through Vibe's own flow (below).
- Bun on the host that runs OpenCode: the Windows containment path uses `bun:ffi`, and it fails closed when the
  runtime cannot provide it.

## Install

The plugin is loaded from an **absolute path**; it is not published to a registry.

```json
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-mistral-vibe",
      "options": {
        "binary": "/absolute/path/to/vibe-acp"
      }
    }
  ]
}
```

On Windows use forward slashes or escaped backslashes, and point `binary` at `...\vibe-acp.exe`.

| Option | Type | Meaning |
| --- | --- | --- |
| `binary` | absolute path | The `vibe-acp` executable. A relative path is refused. |
| `args` | string array | Extra arguments for `vibe-acp`. |

When `binary` is unset the plugin looks, in order, at `VIBE_ACP_PATH`, the absolute entries of `PATH`,
`~/.t3/tools/mistral-vibe/<version>/<platform>/`, and the `uv` tool directory. A candidate is accepted only when it is
an absolute path to an existing file and `realpath` resolves it to one (`src/runtime/locate.ts:34-45`); a relative
`PATH` entry is skipped, so nothing resolves against this process's working directory. That is the whole check: the
executable is followed to its target and no ownership, mode or provenance test is made, and a `PATH` entry is trusted
the way any CLI trusts it. When nothing is found the provider stays registered with no models.

## Sign in (once)

1. Install the official runtime so `vibe-acp` exists, for example under `~/.t3/tools/mistral-vibe/`.
2. Sign in with Vibe's own setup flow, on the account that holds the Vibe subscription:

   ```sh
   vibe --setup
   ```

   The browser sign-in stores the Vibe key in the OS keyring (service `ai.mistral.vibe`) and deletes any plaintext copy
   from that run's home `.env`. The plugin reads nothing, stores nothing and copies nothing.
3. Add the plugin entry above and restart OpenCode. The provider appears as `vibe-agent`.

The child inherits your environment with exactly one name removed: `MISTRAL_API_KEY`. Vibe then selects the credential
itself, as it does for a plain `vibe` run — from the OS keyring, or from its own home `.env` if you keep one there. The
plugin does not care which; it checks what Vibe selected, below.

### What the credential gate verifies

Before the first prompt of each Vibe session, and again after any effective model change, the plugin calls Vibe's two ACP
extensions — `_identity/read` and `_account/read`; the leading `_` is ACP's extension prefix, which the router strips
before Vibe matches `identity/read` and `account/read` — and requires all of:

- **not the Team plan** — this provider serves local, non-managed deployments only (every account reports its own
  personal workspace and organisation; those are fine);
- **status `ready`** — Vibe answers this only when the selected model runs on its own inference backend;
- **plan kind `chat`** — every Vibe subscription tier, the free tier included. Plan kind `api` and `mistral_code` are
  other product lines on other allowances;
- **the credential is Vibe's** — either an `apiKey` view whose scope is `vibe` (what the official sign-in stores) or no
  `apiKey` at all, which is Vibe's own user token;
- **`budget.paygEnabled === false`**, literally. A budget view that is absent or malformed is not evidence that
  pay-as-you-go is off, so the request is refused before any prompt rather than risk billing past the allowance.

Anything missing or malformed fails closed. What the gate does **not** verify is the remaining allowance: Vibe enforces
that itself and a quota error surfaces as Vibe reports it.

## Models and thinking levels

Model ids and thinking levels are discovered from the installed runtime, never hardcoded: one throwaway `vibe-acp`
child in an empty directory, no prompt, cached in plugin storage and refreshed in the background after six hours. A
model advertises exactly the thinking levels Vibe reports for it, as OpenCode variants:

```json
{ "model": "vibe-agent/<model-id>", "variant": "<level>" }
```

On the pinned runtime the two ids this project uses are `deepseek-v4-1-flash-1017` (`off`, `low`, `high`, `max`) and
`zai-glm-5-3-flash` (`low`, `high`, `max`). **Take the exact ids and levels from discovery** — those are what one pinned
Vibe build advertised on 2026-11-28, not a contract. OpenCode rejects a variant a model does not have, so never invent a
level.

Each model's **context window** comes from Vibe's own catalogue, because ACP publishes none (see SPEC §3.7). Discovery
reads `<vibe home>/model_catalog_cache.json` — the file the runtime fetches for itself — and maps each model's
`max_context_length` onto OpenCode's `limit.context`. An exact id wins; a unique alias is accepted; an id claimed by
several entries with different windows is treated as unknown. Nothing is inferred: a missing, unreadable or malformed
catalogue, or a model it does not list, leaves OpenCode's own default (200 000) in place. Output stays at OpenCode's
default 32 000, because Vibe publishes no output cap and a zero would read as "no output at all". Discovery caches the
result with `CATALOG_VERSION = 2`; a cache written by an older build is discarded rather than served without limits.

Choosing `Default` in the variant menu means **no variant**, so the model runs with Vibe's own `thinking` setting; every
other menu entry is an explicit level.

### Where each number comes from

Every value below is read from the installed runtime, never hardcoded. Two sources, and neither is ACP:

- **Context window** — `~/.vibe/model_catalog_cache.json`, `<cache-key>.payload.models[].max_context_length`. This is the
  catalogue Vibe fetches for itself; the plugin only reads it (`src/model/limits.ts`). Independently corroborated in
  `~/.vibe/logs/session/unified/.session-index.json` (`completion_catalogue`, `context_window`).
- **Output limit** — **this number is OpenCode metadata, not a Vibe limit, and no officially verified Vibe output limit
  exists.** Vibe publishes no output cap: the catalogue's model entries carry `id`, `aliases`, `max_context_length`,
  `parameters.reasoning` and `parameters.auto_compact_threshold` and no output field at all, and no ACP message reports
  one either. 32 000 is OpenCode's own default, carried so the field is not a zero that would read as "no output at
  all". Do not treat it as a Vibe capability, and do not size requests to it.
- **Token usage** — two ACP sources that mean the same thing: `PromptResponse.usage` (`inputTokens`, `outputTokens`,
  `totalTokens`, and `cachedReadTokens`, omitted when zero) and the `_meta` of each `usage_update` (`promptTokens`,
  `completionTokens`, `cachedTokens`, ...). Both are cumulative for the Vibe session, and both agree at the end of a
  turn — the recorded frames of one turn end at `inputTokens 172295 / outputTokens 300 / cachedReadTokens 107136` on
  one side and `promptTokens 172295 / completionTokens 300 / cachedTokens 107136` on the other. A cache read is part of
  the input (Vibe's own counts put cached and cache-written tokens inside the input, and its usage model refuses
  `cached > input`), so this provider reports `total` = the whole prompt, `cacheRead` = the cached part and `noCache` =
  the rest. OpenCode stores the uncached part as `tokens.input`, which is why a live row can read
  `input 69 519 / cache.read 499 712`: those are two halves of one 569 231-token prompt, not a counter above its total.
- **Context occupancy** — OpenCode's context meter, and its automatic compaction, read one assistant message's token
  sum. A Vibe turn makes many internal model calls, so reporting the turn's cumulative prompt there showed a whole
  turn's consumption as one context (`Context: 100% — 9.5M of 1.0M`). This provider therefore reports the final call's
  prompt and cache read, as OpenCode's own Claude Agent provider does, and keeps the turn's accumulated output. The
  final call is taken from the two `usage_update` snapshots that bracket it, and only when they reproduce
  `usage_update.used` — Vibe's own measurement of its newest call, which its code says the cumulative counters cannot
  stand in for. When that check fails, or a counter reset, the prompt stays unknown rather than being guessed.
  Accumulated input and cache consumption cannot travel beside occupancy through OpenCode's provider interface, which
  offers one `tokens` object for both; the input side therefore describes the last call, and the meter's sum still
  includes the turn's output. Upstream: [opencode#67166](https://github.com/anomalyco/opencode/issues/67166).

The values one pinned runtime reported on 2026-11-29 (`GET /api/model`, provider `vibe-agent`):

| Model | Context | Output (metadata) | Advertised levels (ascending) | Default resolves to |
| --- | --- | --- | --- | --- |
| `mistral-large-4-0` | 1 048 576 | 32 000 | `low`, `medium`, `high` | `high` |
| `mistral-medium-latest` | 262 144 | 32 000 | `off`, `high` | `high` |
| `zai-glm-5-3` | 1 048 576 | 32 000 | `low`, `high`, `max` | `max` |
| `zai-glm-5-3-flash` | 1 048 576 | 32 000 | `low`, `high`, `max` | `max` |
| `deepseek-v4-1-flash-1017` | 1 048 576 | 32 000 | `off`, `low`, `high`, `max` | `max` |

The `Output (metadata)` column is OpenCode's default 32 000 in every row; it is not a verified Vibe limit (see above).

**The default is the strongest advertised level, not the weakest.** `Default` in OpenCode's variant menu resolves to no
variant at all, so the model's own `settings` run; discovery publishes `settings.thinking` as the last level Vibe
advertises, which is Vibe's ascending order (`strongest()` in `src/catalog.ts`, covered by "Default resolves to the
strongest level the model advertises" in `test/plugin.test.ts`). A model that advertises no levels gets no default
rather than an invented one.

### Assigning Vibe models to OMO Slim agents

Oh My OpenCode Slim reads per-preset agent overrides from `~/.config/opencode/oh-my-opencode-slim.json` under
`presets.<preset>.agents.<agent>` — the canonical form; the inline `presets.<preset>.<agent>` form is accepted too. Each
agent takes `model`, `variant`, `prompt`, `permission`, `temperature`, `color`, `options` and `inheritModelFrom`
(`.upstream/oh-my-opencode-slim/src/config/schema.ts`, `normalizePreset` in `presets.ts`). The roles are `orchestrator`,
`explorer`, `oracle`, `designer`, `fixer`, `observer`, plus `council` and `councillor`
(`src/agents/role-definitions.ts`, `src/config/agent-roles.ts`).

**Keep the orchestrator on the host provider it already uses and put Vibe on the worker roles.** The orchestrator's job
is to call host tools — `task`, `read`, `grep`, `edit`, the skills and MCP servers OpenCode provides — and this adapter
exposes none of them to Vibe: Vibe runs its own tool loop, with its own tools, skills and MCP servers. An orchestrator on
`vibe-agent` would therefore drive nothing in OpenCode. The workers are where Vibe fits: they receive a task as text and
act inside the workspace.

That is a statement about OMO Slim's *orchestrator role*, not a restriction on the provider. A Vibe model works as an
ordinary **primary** model: pick it for a normal session and it answers directly with its own tools (`bash`, `read_file`,
`write_file`, `edit`, `skill`, `todo`, `run_typescript` and the connectors and MCP servers from its own config). Two
settings must point at a non-Vibe model before that is pleasant — `agents.title.model` and `agents.compaction.model`,
because title generation and compaction run on OpenCode's own agent with OpenCode tools (see `docs/SPEC.md` §6). Full
OMO Slim orchestration from a Vibe *orchestrator* — `task`-style delegation to OpenCode subagents — is not implemented;
see `docs/STATUS.md` for the finding and the deferred design.

```json
{
  "presets": {
    "vibe": {
      "extends": "claude-openai-mistral",
      "agents": {
        "explorer": { "model": "vibe-agent/zai-glm-5-3-flash", "variant": "low" },
        "oracle": { "model": "vibe-agent/deepseek-v4-1-flash-1017", "variant": "high" },
        "designer": { "model": "vibe-agent/deepseek-v4-1-flash-1017", "variant": "high" },
        "fixer": { "model": "vibe-agent/deepseek-v4-1-flash-1017", "variant": "max" },
        "observer": { "model": "vibe-agent/zai-glm-5-3-flash", "variant": "low" }
      }
    }
  }
}
```

`extends` inherits the rest — including the orchestrator's model — from the preset you already use; name your own preset
there. Replace both ids and every `variant` with what your discovery returned. Keep such a preset non-default: switching
back to your own preset is the rollback path.

**Title and compaction must run on a non-Vibe model, and neither setting is `small_model`.** Vibe keeps its own title
and compaction, and this provider serves only primary requests, so OpenCode has to be told explicitly:

```json
{
  "agents": {
    "title": { "model": "anthropic/claude-haiku-4-5" },
    "compaction": { "model": "anthropic/claude-haiku-4-5" }
  }
}
```

Those are the keys: a model selection is `"<provider>/<model>"` or `{ "providerID", "model", "variant" }`
(`packages/schema/src/config/model.ts:16-20`), and both agents take one (`packages/schema/src/config/agent.ts:12`). The
legacy `small_model` is migrated to the `title` agent only (`packages/core/src/config/normalize.ts:137-146`), so it
never moves compaction; a compaction summary is written by the `compaction` agent's model, falling back to the session's
own model when that agent has none (`packages/core/src/session/compaction.ts:283-292`). Any provider works — point both
at a model you already run. A `title`, `compaction` or `generate` request that still reaches this provider fails with an
error naming `agents.title.model` or `agents.compaction.model`; nothing is sent to Vibe.

## Approval modes

`mode` is a per-model option with four values, default **`ask`**:

| `mode` | What Vibe may do without asking OpenCode |
| --- | --- |
| `ask` (default) | nothing is auto-approved, so every operation Vibe considers an effect asks. It is not a guarantee that OpenCode sees everything: operations Vibe never asks about still bypass it (see [what OpenCode does and does not decide](#what-opencode-does-and-does-not-decide)) |
| `accept-edits` | edits inside the working directory |
| `smart-approve` | whatever a Vibe utility model decides to allow |
| `auto-approve` | everything |

Set it per model or per agent through OpenCode model options, which reach the provider as
`{"vibe-agent": {"mode": "accept-edits"}}`; an OMO agent's `options` field passes through the same way. It is applied
per session while the session is idle, so it does not leak to your Vibe CLI.

`smart-approve`'s utility model is Vibe's own; it may run on another provider and credential route, outside the gate
above. `auto-approve` moves every decision into Vibe — OpenCode sees nothing at all.

## What OpenCode does and does not decide

Every `session/request_permission` Vibe sends is correlated with its tool call and relayed to OpenCode's own permission
assertion, with the effective OpenCode agent and session, mapped to OpenCode's native actions:

| Vibe tool | OpenCode action |
| --- | --- |
| `write_file`, `edit` | `edit` |
| `bash`, `git_bash`, `powershell`, `process.start` | `shell` |
| `read_file` | `read` |
| `grep` | `grep` |
| `web_fetch` | `webfetch` |
| `web_search` | `websearch` |
| an `outside_directory` scope | `external_directory`, asserted first |
| anything else | `vibe`, with the tool name as the resource |

The resources are the invocation values from the call — the path, command, URL or query — relative to the session
directory where they are inside it. A known action whose resource is missing is refused, never downgraded. OpenCode
answers allow, deny or its own interactive prompt; a denial is returned to Vibe as the reject option and a plain
rejection cancels the step. The plugin never answers a session or permanent grant and never saves an approval.

An aborted turn clears its request from OpenCode's pending list and emits no `permission.replied` event for it. The
request lives in the host's own registry and `permission.replied` is the host's own event, so a provider cannot emit
it: the pending list is the authoritative record of what still waits, and a late reply to a cleared request grants
nothing (`docs/gates/STEP0.md`, criterion 8).

**OpenCode decides** whole-action rules and those resources. It does **not** reproduce its own native tool checks for
Vibe (shell command parsing, path extraction, web redirect checks), and it never sees an operation Vibe performs
without asking. That includes, at minimum:

- reads and search inside the working directory, and anything the user's Vibe skills, `AGENTS.md`, hooks or MCP servers
  allow;
- shell commands on Vibe's shell allowlist — even in `ask` mode;
- `todo`, process output/list/stop and Vibe's scratchpad reads;
- everything the selected mode auto-approves (see above).

This is the trade for keeping Vibe's native loop. It is stated here because it is the one thing this provider does
differently from an OpenCode-native agent, and no rule of yours can widen or narrow it beyond what Vibe asks about.

## Roles

Vibe-backed agents are coding and research agents. **There are no enforced read-only Vibe roles** (OWNER DECISION D4,
2026-11-29).

A research role may use Vibe in `ask` mode with OpenCode `edit` and `shell` deny rules. That refuses the edits and
commands Vibe asks about, but it is **not enforced read-only** — a Vibe operation that asks nothing never reaches
OpenCode at all. Label such an agent "not enforced read-only" in your own preset, or keep strictly read-only work on a
non-Vibe agent.

## Optional Vibe settings worth knowing

These live in your own Vibe configuration and are yours to change; the plugin never writes or overwrites them. They
reduce the number of operations that bypass OpenCode:

- **Read asks.** In `~/.vibe/config.toml`, `[tools.read_file]` with `permission = "ask"` makes reads ask, so they reach
  OpenCode's rules. Expect more prompts. The setting is Vibe's per-tool `permission`, one of `always`, `never`, `ask`
  (`vibe/core/tools/models.py:14-17`), read when the tool's config is resolved (`vibe/core/tools/manager.py:434-456`);
  `read_file` is the tool name Vibe announces (`vibe/core/config/_setting_keys.py:78`).
- **Shell allowlist.** `[tools.bash] allowlist = [...]` names the commands Vibe runs without asking
  (`vibe/core/tools/builtins/bash.py:962-964`). It governs Vibe's `bash` tool only: the other shell entry points,
  `git_bash` and `powershell`, read their own `[tools.git_bash]` and `[tools.powershell]` settings, and a command run
  through one of them never consults this list. Emptying it makes every `bash` command ask — in a mode that asks at
  all, since `auto-approve` moves every decision into Vibe and `smart-approve` may approve a command on its own — but
  an empty list is not stable: Vibe's own migration adds `find` back whenever the key exists without it
  (`vibe/core/config/_migration.py:176-193`), and a one-shot migration re-adds the default read-only commands after an
  upgrade (`_migration.py:22-24,196-211`). Re-check after an upgrade instead of assuming the list stayed empty.

Neither setting is enforced by this plugin, and neither is required for it to work.

## Skills and MCP

Configure both with Vibe's own mechanisms, in your own Vibe home — nothing is bridged, imported or synced:

- skills in `~/.vibe/skills/` (or per-project); Vibe discovers them itself;
- MCP servers in `~/.vibe/config.toml`; Vibe launches them natively.

Whatever you configure applies to every Vibe-backed OpenCode agent. This provider exposes no client filesystem,
terminal or MCP capability to Vibe, so Vibe's own tools and servers are the only ones it has.

**Skills can be advertised twice, and loaded twice.** OpenCode appends its `<available_skills>` catalogue (every skill
whose description it lists, 200+ on a machine with the usual collections) to the system prompt, and this adapter forwards
that prompt verbatim; Vibe in turn advertises the skills it discovers for itself. Neither side is wrong, but a model that
sees both can load a skill the host already described and pay its full content on top. The forwarded catalogue is
also what Vibe's slash-command preprocessing acts on, so a prompt that mentions a skill name can be executed as a
command rather than read; upstream: [mistral-vibe#1703](https://github.com/mistralai/mistral-vibe/issues/1703).
Vibe's search order is
`skill_paths` → project `.vibe/skills` → project `.agents/skills` → `~/.vibe/skills` → `~/.agents/skills` (user global,
Agent Skills standard). **Point `skill_paths` at the store you already have rather than copying files into a second
one** — reusing a directory is not duplication, and nothing then needs syncing:

```toml
# ~/.vibe/config.toml — reuse OpenCode's store; no copies, no sync
skill_paths = ["<absolute path to .config/opencode/skills>"]
```

The loads themselves come from what the agent is *told* to do. If a forwarded prompt or plugin says "load a skill when
there is even a 1% chance one applies" — the `superpowers` plugin's bootstrap does exactly that — a cheap model will
pull in plausible-sounding entries that have nothing to do with the task (`rust-skills` on a JavaScript edit, observed).
The per-role lever belongs to OMO Slim, not to Vibe: in `oh-my-opencode-slim.json`, `skills_add` is the curated list for
a role and `skills_include_local: true` merges *every* local skill into that role's catalogue, so set it to `false` on
roles you route to Vibe. OMO Slim reads that file when its plugin loads, so a restart is required before the narrower
catalogue is observable; `/api/location/reload` does not re-run the plugin's config hook.

The same double-plumbing applies to MCP servers: one declared in `~/.vibe/config.toml` runs natively inside Vibe even
when OpenCode already runs its own copy of that server for the same session. Hindsight is the current example on this
machine — Vibe spawns it from its own config with `HINDSIGHT_MCP_HARNESS=vibe`, while OpenCode's Hindsight plugin
injects a synthetic instruction telling the model to call it. Both reach the same per-repository bank.

## Limitations

- **Host MCP tools are capped at 60 s (B1).** Vibe 3.1.4 caps every tool call provided by an ACP *client* at 60 s —
  the program budget wins over any configured tool timeout. This design never exposes OpenCode tools to Vibe, so the cap
  does not apply here; it applies to MCP servers added by the *host*. Servers you configure in Vibe's own
  `config.toml` run natively inside Vibe and are not affected. Upstream: [mistral-vibe#1692](https://github.com/mistralai/mistral-vibe/issues/1692).
- **Approval feedback is grouped by session.** No OpenCode tool-call id reaches a provider, so OpenCode's UI attributes
  a relayed approval to the session, not to a specific message.
- **Vibe writes to its own home.** Applying `model` and `thinking` persists them as your Vibe CLI defaults, and Vibe
  writes migration notes, session logs and caches there. Starting an adapter session can change what `vibe` runs by
  default; `mode` is per session and does not leak. Each session writes its own model and level on its first turn even
  when they already match, because Vibe otherwise inherits them from that shared file; the first write keeps parallel
  workers on their own settings, and it is also what changes your defaults. Upstream: [mistral-vibe#1704](https://github.com/mistralai/mistral-vibe/issues/1704).
- **A reload no longer strands a session, and a request of unknown outcome is never replayed.** The plugin records a
  request as in flight before the prompt leaves, then replaces that record with the delivered counts as soon as Vibe's
  own first notification arrives — Vibe journals a prompt and echoes it as `user_message_chunk` before it runs anything
  — so a host that dies mid-turn leaves a row that already says what was delivered. Only acceptance is recorded, never
  dispatch: a request the runtime rejects before dispatch is taken back, so the next turn sends that message again
  instead of skipping it. Every error a turn can raise once it is running stays uncertain and keeps the marker. A row that still carries only the in-flight marker is reopened with `session/load` and settled on
  evidence: the replay must end with exactly the message that marker describes *and* hold one user message more than
  the marker started from, which is what tells a repeated "Continue" apart from the request that never arrived. When it
  does not prove that, a compacted or trimmed replay cannot show the message never arrived, so the session keeps its
  refusal and nothing is sent — and a recovery that cannot be recorded refuses the request rather than run on a count
  that was never stored. A turn still fails *before* it sends anything when the in-flight record itself cannot be
  written.
- **History lineage restarts the Vibe session.** If an OpenCode request no longer extends the user messages already
  delivered (you edited or reverted a message, switched provider, restored a fork), the plugin starts a new Vibe
  session seeded with the rendered OpenCode history and streams a short visible notice. That first request is not
  cache-warm. There is no other recovery.
- **On Windows a model may pass Git Bash paths to file tools.** Vibe's shell there is Git Bash, and a model sometimes
  writes `/c/Users/...` into `write_file` or `edit`. Vibe resolves that outside the workspace and asks for an
  outside-directory scope, which reaches OpenCode as `external_directory` on `C:/c/Users/...`. Deny it: approving would
  write under `C:\c\...`. In the live run the model then fell back to the shell, which OpenCode's `shell` rules govern.
- **A cancelled or failed turn reports the counters it saw.** Whatever Vibe counted before the turn ended travels with
  its finish, so a cancel no longer loses the tokens it spent; a counter Vibe never reported stays absent rather than
  becoming zero. The next turn's delta starts from those counters either way.
- **`opencode run` can stall after an interrupted turn** (OpenCode 2.4.2 CLI, observed live): the client posts nothing
  and waits. The same follow-up through the TUI or the server API proceeds and `session/load`s the session normally.
- **A host plugin reload ends running Vibe turns.** OpenCode reloads every plugin when a watched plugin directory or
  skills directory changes, for example while another local plugin is being rebuilt. The reload disposes this plugin's
  children; the next turn respawns and `session/load`s. OpenCode also keeps the language model it built before the
  reload, so each activation routes its cached models by a per-request generation header and they keep working instead
  of failing with "the plugin is shutting down"; a request that arrives while no generation is registered is refused
  with a message saying nothing was sent. `OPENCODE_DISABLE_FILEWATCHER=1` on the OpenCode process avoids the reload
  entirely, at the cost of hot reload. Underlying host behaviour: [opencode#67116](https://github.com/anomalyco/opencode/issues/67116).
- **A forced cancel restarts the child.** On cancel the plugin sends `session/cancel` and waits a bounded time. If the
  prompt does not settle, or the child's tree holds anything besides `vibe-acp`, the tree is terminated; the next turn
  joins that retirement, respawns and `session/load`s the session. A cancel during setup — before the prompt is sent —
  retires the child the same way, so the session's queue cannot wait on a handshake. A cancelled turn's external effects
  and cache state are not guaranteed, and a prompt with an unknown outcome is never resubmitted (the host retry veto is
  kept).
- **A crashed child is retired, not inherited.** If `vibe-acp` exits on its own mid-turn, the plugin terminates what is
  left in its containment — descendants included — and the turn fails; it is not retried. The next turn respawns and
  `session/load`s.
- **Title, compaction and generate need a non-Vibe model** (see above).
- **Local, non-managed deployments only.** The organisation-managed Team plan is refused.
- **The context window is read from Vibe's catalogue, not from ACP.** ACP publishes none, and the size Vibe sends with
  its usage updates is its compaction budget, not the model window. `limit.context` therefore comes from
  `model_catalog_cache.json`, and a model missing from that file keeps OpenCode's 200 000 default. Per-turn usage is a
  delta from the session baseline, tolerant of absent counters and resets.
- **Two compactions exist, and this provider only supplies one of them.** Vibe compacts its own session, always on,
  when the context reaches the model's threshold: `[[models]] auto_compact_threshold = <tokens>` in
  `~/.vibe/config.toml` sets it (default `min(256000, window - 60000)`, and a value outside the model's own range is
  refused — `vibe/completion_profile/bounds.py:20-72`, `auto_compact_threshold` in the session configuration is described
  as "compaction is always on"). OpenCode's own automatic compaction is separate: it fires when the last measured prompt
  plus an estimate of what came after reaches `window - buffer`, where `buffer` is `compaction.buffer` — a share such as
  `"20%"` or a token count, default the larger of 15% of the window and 16k — at the **top level** of `opencode.json`
  (`packages/schema/src/config/compaction.ts`, `packages/core/src/session/compaction.ts:96-105,466-474,1209-1220`). The
  earlier project override here used `session.compaction.buffer`, which is not a key of that schema, and a 64-token
  threshold was never comparable with a 1M-token window: that is why it did not fire, not a defect in this provider.
  Two consequences follow. Our usage mapping is what feeds the trigger — the measured size is
  `input + cache.read + cache.write + output + reasoning`, so the uncached/cached split has to be right, and it is. And
  the compaction request itself is a `compaction` request: it runs on `agents.compaction.model`, and this provider
  refuses title and compaction requests, so **keep that agent on a non-Vibe model**. If it points at a Vibe model, the
  host reports a refused compaction instead of a summary.
- **An unknown context window disables OpenCode's automatic compaction.** `calculateCeiling` returns `+Infinity` when no
  window is known (`compaction.ts:1209-1216`), so a model missing from Vibe's catalogue falls back to OpenCode's
  200 000 default and still compacts; a genuinely unknown window would only ever be limited by a provider rejection.
- **Compacting OpenCode's history restarts the Vibe session.** The summary the host keeps as history no longer extends
  the user messages already delivered, so the next request starts a new Vibe session seeded with the visible history and
  streams the short notice. Vibe's own context, and its own compaction, do not carry across that boundary.
- **A cancelled turn finishes as `error`, not as an interrupted turn.** The turn is torn down correctly — the session
  stays usable, the next prompt answers, and the child returns to the baseline process count — but the assistant message
  carries `finish: "error"` and the running tool `status: "error"`, so a client cannot tell a cancel from a failure.

### Diagnostics

Set `VIBE_AGENT_DEBUG=1` in the OpenCode process environment to print one line per lifecycle event to stderr
(`child.started`, `session.created|loaded|reused`, `permission.answered`, `turn.fenced`, `session.retired`, ...). The
lines carry session ids, tool names, outcomes and reasons, never prompt, file or credential content. Start the server
with `--print-logs` to see them.

## What is written where, and rollback

| Location | What | Written by |
| --- | --- | --- |
| OpenCode plugin storage | `opencodeSessionId → {vibeSessionId, seen, inflight}`, where `seen` is a count and a hash of the user messages already delivered and `inflight` marks a request that was admitted but whose outcome was never recorded. No message text. | this plugin |
| Your Vibe home (`~/.vibe`, or your `VIBE_HOME`) | Vibe's own `config.toml` defaults (model and thinking, when a session selects them), migration notes, session logs, caches | Vibe |
| OS keyring | the Vibe credential | Vibe's setup flow |

Nothing else is written: no generated home, no copied config, no credentials, no logs of prompts, and nothing under
T3 Code or `~/.t3`. To roll back: remove the plugin entry from your OpenCode configuration and restart. The provider and
its models disappear; delete the plugin's storage if you want the session mapping forgotten. Your Vibe home is yours —
restore it from your own backup if a session's model selection overwrote a default you cared about.

## Differences from the Claude Agent provider

| | Claude Agent | this provider |
| --- | --- | --- |
| Who runs the agent loop | the Claude CLI | `vibe-acp` |
| Tool execution | the CLI, with client capabilities where offered | Vibe, natively; no client capabilities |
| Approvals | the CLI's own flow over the same OpenCode assertion | `session/request_permission`, relayed to the same assertion |
| Models | a fixed provider catalogue | discovered from the installed runtime, thinking levels as variants |
| Sessions | resumed by the CLI | one persistent ACP session per OpenCode session, `session/load` after a plugin restart |
| Utilities | served by the provider | refused; titles and compaction must use another model |
| Context window | reported | not reported |
| Credentials | the CLI's own login | Vibe's own login; the plugin only verifies the plan and the billing state |

## Development

```sh
bun test                      # scripted fake Vibe, real contained child, no model calls
bunx tsc --noEmit             # type check (TypeScript is fetched by bunx; it is not a dependency)
```

`bun test` covers the deterministic acceptance criteria of SPEC §9 (A2, A3, A6, A7, A9, A10, A11, A12). The live halves
were run on 2026-11-29 against the owner's authenticated Vibe subscription: A1–A6 and A8–A12 pass, including OMO Slim
with Vibe `fixer` and `explorer` workers; A7 stays a test gate (`docs/gates/LIVE.md`, `docs/STATUS.md`).

## License

MIT. The full text is in [LICENSE](LICENSE); [NOTICE](NOTICE) records the upstream attribution — the streaming adapter
follows OpenCode's MIT-licensed `claude-agent` provider, and Mistral Vibe (Apache-2.0) is driven over ACP rather than
vendored.

