# opencode-vibe-agent

An OpenCode V2 provider plugin that registers the provider **`vibe-agent`**. Each of its models runs on the official
Mistral Vibe runtime (`vibe-acp`) over ACP on stdio, authenticated by the official Vibe login.

**OpenCode owns every effect.** The plugin starts one `vibe-acp` child per admitted turn, gives it a fresh Vibe
session in the bound session directory, and pins Vibe's tool policy so that Vibe may only *ask* to `read_file`,
`write_file` or `edit`. Each of those asks becomes an OpenCode permission assertion: OpenCode's rules decide, and
Vibe is told `allow_once` or `reject_once`. No shell, no MCP server, no client filesystem or terminal capability.
The plugin never reads or copies a credential and never touches `~/.vibe`.

Authorization is OpenCode's own: each of those asks is an assertion against your effective policy, so an `ask` rule
publishes **OpenCode's own approval prompt** — the plugin adds no prompt, suppresses none and evaluates nothing
itself. That interactive path is supported only once the packaged-host proof (SPEC §9.5, part of W6) has passed; it
has **not** run yet, and `docs/STATUS.md` says so. `allow` and `deny` rules work today. Only a Vibe subscription
credential may reach inference — plan kind `chat`, a Vibe-scoped key or Vibe's own user token, and no pay-as-you-go —
never a workspace key, the API plan, Mistral Code or paid overage.

Contract: [`docs/SPEC.md`](docs/SPEC.md) (v0.4, revision 3; §9 is binding). Cleanup record of the previous
MCP-bridge provider: tag `mcp-bridge-final`. Tests: `test/` (a scripted fake Vibe over a real contained child; no
model calls).

## Requirements

- OpenCode V2 (built against `@opencode/plugin` 2.4.2 and the AI SDK `LanguageModelV3` interface).
- The official `vibe-acp` runtime 3.1.4 (or a compatible build), installed. The plugin never downloads it.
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

### Options

| Option | Type | Meaning |
| --- | --- | --- |
| `binary` | absolute path | The `vibe-acp` executable. A relative path is refused. |
| `args` | string array | Extra arguments for `vibe-acp`. |

When `binary` is unset the plugin looks, in order, at `VIBE_ACP_PATH`, the absolute entries of `PATH`,
`~/.t3/tools/mistral-vibe/<version>/<platform>/`, and the `uv` tool directory. Only canonical absolute files are
accepted; a relative `PATH` entry is skipped, and nothing is resolved through the working directory or through a
link an unprivileged writer could replace. There is no provenance check beyond that: a `vibe-acp` found on `PATH`
is used as any other CLI would be. When nothing is found the provider stays registered with no models.

## Installation and authentication

1. Install the official runtime so that `vibe-acp` exists, for example under `~/.t3/tools/mistral-vibe/`.
2. Authenticate **once**, with Vibe's own setup flow:

   ```sh
   vibe --setup
   ```

   Sign in with the account that holds the Vibe subscription (the browser sign-in). That flow stores the Vibe key
   in the OS keyring — service `ai.mistral.vibe`, account `MISTRAL_API_KEY`
   (`vibe/utils/keyring.py:374-380` via `vibe/setup/auth/api_key_persistence.py:217-247`) — and deletes any
   plaintext copy from that run's home `.env`, which is `~/.vibe/.env` for a normal setup run. The plugin reads
   nothing itself, never stores a key and never copies one.
3. Add the plugin entry above and restart OpenCode. The provider appears as `vibe-agent`.

How that key reaches the child, exactly: the plugin sets `VIBE_HOME` to its own generated home and drops
`MISTRAL_API_KEY` from the child environment, so `vibe-acp` resolves the key exactly as it does for a plain `vibe`
run with no key in the environment — through `resolve_api_key_with_origin` → `get_api_key_from_keyring` →
`keyring.get_password("ai.mistral.vibe", "MISTRAL_API_KEY")` (`vibe/utils/api_keys.py:101-127`,
`vibe/utils/keyring.py:242`). Two consequences:

- The OS keyring is keyed per user, not per `VIBE_HOME`, so the entry the setup flow wrote is the one the child
  reads. That is why the official setup above is all the authentication the worker needs.
- Vibe's one file fallback — `$VIBE_HOME/.env`, loaded by `load_dotenv_values` when the keyring is unavailable
  (`vibe/setup/auth/api_key_persistence.py:234-244`) — cannot be used here: `VIBE_HOME` is the plugin's home, that
  home refuses a `.env`, and `~/.vibe/.env` is never read. A host whose OS keyring does not work has no usable
  credential: fix the keyring (or log in on a desktop session that has one) rather than exporting a key.

The plugin generates its own `VIBE_HOME` and exports it to each child, so Vibe's settings, sessions and caches are
not shared with your `~/.vibe`. Configuration isolation is described below.

### What the credential gate verifies

Before the first prompt of every turn, `account/read` must answer, for the model that will actually run:

- **status `ready`**, and **plan kind `chat`** — every Vibe subscription tier, the free tier included. Plan kind
  `api` (a workspace key) and `mistral_code` are other product lines on other allowances, and are refused;
- **the credential is Vibe's**: either an `apiKey` view whose scope is `vibe` (what the official sign-in stores) or
  no `apiKey` at all, which is Vibe's own user token. A key with any other scope, or one Vibe reports with no scope,
  is refused;
- **pay-as-you-go is off**: if the account's budget view says `paygEnabled`, the turn is refused, because usage past
  the allowance would be billed instead of paused and this plugin never falls back to paid usage. A budget Vibe did
  not send (its billing read is time-bounded) is not evidence of PAYG, so the turn proceeds.

What it does **not** verify is the remaining allowance. Vibe enforces that itself, and a quota error surfaces as
Vibe reports it.

### What the plugin refuses to inherit

The child environment is rebuilt on every launch. These are dropped rather than passed on:

- every `VIBE_*` variable (so no inherited policy, tool list, home or mode can override the plugin's own);
- `MISTRAL_API_KEY`, `MISTRAL_API_BASE`, `MISTRAL_API_HOSTS`, `MISTRAL_API_ORIGIN`, `MISTRAL_SERVER_URL`,
  `MISTRAL_DOMAIN` — the names Vibe's credential and endpoint selection reads — plus `SENTRY_DSN`;
- interpreter and loader overrides: `NODE_OPTIONS`, `NODE_PATH`, `PYTHON*`, `DYLD_*`, `LD_PRELOAD`,
  `LD_LIBRARY_PATH`, `UV_*`.

If a credential or endpoint source still survives the scrub, the plugin **refuses the turn before inference**
instead of falling back to it. Only variable *names* are inspected; no value is ever read.

## Models and thinking levels

Model ids and thinking levels are discovered from the runtime, never hardcoded:

```json
{ "model": "vibe-agent/<model-id>", "variant": "<level>" }
```

Discovery is one throwaway `vibe-acp` child with the utility profile (nothing enabled, nothing approvable), no
inference, and the same generated home and credential checks as a turn. The result is cached in the plugin's
storage and refreshed in the background after six hours. A model advertises exactly the thinking levels Vibe
reports for it; OpenCode rejects a variant a model does not have.

On the pinned runtime (`docs/POC.md`) the ids that matter here are `deepseek-v4-1-flash-1017`
(`off`, `low`, `high`, `max`) and `zai-glm-5-3-flash` (`low`, `high`, `max`). Those ids and levels are what a
pinned Vibe build advertised on 2026-11-28; treat them as examples, not as a contract.

## Assigning Vibe models to OMO Slim agents

Oh My OpenCode Slim reads per-agent overrides from `~/.config/opencode/oh-my-opencode-slim.json` under
`presets.<active-preset>.<agent>` (`model`, `variant`, `prompt`, `permission`, `temperature`, `color`, `options`,
`inheritModelFrom`). A preset that routes the whole tree to the worker:

```json
{
  "presets": {
    "vibe-worker": {
      "orchestrator": { "model": "vibe-agent/deepseek-v4-1-flash-1017", "variant": "high" },
      "explorer": { "model": "vibe-agent/zai-glm-5-3-flash", "variant": "low" },
      "librarian": { "model": "vibe-agent/zai-glm-5-3-flash", "variant": "low" },
      "fixer": { "model": "vibe-agent/deepseek-v4-1-flash-1017", "variant": "max" },
      "oracle": { "model": "vibe-agent/deepseek-v4-1-flash-1017", "variant": "high" }
    }
  }
}
```

Rules that follow from the provider:

- `variant` must be one of **that model's** advertised levels — `max` on `zai-glm-5-3-flash` is rejected by
  OpenCode, `low` on `deepseek-v4-1-flash-1017` is not. Never invent a level.
- The `vibe-agent/` prefix is the provider id; the rest is a discovered model id. If discovery returns nothing,
  the preset names an unknown model and the agent fails to start.
- Keep the test preset non-default, as `docs/CONFIG-CHANGES.md` already requires: switching presets is the
  rollback path.

Roles confirmed against the pinned preset (W4) are the ones the tool matrix supports: read-only explorer,
implementer/fixer and documentation. Roles whose work is shell-shaped (builder, installer, anything that runs a
command) cannot be routed here in v0.1.0 — see the matrix.

## Supported roles

| Role | Rules in OpenCode | v0.1.0 |
| --- | --- | --- |
| Explorer / read-only | read allow, edit deny | full |
| Implementer / fixer | read and edit allow or deny | full |
| Documentation | read and edit per rules | full |
| Any role whose rules `ask` | `ask` on read, edit or external_directory | OpenCode's own prompt; conditional on the W6 packaged-host proof (pending) |
| Any role that needs a shell | allow or ask on `bash` | refused: shell is disabled |

The worker's own catalogue is not configurable per role: it is always `read_file`, `write_file`, `edit`, each of
which asks at the Vibe layer. What differs per role is OpenCode's decision on the assertion, which is yours to
configure as `allow`, `deny` or `ask`. An `ask` is answered by OpenCode's own approval prompt, so no rule list is
scanned here and the plugin is not a second matcher; whether that interactive path is published is exactly the
packaged-host question W6 answers.

## Tool and platform matrix

| Vibe route | v0.1.0 | How |
| --- | --- | --- |
| `read_file`, `edit` | ask | OpenCode assertion, action `read` / `edit`, decided by the host's effective policy |
| `write_file` | ask | OpenCode assertion, action `edit`, decided by the host's effective policy |
| `bash`, `git_bash`, `powershell` | never | pinned, allowlists empty (shell disabled) |
| `grep` | never | pinned |
| `skill`, `task`, `todo`, `ask_user_question`, `web_fetch`, `web_search` | never | pinned |
| `unified_harness_scratchpad`, `cron`, goals, session and project routes | never | pinned, also as `vibe.<name>` |
| `search_tool_functions`, `run_typescript` | never | pinned: one program could reach any route |
| Vibe MCP servers, skills, hooks, plugins | not loaded | `mcpServers: []`, refused home content |
| Client capabilities | none | no fs, terminal, elicitation or session listing |

| Platform | Containment | Status |
| --- | --- | --- |
| Windows 11 | one Job Object per child, kill-on-close, assignment verified before the first stdin byte | exercised by the suite with real Bun fixtures |
| macOS / Linux | detached process group, `SIGKILL` to the group | code path only; the POSIX case is skipped on Windows and has not been run live |

If the Job Object cannot be created or the assignment cannot be verified, the child is killed and the turn is
refused. There is no second containment path. One child has exactly one teardown: the fence, the turn and dispose
join the same result, the handle is closed once the job is confirmed empty, and a teardown that cannot be confirmed
keeps the handle (so kill-on-close remains in effect) and fails the turn instead of being ignored.

Known qualification gap, tracked for W7: the interval between `spawn` and the job assignment is not atomic, so a
process the child starts in those microseconds is not in the job until the assignment lands. The live W7 trace must
measure it; the suite cannot.

## Permission ownership

Every effect is OpenCode's decision:

1. Vibe announces a tool call (`session/update`, `tool_call`) with its raw input; the plugin records it by ACP call
   id for the current session. The input is decoded from the pinned Vibe wire shape: camelCase `filePath`, plus
   `content` (`write_file`), `oldString`/`newString`/`replaceAll` (`edit`) and `offset`/`limit` (`read_file`). An
   unknown key, the batch `changes` form or a field of the wrong type is refused rather than guessed at.
2. Vibe asks (`session/request_permission`), normally with the call id alone. The request must name that call, its
   recorded input must match the announcement, and the tool must be one of the three. Anything unmapped, ambiguous
   or mismatched is refused.
3. The target is canonicalised against the bound session directory with `lstat` first: the real path of the file, or
   of its parent for a file that does not exist yet. A link, junction or reparse point at the target, including a
   dangling one, and an unreadable target are refused: policy is decided for the file that would be read or
   written, and an unresolved link is not that file.
4. Inside the workspace the resource is a relative, slash-normalised path (`src/a.ts`); outside it, an
   `external_directory` check on the directory glob (`/elsewhere/*`) **plus** the action on the absolute path.
5. The whole check chain (the `external_directory` assertion and the file assertion) runs through the public
   Effect plugin entry as **one** fiber the turn owns: abort, stream close, `session.deleted`, dispose and every
   other terminal path (a clean finish, a failed prompt, an ACP close) interrupt and join it, so its finalizer runs
   on every exit. Only the fiber that completes deregisters itself, so two overlapping assertions are both reachable
   by the fence.
6. The answer is `allow_once` or `reject_once`. A permanent, session-scoped or path-scoped grant is never
   selected, no `save` is passed, and a request that offers no once-option is cancelled.
7. An `ask` outcome is OpenCode's: the host builds policy from the agent's and the session's rules plus saved
   approvals and decides at assertion time, and it publishes its own approval prompt when it needs one. The plugin
   deliberately does neither of the two things it used to do here — it does not scan rule effects at ingress, and it
   does not rewrite an `ask` through the `evaluate` hook — because the host's policy, the `agent.get` location and a
   later hook can each differ from the assertion that actually runs, so neither could guarantee a prompt-free turn
   anyway. The packaged-host proof that the prompt and its finalizer behave under interruption is the W6 gate and is
   **pending**; the interactive path is documented as conditional, not as proven.

A plain rejection from OpenCode (not a typed failure) stops the turn: the step ends, as it would for any other
provider.

## Limitations of v0.1.0

- **Shell is disabled.** `bash`, `git_bash` and `powershell` are `never` with empty allowlists, so a shell-shaped
  role cannot be served. A uniform allow rule is not equivalent: the host scanner, the external-directory checks
  and the unverifiable-input refusal would all be skipped. Shell returns only through a proven host-backed
  preflight for the actual interpreter, command and cwd.
- **Vibe MCP, skills, hooks and plugins are unsupported.** `session/new` advertises no MCP server, the generated
  home is checked for `mcp_servers`, `skills/`, `plugins/`, `tools/`, `agents/` and any `hooks*` file and is
  refused if one appears, and `enable_mcp`, `enable_connectors`, `enable_subagents` and
  `enable_background_processes` are pinned off. Each of these is a way for Vibe to run code or load instructions
  before OpenCode sees a request, which is exactly what this provider does not hand over.
- **Interactive approvals are OpenCode's own prompt, and conditional.** An `ask` rule for `read`, `edit` or
  `external_directory` reaches `ctx.permission.assert`, which may show your normal approval UI. The plugin neither
  suppresses nor adds to it. The packaged-host proof that the prompt is removed when the turn is interrupted, that
  parallel approvals work and that no save is persisted (SPEC §9.5, W6) has not run, so treat interactive approval
  as unproven and prefer `allow`/`deny` rules until `docs/STATUS.md` records that gate as passed.
- **Approval feedback is grouped by session, not by message.** `ctx.permission.assert` accepts a `source`
  (`{ type: "tool", messageID, id }`) that the host uses to tie a rejection to the OpenCode tool call that asked, and
  this plugin deliberately sends none: a provider receives `LanguageModelV3CallOptions`, whose prompt carries roles
  and content only, and the `model.request` hook carries the session, agent, model, kind and headers — there is no
  OpenCode message or tool-call id here to tell the truth with. Vibe's own `toolCallId` is not an OpenCode tool call,
  so passing it would point the host at a call that does not exist. A rejection is therefore recorded against the
  session, and its feedback is not attributed to a specific Vibe action.
- **A fresh child and a fresh Vibe session per turn.** Nothing is resumed: no `session/load`, no fork, no
  compaction sync, no shared local state (variables, loops, spawned background work) between turns. The whole
  visible conversation is re-sent as a delimited transcript each time, so a continuation costs tokens.
- **Text only.** Attachments are not forwarded; only a marker appears in the transcript.
- **No host retries.** The `retry` hook answers `retry: false`, because replaying a turn could repeat an effect
  whose result never arrived. Quota and rate-limit errors are surfaced as they are.
- **B1: the tool catalogue cannot be fully closed by name.** Vibe keeps every Rust builtin visible to the model,
  so the guard is two-sided: the positive `enabled_tools` list decides what is offered, and the `never` pins
  decide what can act. A route that exists in the runtime but is not named in either list is a residual risk,
  which is why W6 must record the compiled direct and programmatic inventories of the pinned build (upstream
  `mistral-vibe#1692`).
- **Usage** is passed through as Vibe reports it; a missing usage stays missing and is not reported as zero.

## Isolation and configuration control

- Two generated homes, both owned by the plugin and both strictly inside
  `%LOCALAPPDATA%\opencode-vibe-agent\` (or `$XDG_DATA_HOME/opencode-vibe-agent/`, else
  `~/.local/share/opencode-vibe-agent/`): `vibe\` for turns and `discovery\` for the catalogue. Neither is per
  session, and neither is `~/.vibe`.
- On every launch: containment checks (every component a real directory, no link or reparse point, the home a
  child of the data root, private where the platform reports ownership), a refusal of foreign or executable
  content (`.env`, `hooks*`, `plugins/`, `skills/`, `tools/`, `agents/`, `mcp_servers`, `AGENTS.md`), deletion of
  `trusted_folders.toml`, and a rewrite of `config.toml`.
- The policy is pinned in the **child environment** (`VIBE_ENABLED_TOOLS` as JSON, `VIBE_TOOLS` as JSON, and the
  scalar `VIBE_*` switches), which outranks every TOML layer. The generated `config.toml` carries the same policy
  as a lower layer and contains no allowlist at all, so the shell migrations have nothing to widen.
- The final `model`, `thinking` and approval-mode selection happens **first**, over ACP on every session; a
  rejection of any of the three refuses the turn.
- `identity/read` and `account/read` are called **after** that selection and before the first prompt. An
  organisation, a workspace, a status other than `ready`, or a failure of either call refuses the turn. The order is
  part of the gate, not a detail: Vibe answers the account read for the session's *active* model
  (`.upstream/mistral-vibe/vibe/app_server/_account.py:402` returns `unavailable` when
  `is_active_model_mistral()` is false, and only that backend builds a `ready` view), so a read taken before the
  selection would describe the model the session started on. A final model whose provider is not Vibe's Mistral
  inference backend is therefore refused, and two fixtures pin both directions of that ordering.
- The allowance is decided for that final selection and before any prompt: only plan kind `chat` may run, and only
  with Vibe's own credential — an `apiKey` view scoped `vibe` (what the official `vibe --setup` sign-in stores) or no
  `apiKey` at all (Vibe's user token). The API plan, Mistral Code, an unknown or missing plan, a key with another
  scope or with no scope, and an unreadable answer are all refused, so a workspace or Mistral Code key can never
  reach inference through this plugin.
  - What this checks is the **plan family, not the remaining allowance**: plan kind `chat` covers every Vibe
    subscription tier, the free tier included, and Vibe enforces the allowance itself. A refusal here means "not a
    Vibe subscription", not "out of quota".
  - Pay-as-you-go is refused as well: when `account/read` carries a budget view with `paygEnabled`, usage past the
    allowance would be billed instead of paused (`_budget_view`, `_account.py:456-467`), so the turn is refused with
    the reason and the plugin never runs on paid overage. A budget Vibe did not send — its billing read is bounded by
    `_BILLING_GRACE_SECONDS` — is not evidence of PAYG, and the turn proceeds with Vibe enforcing the allowance.
  - The credential claim is exact. `_KEY_SCOPES` (`_account.py:82-86`) derives the view's scope from the plan kind —
    `chat` → `vibe` — so the scope restates the plan family rather than re-reading the key; the gate compares both,
    and the evidence the view adds is that an API key was the active credential (`_api_key`, `_account.py:470-478`,
    fills the view only for a `Bearer` api-key snapshot). An absent view is a user token.

### Rollback

1. Remove the entry from OpenCode's `plugins` array, or restore your previous configuration; switch the OMO Slim
   preset back to the default.
2. Restart OpenCode. Dispose fences every live turn, sends `session/cancel`, and kills each child's tree: the Job
   Object on Windows, the process group elsewhere.
3. Optionally delete `%LOCALAPPDATA%\opencode-vibe-agent` (or the XDG equivalent). That directory is everything
   the plugin owns; nothing else on the machine is modified, and `~/.vibe` was never touched.

## Differences from the native Claude Agent integration

| | `claude-agent` (native) | `vibe-agent` (this plugin) |
| --- | --- | --- |
| Runtime | a Claude Code CLI subprocess | `vibe-acp` over ACP on stdio |
| Tools | the CLI's tools, proxied through OpenCode's permission system | a fixed native catalogue: three file tools, each an OpenCode assertion |
| Shell | available | disabled in v0.1.0 |
| Models | a fixed provider catalogue | discovered from the runtime, with Vibe's thinking levels as variants |
| MCP, hooks, skills | the CLI's own | not loaded, refused by the generated home |
| Session | resumable | one fresh child and session per turn |
| Retries | vetoed | vetoed |

Both providers keep the same contract with OpenCode: the host owns the effect, the provider owns the inference.

## Supported deployment

Local, non-managed installs only. A Vibe account that reports an organisation or a workspace, or an account that
is not `ready`, is refused before inference. ACP 3.1.4 exposes no way to inspect an *effective* policy applied
above the plugin's own configuration, so an unknown administrative policy cannot be certified safe; running where
one is enforced is unsupported.

## Verification status

Covered by the mocked suite (`bun test`, 168 tests, 3 platform skips) and by `bunx tsc --noEmit`:

- the pinned policy (`VIBE_TOOLS` JSON, empty allowlists, all shell keys, the `vibe.<name>` group), the utility
  profile and the generated `config.toml` with no allowlist;
- the credential scrub and the keyring-mode refusal;
- the managed-policy gate (organisation, workspace, non-ready, failed call, missing identity) and the allowance
  gate (chat admitted; API, Mistral Code, missing plan, unknown plan and an API-key credential refused, after the
  model is selected and before any prompt);
- the account read for the **selected** model: the read is ordered after the model write and before the prompt, a
  per-model answer proves the stale lookup cannot pass, the reverse direction (an initial model that is allowed)
  cannot mask a refusal for the final one, and a final model that is not on the Mistral backend is refused;
- the permission mapping from real wire payloads (`poc/logs/n2-acp.log`) for `read_file`, `write_file` and `edit`:
  inside and outside paths, relative resources, external-directory globs, a link or junction at the target refused,
  a dangling link refused, an unknown key or a wrong type refused, and every refusal (another session, no announced
  call, unknown tool, mismatched name or input, non-canonical target), plus `allow_once`/`reject_once` only and the
  one interrupted assertion fiber;
- admission: the structured-prefix rule, an identical retry refused twice, a same-text continuation admitted, a
  rewritten history refused with its marker kept, a clean finish clearing the marker only after a confirmed
  teardown, an interrupted turn leaving one, and a marker kept for a truncated turn, a refusal and an unfinished
  call (only `end_turn` with every call settled is clean);
- the stream: text, reasoning, usage passthrough and a missing usage that stays missing, one call and one result
  per Vibe call, duplicates, out-of-order updates, an unterminated call, and failure text from the runtime;
- abort and stream cancel killing the contained child; the Job Object refusal path; real fixtures for containment
  and for a grandchild; single-flight teardown, the handle closed on success and kept on an unprovable kill, an
  unconfirmed teardown failing the turn and withholding the success finish, a discovery child whose tree cannot be
  proven gone refusing the catalogue, a fence stopping a queued turn, a starting turn and a utility turn, and two
  overlapping assertions both joined with delayed finalizers;
- a utility session whose valid file call asks for permission: answered `cancelled` at the callback, with no
  assertion at all;
- the handoff: kind, agent and a per-request correlation id as headers; one binding per id; the id consumed exactly
  once; a missing or already-consumed id refused; overlapping primary and utility requests on one session each
  running their own kind; the pinned binding (missing, relative, non-existent, other workspace, half-known
  workspace, unknown agent, later request not mutating an earlier binding); the retry veto; and the proof that the
  agent's rule list is no longer read at ingress.

**Live gates W1–W8 have not been run.** They need a packaged OpenCode on Windows 11, one real inference path and
the pinned runtime: W1 install, W2 auth/allowance/usage, W3 live discovery, W4 OMO delegation, W5 streaming on the
wire, W6 the effective-config and permission matrix with the interruptible-assertion proof, W7 the Windows
lifecycle trace, W8 the no-`~/.vibe` access trace. W9 (this README) and W10 (code health) are the static gates and
are satisfied by this repository. Nothing is published before the owner accepts the result.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| The provider lists no models | `vibe-acp` was not found, or discovery failed. Set `binary` to an absolute path and restart. |
| `Mistral Vibe is not signed in` | The runtime has no credential. Run `vibe --setup` once; the plugin does not handle credentials. |
| `… is set, so Vibe could select a different credential origin` | A scrubbed credential or endpoint name is still in the environment (for example `MISTRAL_API_KEY`). Unset it and use the keyring. |
| `Refusing Vibe home …` | The generated home was redirected or contains configuration this plugin did not write. Delete that home and retry. |
| `this build cannot contain a Vibe child in a Windows Job Object` | Bun FFI, `CreateJobObjectW` or the assignment failed, or a parent job forbids nesting. Fix the runtime; there is no fallback. |
| A turn is refused with "send a new message to continue" | The previous turn ended after an effect may have run. Send a new message; the marker clears only after a confirmed clean completion. If the conversation was compacted, start a new session: a refusal never drops the marker. |
| An approval prompt appears for a Vibe file action | An `ask` rule covers `read`, `edit` or `external_directory`, and OpenCode's own prompt is asking. It is the host's prompt, not the plugin's; the interactive path is conditional on the W6 packaged-host proof. Use `allow`/`deny` rules until that gate is recorded as passed. |
| `Vibe reports the account status ... for the selected model` | The selected model's provider is not Vibe's Mistral backend, no Mistral provider is configured, the account read failed, or the credential was rejected (`unauthorized`/`missing_key`). Pick a Vibe model and run `vibe --setup`. |
| `the workspace identity is ambiguous` | Only one of the session and this plugin's host reports a workspace id. Open the session from a project workspace (both report one) or from a plain directory (neither does). |
| `only the subscription chat plan ... may run here` | Vibe's account reports the API plan or Mistral Code. Sign in with `vibe --setup` on the Vibe subscription account. |
| `Vibe reports an API key with the scope ...` | The key in Vibe's keyring is a workspace or Mistral Code key. Run `vibe --setup` and sign in with the Vibe subscription account; the key it stores then carries scope `vibe`. |
| `pay-as-you-go is enabled on this Mistral account` | The account's Vibe budget has PAYG on, so usage past the allowance would be billed. Turn it off in the Mistral console and retry; the plugin never runs on paid overage. |

## Licence and attribution

MIT for this plugin. Logic adapted from OpenCode's `claude-agent` provider (MIT) is attributed in
[`NOTICE`](NOTICE). Vibe itself is not vendored and remains under its own licence.
