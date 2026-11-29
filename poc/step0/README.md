# Phase D step 0: the packaged host, the plugin, and the fake ACP agent

`docs/PLAN.md` Phase D step 0 asks one thing: the **installed** OpenCode host, loading this plugin,
answering the approval behaviour of SPEC §4 with a deterministic agent — no Vibe, no model, no
inference. This directory is that harness, and `docs/gates/STEP0.md` is its result.

```sh
bun poc/step0/run.ts                 # every scenario
bun poc/step0/run.ts 08-abort        # one scenario by name prefix
```

Everything it creates is under `poc/step0/run-<stamp>/` (git-ignored): one profile per scenario, and
one `evidence.json` for the whole run.

## What runs

| Piece | Path | Role |
| --- | --- | --- |
| Host | `C:/Users/User/.bun/bin/opencode.exe` (2.4.2) | `serve --hostname 127.0.0.1 --port 0`, driven over `/api/*` |
| Plugin | this repository, by absolute path | `plugins[0].package` in the profile's config |
| Agent | `test/fake/agent.ts` | `plugins[0].options`: `binary` = the Bun executable, `args` = the fixture |

The plugin's own seam is used, unchanged: `options.binary` (an absolute path, `src/runtime/locate.ts`)
and `options.args`. `.bun/bin/opencode.exe` is a 15 KB launcher for the real binary, so the harness
tracks both processes and never kills a tree by name.

## The isolated profile

`poc/step0/lib/env.ts` builds the child environment from a short allow-list of operating-system
variables plus the run's own paths. Everything OpenCode documents as a root is redirected
(`packages/util/src/global-roots.ts`, `packages/util/src/global.ts`):

```
HOME, USERPROFILE      <run>/<scenario>/home
TEMP, TMP, TMPDIR      <run>/<scenario>/tmp
XDG_CONFIG_HOME        <run>/<scenario>/xdg/config     → <...>/opencode
XDG_DATA_HOME          <run>/<scenario>/xdg/data       → <...>/opencode/opencode.db, log/
XDG_CACHE_HOME         <run>/<scenario>/xdg/cache
XDG_STATE_HOME         <run>/<scenario>/xdg/state
OPENCODE_TEST_HOME     <run>/<scenario>/home           (Path.home)
OPENCODE_CONFIG_CONTENT  the scenario's config, in memory
OPENCODE_PASSWORD        a random password per scenario
OPENCODE_DISABLE_MODELS_FETCH=1        no catalogue download
OPENCODE_CONFIG_PROJECT_DISABLE=1      no project config from the workspace
```

No variable that can carry a credential survives the allow-list (`MISTRAL_*`, `OPENAI_*`,
`ANTHROPIC_*`, `*_API_KEY`, `*_TOKEN` and everything else the shell exported), and the run asserts
that (`environment.json`, `forbidden: []`). The fake child prints only three names it may answer
for (`test/fake/agent.ts`, `LOGGED_ENV`), so a scrub is asserted by name, never by dumping values.

## What each scenario proves

| Scenario | Criteria |
| --- | --- |
| `01-02-policy-allow-deny` | an allowed edit is `allow_once` with no prompt; a denied edit is rejected, in a second location with its own policy |
| `03-04-ask-reply-reject` | `ask` publishes `permission.asked`; one API reply answers `allow_once`; a Reject answers `reject_once` |
| `05-06-scope-shell` | an `outside_directory` scope is asserted as `external_directory` before the edit; `bash` and `powershell` are `shell` |
| `07-parallel-asks` | two asks are pending together and are answered independently |
| `08-abort-while-asking` | an abort clears the request, a late reply is 404, and the fake receives `cancelled` |
| `10-teardown` | the fake child is gone after `session.deleted`, after a dispose (`location.reload`), and after only the server is killed (job kill-on-close) |
| `11-utility` | a title, generate and compaction request fail with the documented §3.3 error, and none reaches the fake |

## Reading the result

`evidence.json` is a list of criteria, each with `status`, `notes` (what was judged) and `evidence`
(the raw lines it was judged from: HTTP bodies, `permission.asked` events, fake-agent log entries and
PIDs). Per scenario the directory also holds `script.json` (the fixture), `agent.log.jsonl` (the fake
agent's own log), `events.json` (the host's event stream), `server.log` (the host's stdout/stderr),
`processes.json` and the host's own log under `xdg/data/opencode/log/`.

The harness refuses to run a scenario whose environment contains a forbidden name, and it kills only
the process tree it started (`taskkill /PID <launcher> /T /F`), then checks that the launcher, the
server and every fake child are gone.

## Isolation audit

Around the whole run the harness lists the owner's profile roots, twice with nothing of its own
running (a 20 s quiet baseline) and once after the run, and records the differences. The roots that
belong to the owner's live `serve --service` are listed for the record — that service keeps writing
its own database WAL, log and GUI state — while `~/.vibe` and `~/.t3/tools/mistral-vibe` are watched
for any change at all. It also records every `vibe-acp` process before and after, so a launch would be
visible as a new PID.
