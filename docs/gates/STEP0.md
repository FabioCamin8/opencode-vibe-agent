# Gate STEP0 — the packaged host, the approval relay (Phase D step 0)

Phase D step 0 of `docs/PLAN.md` with no Vibe, no model and no inference: the **installed** OpenCode
2.4.2 host (`<home>\.bun\bin\opencode.exe`) loading this plugin at commit `8ee14a0`, with
`test/fake/agent.ts` standing in for `vibe-acp` through the plugin's own `binary`/`args` options
(`binary` = the Bun executable, `args` = the fixture). The host is driven only over its own HTTP API
(`/api/session`, `/api/event`, `/api/session/:id/permission/:requestId/reply`,
`POST /api/session/:id/interrupt`, `POST /api/location/reload`).

Harness: `poc/step0/run.ts`, with `poc/step0/lib/{env,server,audit}.ts` and `poc/step0/README.md`.
Seven scenario groups, one host per group, one profile per scenario.

```sh
bun poc/step0/run.ts          # about 2.5 min, 11/11 criteria PASS and the harness check PASS
```

## Isolation

The isolated environment is built from an allow-list (`poc/step0/lib/env.ts`), so a variable the
owner's shell exported cannot arrive by inheritance. The names it carries (43, `environment.json`):

```
ALLUSERSPROFILE COMMONPROGRAMFILES COMMONPROGRAMW6432 COMPUTERNAME COMSPEC HOME HOMEDRIVE
HOMEPATH LOGONSERVER NO_COLOR NUMBER_OF_PROCESSORS OPENCODE_CLIENT OPENCODE_CONFIG_CONTENT
OPENCODE_CONFIG_PROJECT_DISABLE OPENCODE_DISABLE_MODELS_FETCH OPENCODE_PASSWORD
OPENCODE_TEST_HOME OS PATH PATHEXT PROCESSOR_* PROGRAMDATA PROGRAMFILES PROGRAMFILES(X86)
PROGRAMW6432 PUBLIC SESSIONNAME SYSTEMDRIVE SYSTEMROOT TEMP TMP TMPDIR USERDOMAIN USERNAME
USERPROFILE WINDIR XDG_{CONFIG,DATA,CACHE,STATE}_HOME
```

- `environment.json`: `"forbidden": []` — no `MISTRAL_*`, `OPENAI_*`, `ANTHROPIC_*`, `*_API_KEY` or
  `*_TOKEN` name in the child environment. The check runs again before every scenario and refuses to
  start one that fails it.
- Each scenario's whole profile is under `<run>/<scenario>/`: `HOME`/`USERPROFILE`/`OPENCODE_TEST_HOME`
  → `home`, `TEMP`/`TMP`/`TMPDIR` → `tmp`, the four XDG roots → `xdg/*` (OpenCode's own roots:
  `packages/util/src/global-roots.ts`, `Global.layerWith`, `OPENCODE_CONFIG_DIR`,
  `OPENCODE_CONFIG_CONTENT`). Every one of the ten path variables was checked to start with the run
  directory: `environment paths outside the run directory: [] (10 checked)`.
- The host wrote its own profile, not the owner's: under `<run>/<scenario>/xdg/data/opencode/` it
  created `opencode.db` (4 096 B), `opencode.db-shm` (32 768 B), `opencode.db-wal` (778 712 B) and
  `log/`, and its log records the plugin loading from this repository:
  `msg="loading plugin" id=<repo> entrypoint=file:///<repo>/src/plugin.ts`.
- The fake agent's own record of the child environment (named variables only, never values):
  `{"MISTRAL_API_KEY":null,"VIBE_HOME":null,"PATH":"set"}`.
- No `vibe-acp` was launched. The two `vibe-acp.exe` processes on this machine before the run
  (`34056`, `59680`, children of the owner's own `serve --service`) are the same two after it:
  `new: []`.
- The owner's profile was listed twice with nothing of this run active (a 20 s quiet baseline) and
  once after the run. `~/.vibe` and `~/.t3/tools/mistral-vibe` — the roots this gate would write into
  if the isolation failed and that no other writer touches — are unchanged at every depth:
  `no watched owner path changed`. The remaining four roots are listed for the record; they belong to
  the owner's **live** service, which writes them while this gate runs, so a timed comparison there is
  both noisy and unattributable, and the evidence for those is the construction above instead. This
  run's diff:

  | Root | Change | Writer |
  | --- | --- | --- |
  | `~/.local/state/opencode` | `opencode-quota-gui/`, `…/anthropic-oauth-throttle.json`, `…/usage-history.sqlite-wal` | the owner's GUI plugin's own state (`~/.local/share/opencode` was unchanged in this pass) |

  The measurement cannot be cleaner than this on a machine where the owner's service is running, so
  the attribution is by construction as well as by listing: no environment variable in this run names
  any of those paths, and the run's database and log are its own (above). Other passes of the same
  harness saw the owner's `opencode.db-wal` and their scheduled `clean-opencode-staging.ps1` log
  (`~/.config/opencode/staging-cleanup.log`, a line every 30 minutes) change in the same window; the
  owner's own server log grew 31 526 507 → 31 527 315 bytes during this one. The comparison is in
  `audit.json`.

- Processes: every scenario ends by killing only the tree it started
  (`taskkill /PID <launcher> /T /F`), then checking the launcher, the server and every fake child:
  `survivors: []` in all seven groups.

## Results

| # | Criterion | Result |
| --- | --- | --- |
| 1 | edit allowed by an OpenCode rule → `allow_once`, no prompt | **PASS** |
| 2 | edit denied by an OpenCode rule → reject, no prompt | **PASS** |
| 3 | edit under `ask` → `permission.asked`, one API reply → `allow_once` | **PASS** |
| 4 | user Reject through the API → reject reaches the fake | **PASS** |
| 5 | outside-directory scope → `external_directory` evaluated before the action | **PASS** |
| 6 | `bash` and `powershell` → action `shell` | **PASS** |
| 7 | two parallel asks: both pending, independently answerable | **PASS** |
| 8 | abort while asking: request cleared, late reply grants nothing, fake gets `cancelled` | **PASS** |
| 9 | no approval saved; no grant option ever sent to the fake | **PASS** |
| 10 | fake child and its job gone after session deletion and after the server stops | **PASS** |
| 11 | a title/compaction request reaching the provider fails with the documented error | **PASS** |

Two behaviours worth the owner's attention were recorded while passing; see **Findings**.

## Evidence

Paths are abbreviated: `<repo>` = the checkout, `<run>` = `poc/step0/run-2026-11-29T01-31-11-325Z`.
Everything below is quoted from `evidence.json`,
`agent.log.jsonl`, `events.json` or the host's own log in that run.

### 1. An allowed edit is `allow_once`, with no prompt

Two locations with distinct policies in one host. Rules on the first session
(`GET /api/session/:id`): location `<run>/01-02-policy-allow-deny/workspace`,
`[{"action":"edit","resource":"*","effect":"allow"}]`.

```
asked events for the session: []
fake: {"ev":"permission-answer","id":"c1","answer":{"outcome":{"outcome":"selected","optionId":"allow_once"}}}
```

### 2. A denied edit is rejected, with no prompt

Second location `<run>/01-02-policy-allow-deny/outside`,
`[{"action":"edit","resource":"*","effect":"deny"}]`.

```
asked events for the session: []
fake: {"ev":"permission-answer","id":"c1","answer":{"outcome":{"outcome":"selected","optionId":"reject_once"}}}
```

### 3. `ask` publishes a request, and one reply answers it

```
permission.asked {"id":"per_…","sessionID":"ses_…","action":"edit",
                  "resources":["notes.txt"],"metadata":{"provider":"vibe-agent","tool":"write_file"}}
pending list: [ the same request ]
POST /api/session/<id>/permission/<requestId>/reply {"decision":"once"} → 204
fake: {"ev":"permission-answer","id":"c1","answer":{"outcome":{"outcome":"selected","optionId":"allow_once"}}}
```

### 4. A Reject reaches the fake as `reject_once`

```
POST …/reply {"decision":"reject"} → 204
fake: {"ev":"permission-answer","id":"c1","answer":{"outcome":{"outcome":"selected","optionId":"reject_once"}}}
fake: {"ev":"cancel"}                                    (a plain rejection fences the step, §3.5)
terminal: session.execution.failed {"error":{"type":"provider.invalid-output",
          "message":"The provider response ended with an unknown finish reason."}}
```

### 5. `outside_directory` is asserted before the action

Fixture: a `write_file` to `/elsewhere/target.txt` plus a grant option carrying
`scope: outside_directory` (`invocation_pattern: /elsewhere/target.txt`), as Vibe serialises it.

```
permission.asked {"id":"per_…","action":"external_directory","resources":["/elsewhere/*"],
                  "metadata":{"provider":"vibe-agent","tool":"write_file"}}
reply 204 → fake: {"outcome":{"outcome":"selected","optionId":"allow_once"}}
edit asks: []          (the edit itself was allowed by policy and never asked again)
```

### 6. Both shell names relay as `shell`

```
bash       → {"action":"shell","resources":["echo step0"],"metadata":{"tool":"bash"}}        → allow_once
powershell → {"action":"shell","resources":["Get-ChildItem"],"metadata":{"tool":"powershell"}} → allow_once
```

### 7. Two parallel asks, answered independently

```
pending list: [{"id":"per_…a","resources":["one.txt"]}, {"id":"per_…b","resources":["two.txt"]}]
reply once to the first  → pending after it: [{"id":"per_…b","resources":["two.txt"]}]
                         → fake: c1 allow_once
reply reject to the second → fake: c2 reject_once
```

### 8. Abort while asking

```
permission.asked {"id":"per_…","action":"edit","resources":["notes.txt"],…}
POST /api/session/<id>/interrupt → 200 {"interrupted":true}
pending after abort: []
fake: {"ev":"permission-answer","answer":{"outcome":{"outcome":"cancelled"}}}
permission.replied events: []
terminal: session.execution.interrupted {"reason":"user"}
late POST …/reply {"decision":"once"} → 404; pending after the late reply: []
```

A late reply grants nothing because there is nothing left to answer.

**Terminal-event observation.** No per-request terminal event is published when an ask is interrupted:
the host removes the request from the pending list (`assert`'s finalizer) but does not emit
`permission.replied`: the only writers of that event are `reply` and the service's `close`
(`core/src/permission.ts:163-176, 344-352`), and an interrupted `assert` runs only its
`pending.delete` finalizer (`core/src/permission.ts:309-313`). The packaged app dismisses the card
by re-reading the session's pending list — `data.session.permission.sync(sessionID)` in
`app/src/session/requests/model.ts:51-80`, and the dock treats `permission.replied` only as the
"resolved elsewhere" signal — so the dismiss works, but a UI that waited for a per-request event would
wait forever. The session's `session.execution.interrupted` is the event a client can key on.

### 9. Nothing is saved and no grant option is used

The fake offers exactly Vibe's set on every ask: `allow_once`, `allow_always`,
`allow_always_permanent` (with `required_permissions`), `reject_once` (`test/fake/agent.ts`).

```
options selected for the fake: ["allow_once","reject_once","cancelled"]   (10 answers, 1 cancelled)
GET /api/permission/saved, before and after each of the 7 scenarios: []
changed snapshots: 0
```

### 10. The child and its job are gone on every terminal path

```
session delete 204            ; child 11500 gone: true      (session.deleted → stop)
location.reload 204           ; child 13936 gone: true      (dispose → sessions.dispose)
real server 43696; child 34240; kill -F only the server   ; child 34240 gone: true  (kill-on-close)
```

Only the server process was killed in the third case, so the Windows Job Object
(`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, `src/runtime/job.ts`) was the only thing that could take the
child with it. The job itself is not observable from outside; an empty job is read from its only
member being gone. Every scenario's `processes.json` ends `survivors: []`.

### 11. Utility requests fail with the documented error

A session with no title, one primary turn, then the three utility triggers:

```
POST /api/session/:id/generate → 503
{"_tag":"ServiceUnavailableError",
 "message":"vibe-agent: a generate request is not served by Vibe. Vibe keeps its own title and
  compaction, and a second Vibe session is still an agent session. Point the model of the caller in
  your OpenCode configuration; nothing was sent to Vibe.","service":"session generation"}

POST /api/session/:id/compact → 200, then
session.compaction.failed {"error":{"type":"provider.unknown",
  "message":"vibe-agent: a compaction request is not served by Vibe. …"}}

PATCH /api/session/:id {"title":""} → 204; title after: undefined
prompts that reached the fake: 1          (the primary turn only)
```

The title request failed the same way and is swallowed by the host's title service
(`core/src/session/title.ts:98-103`), so the session stays untitled; nothing reached the fake for any
of the three, which is the `nothing was sent to Vibe` half of the message.

## Findings

Both are recorded, not fixed: this gate changes no production code.

1. **A user Reject is reported as a provider failure.** After a Reject the turn ends as
   `session.execution.failed` with `provider.invalid-output` — *"The provider response ended with an
   unknown finish reason."* The plugin closes a fenced turn with `finish` reason `other`
   (`src/acp/sessions.ts:791-795` → `src/model/convert.ts:200-209`), and the host maps
   `unified: "other"` to `unknown` (`core/src/aisdk.ts:896`) and then to
   `InvalidProviderOutputError` (`core/src/session/runner/step.ts:212-222`). A UI therefore shows an
   error for a decision the user just made. A one-line production change would be to finish that path
   with `unified: "stop"` and `raw: "cancelled"`/`"rejected"`; whether the owner wants a distinct
   error instead is their call.
2. **No per-request event on abort** (criterion 8 above). The request is gone from the list and a
   late reply is a 404, which is the safety property; the UI dismissal is a list re-read, not an
   event. If the owner wants a typed signal, `permission.replied` is the host's own event and the
   plugin cannot emit it — the request lives in the host's registry, so this is a host limitation,
   not a plugin defect.

## Scope of this evidence

The gate drives the host headlessly, so "no prompt" is asserted from the absence of a
`permission.asked` event and of any pending request for that session, not from a screen. Not covered:
the console/TUI prompt itself; the `vibe` generic action, `grep`, `read`, `webfetch`, `websearch`,
`process.start`, the missing-resource refusal and the identity/allowance checks, all of which the
deterministic suite already exercises (`test/permission.test.ts`, `test/sessions.test.ts`); an OMO
agent's own rules — the two policies above are session rules on two locations, which is the same
`PermissionPolicy` chain agent rules are evaluated in, but the agent-rule path itself is not re-run
here; saved-approval reuse; and anything with real Vibe, which is Phase D steps 1–10. Windows only,
because the containment and kill-on-close evidence are Windows specific.
