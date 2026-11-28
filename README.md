# opencode-vibe-agent

An OpenCode V2 provider plugin that registers the provider **`vibe-agent`**. Its models are served by the
official Mistral Vibe runtime (`vibe-acp`) over ACP on stdio and authenticated by the official Vibe login.

**OpenCode owns execution, permissions and the session lifecycle.** Vibe does inference and its own tool-calling
loop only; every tool it can call is an OpenCode tool, sent back to OpenCode through a per-generation MCP
bridge on `127.0.0.1` and executed under OpenCode's rules. The plugin does not run tools, does not store
credentials and never reads or writes `~/.vibe`.

Contract: [`docs/SPEC.md`](docs/SPEC.md). Tests: `test/` (scripted fake ACP agent, no model calls).

## Requirements

- OpenCode V2 (built against `@opencode/plugin` 2.4.2 and the AI SDK `LanguageModelV3` interface).
- The official `vibe-acp` runtime 3.1.4 (or a compatible build), installed. The plugin never downloads it.
- The official Vibe login already done once, so the runtime can read its own OS keyring entry
  (`ai.mistral.vibe`). The plugin never sees or copies the credential. No API key goes to `api.mistral.ai`.

## Install

The plugin is loaded from an **absolute path**; it is not published to a registry. In OpenCode's V2 config
(`plugins` accepts package names, `name@version`, local paths, or `{ package, options }`):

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

> Source conformance only: the absolute-path loader and this config shape are verified against OpenCode's
> source (`packages/core/src/plugin/module.ts`), not against a live OpenCode run. Treat the first load as a
> gate you still have to observe (see *Verification status*).

### Options

| Option | Type | Meaning |
| --- | --- | --- |
| `binary` | absolute path | The `vibe-acp` executable. Trusted as given; must be absolute. |
| `args` | string array | Extra arguments for `vibe-acp`. |
| `logPath` | absolute path | Diagnostic log file. Off when unset. Must be absolute and inside the plugin data root's `logs` directory. |

When `binary` is unset the plugin looks, in order, at `VIBE_ACP_PATH`, the canonical absolute entries of
`PATH` (a relative `PATH` entry is skipped), `~/.t3/tools/mistral-vibe/<version>/<platform>/`, and the `uv`
tool directory. Only canonical absolute files are accepted; nothing is resolved through the current working
directory or through a link an unprivileged writer could replace. There is no further provenance check: a
`vibe-acp` found on `PATH` is used as-is, exactly as any other CLI would be, so a `PATH` entry you would not
run by hand is not a safe place to find it. Windows ACLs are not readable without native code, so no
ownership check is attempted there at all. If nothing is found the provider stays registered with no models
and a warning is logged — set `binary`.

### Using the models

Pick a model and, optionally, one of the thinking levels Vibe advertises for it:

```json
{ "model": "vibe-agent/<model-id>", "variant": "<level>" }
```

Model ids and variants come from the runtime's own catalogue (discovered through ACP and cached in the
plugin's storage; refreshed in the background at most once every six hours, with no scheduled retry).
OpenCode rejects a variant the model does not have. A variant change is applied before the next prompt;
removing it restores the level the runtime reports for the model.

## Vibe's two 60-second clocks

Two deadlines inside Vibe can take a bridged tool call away from OpenCode, and both include the time
OpenCode spends on its own approval prompt:

- Core's **cumulative** program budget: 60 s across one program of tool calls.
- The host's per-call timeout of the whole configured budget: it cuts an in-flight call (the HTTP request
  is closed at about 60 s).

The plugin reacts to the actual loss of the request, whatever the cause, by quarantining that generation and
continuing from OpenCode's canonical history (SPEC §7.6):

- A call that was never emitted to OpenCode is simply dropped — OpenCode never ran it.
- A call that was emitted is **never** assumed not to have run. OpenCode's recorded result is authoritative;
  a missing outcome stays `unknown` and is reported to the model as such. Nothing is re-executed by the plugin.
- Continuing after a loss starts a **fresh Vibe session** from OpenCode history. The old program's
  **local state (variables, loops, closures) cannot be resumed**; the turn continues, at the cost of a slower
  step and more tokens.

Practical consequences:

- A bridged call that needs a human approval can legitimately exceed 60 s and be quarantined. It is correct,
  only slower.
- Long commands must use OpenCode's managed background shell — `shell` with `background: true`, which returns
  at once and wakes the session on completion. Foreground `shell` waits up to 120 s before backgrounding
  itself, i.e. past Vibe's cut.
- `subagent` delegation is unaffected (it is always background).
- A parallel Vibe round may span several OpenCode steps, which affects step limits and when approvals are
  asked.
- Tool discovery costs extra model requests on first use.
- Three Vibe-internal operations still execute **inside Vibe** (no workspace, shell or network access):
  `search_tool_functions`, `run_typescript` (the program runner every bridged call goes through) and
  `self.sleep` (capped at 30 s, not configurable). They are an explicit exception **pending owner approval**;
  3.1.4 has no supported switch that denies them.

## Capabilities and limits

- **Text only.** The model declares `input: ["text"]`. Attachments in an OpenCode prompt are not forwarded;
  only a marker survives in the prompt. Their content is unavailable to the model.
- **Compaction threshold is best-effort.** The generated config sets Vibe's `auto_compact_threshold` high
  (2 000 000) so that OpenCode's compaction leads. A model's own threshold wins over the global setting, and
  Vibe clamps the value to the model's bounds; this is not a switch that disables Vibe compaction. Which side
  compacts first has not been measured on the real runtime.
- **No retries, no fallbacks.** OpenCode's `retry` hook answers `retry: false` (as the built-in `claude-agent`
  provider does). Quota and rate-limit errors are surfaced verbatim.
- **Usage** is reported per step from Vibe's cumulative counters; a step that is resumed after tool calls
  reports only what it has not reported yet.

## Isolation and security posture

- One `vibe-acp` process per OpenCode session. Its `VIBE_HOME` is plugin-owned and derived from the session id:
  `%LOCALAPPDATA%\opencode-vibe-agent\homes\<hash>` on Windows, `$XDG_DATA_HOME/opencode-vibe-agent/homes/<hash>`
  (or `~/.local/share/...`) elsewhere. `~/.vibe` is never read or written.
- On every launch the plugin rewrites its own `config.toml` and prompt, deletes `trusted_folders.toml`, and
  enables only the bridge tools plus the two documented core tools. The native `bash`, `read_file`,
  `write_file`, `edit` and `skill` tools stay visible to the model in Vibe 3.1.4. They are refused when
  called, directly or from a `run_typescript` program (`permission = "never"`). Gate G5 observed this for the
  attempted paths listed in `docs/gates/G5.md`.
- A reused home is refused if it is a symlink/junction/reparse point, is not strictly inside the data root,
  is owned by another user or writable by other users (where the platform reports that), or contains anything
  the plugin did not write: `.env` (any filesystem type), `tools/`, `skills/`, `agents/`, `plugins/`,
  `hooks.toml`, a foreign `AGENTS.md`, or foreign prompt files. Deletion applies the same checks, and a
  redirected data root is deleted through neither. Generated files are created as a unique temporary file in
  the destination directory and renamed into place; a destination that is a link is refused rather than
  followed. Windows ACLs cannot be read without native code, so the assumption is that the user profile
  directory itself is trusted; the plugin refuses redirection, not a privileged writer.
- The child environment drops every `VIBE_*` variable plus interpreter/loader overrides (`PYTHON*`,
  `NODE_OPTIONS`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_*`, `UV_*`). The rest of the user environment is kept
  because Vibe's keyring access needs it.
- Every `session/request_permission` from the runtime is **rejected**. The tool call then fails inside Vibe and
  is reported to the model; OpenCode's own permission decision, made when it executes the call, is the only
  authorization in this architecture.
- The bridge is loopback-only: the `Host` header must be exactly `127.0.0.1:<port>`, a request carrying a
  browser `Origin` is refused, exactly one bearer credential is accepted (compared in constant time), bodies
  are capped at 16 MiB and JSON-RPC batches are rejected.
- Invocation identity assumes the pinned Vibe client issues exactly one POST per call and re-sends only after
  an authorization rejection, which this bridge never produces; G7 checks that on the wire (SPEC §7.3).
  Retired routes and credentials are removed when a generation is released.

### Supported deployment

Supported: a local Vibe install with no organisation-enforced policy above the plugin's generated config.
Vibe can also be configured by an organisation/admin layer, and ACP 3.1.4 exposes no way to inspect the
*effective* policy of the running process. The plugin therefore cannot verify or guarantee that such a policy
is absent or benign: an unknown effective policy is not certified safe, and running on a machine where
administrative policy is enforced is **unsupported**.

## Diagnostics

Logging is off unless `logPath` is set. When on, the file is created private (owner-only) and the plugin
writes structured events with a capped field and line length. Values matching the bridge bearer credential or
`Authorization` headers are redacted.

The durable invocation journal kept in OpenCode's plugin storage records only an id, the tool name and a state
(`received`, `frozen`, `emitted`, `committed`, `delivered`, `abandoned`, `cancelled`, `rejected`, `unknown`).
It never contains tool arguments or tool output; reconciliation reads those from OpenCode's own history.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Provider lists no models | `vibe-acp` not found or discovery failed. Set `binary` to an absolute path and enable `logPath`, then look for `vibe.binary.missing` or `catalog.refresh.failed`. |
| "Mistral Vibe is not signed in" | The runtime has no credential. Run the official Vibe login once; the plugin does not handle credentials. |
| A turn suddenly restarts and the model "forgot" variables | A Vibe clock cut a bridged call; the generation was quarantined and continued from history. Use `background: true` for long commands and expect approvals near 60 s to do this. |
| `Refusing Vibe home …` | The home was redirected or contains configuration this plugin did not write. Delete that home directory and retry. |
| Every tool call fails after a while | The plugin rejected a permission request, or OpenCode denied the tool. The failure text is OpenCode's own. |
| Provider disappears after an edit | Plugins are re-imported on change; children are stopped on dispose. Restart OpenCode and watch the log. |

Set `logPath` to an absolute path inside the plugin data root's `logs` directory while diagnosing, and unset
it afterwards.

## Rollback

1. Remove the entry from OpenCode's `plugins` array (or restore your previous `opencode.json`).
2. Restart OpenCode. On dispose (and on process exit) the plugin stops every `vibe-acp` child it owns over
   stdin EOF, then enumerates the child's descendants on Windows and kills the survivors with `taskkill /T
   /F`. A teardown it cannot confirm is logged as `vibe.teardown.unconfirmed` and kept in the registry, so
   check for a surviving `vibe-acp` process.
3. Optionally delete `%LOCALAPPDATA%\opencode-vibe-agent` (or `$XDG_DATA_HOME/opencode-vibe-agent`) to remove
   the plugin-owned homes and cached catalogue. Nothing outside that directory is owned by the plugin.

## Verification status

Covered by the mocked suite (`bun test`): the whole tool bridge (cohorts, delivery ids, admission checks,
10 s-plus parked requests, disconnect and late results), recovery after a restart (durable intent, delivered vs
committed vs pending siblings, pruning), stop and dispose ordering, isolation of the generated home and the
child environment, model/variant selection, usage accounting, and utility requests.

Requires live gates (not covered here, and not claimed):

- **G5** — native-tool denial on the real runtime. A first diagnostic passed: see
  [docs/gates/G5.md](docs/gates/G5.md). Organisation-enforced policy and the compaction order are not covered.
- **G6** — unchanged OMO parent with a Vibe-backed child: dispatch, `shell(background: true)`, one completion
  wake per wake, a child lasting beyond 60 s.
- **G7** — Windows lifecycle on the real runtime: two identical calls with distinguishable outputs, a request
  lost after emission while no step is active, several emitted siblings with one lost, cancel while OpenCode
  waits for approval, reload with a running child, orphan check, and the order the runtime offers on the wire.
  Teardown enumerates the child's descendants from the Windows process table (`Get-CimInstance Win32_Process`,
  parent chain plus a creation-time check against PID reuse), kills the survivors with `taskkill /T /F`, and
  verifies they are gone; on an unexpected root exit it sweeps orphans whose parent is that root. The
  enumeration runs only during teardown, never in the hot path, and an unconfirmed teardown is reported and
  kept in the registry rather than assumed.

## Licence and attribution

MIT for this plugin. Logic adapted from OpenCode's `claude-agent` provider (MIT) is attributed in
[`NOTICE`](NOTICE). Vibe itself is not vendored and remains under its own licence.
