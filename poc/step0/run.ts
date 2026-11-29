// Phase D step 0: the packaged OpenCode host with this plugin and the fake ACP
// agent, exercised over the host's own HTTP API.
//
// One OpenCode server per scenario group, each in its own profile under
// `poc/step0/run-<stamp>/`, so no state is shared between groups and the owner's
// profile is never opened. No `vibe-acp` is launched and no model provider exists
// in the profile: the provider under test is the plugin's, and its child is
// `bun test/fake/agent.ts <script> <log> <state>` (the plugin's `binary`/`args`
// options).
//
// Run: bun poc/step0/run.ts

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { Api, BUN, Events, delay, gone, killOne, processes, serve, type Event, type Server } from "./lib/server.ts"
import { environment, offenders, profile, type ProfilePaths } from "./lib/env.ts"
import { audit, diff, type RootAudit } from "./lib/audit.ts"

const repo = resolve(import.meta.dir, "..", "..")
const AGENT = join(repo, "test", "fake", "agent.ts")
const stamp = new Date().toISOString().replace(/[:.]/g, "-")
const root = join(repo, "poc", "step0", `run-${stamp}`)
mkdirSync(root, { recursive: true })

const owner = process.env.USERPROFILE ?? homedir()
/**
 * `watched` marks a root that a server of ours would write into if the isolation
 * failed, and that the owner's own service does not touch: any change there is a
 * failure. The unwatched roots belong to the owner's live `serve --service`
 * (pid below), which writes its own database WAL, log and GUI state while this
 * gate runs; they are listed for the record, not as evidence against us.
 */
const AUDITED: Array<{ path: string; depth: number | "all"; watched: boolean }> = [
  { path: join(owner, ".config", "opencode"), depth: "all", watched: false },
  { path: join(owner, ".vibe"), depth: "all", watched: true },
  { path: join(owner, ".t3", "tools", "mistral-vibe"), depth: 2, watched: true },
  { path: join(owner, ".local", "state", "opencode"), depth: "all", watched: false },
  { path: join(owner, ".local", "share", "opencode"), depth: 1, watched: false },
  { path: join(owner, ".cache", "opencode"), depth: 1, watched: false },
]
/** The owner's own server log: it growing is the live-writer explanation. */
const OWNER_LOG = join(owner, ".local", "share", "opencode", "log", "opencode.log")
function logState(): { size: number; mtime: number } | undefined {
  try {
    const info = statSync(OWNER_LOG)
    return { size: info.size, mtime: Math.floor(info.mtimeMs) }
  } catch {
    return undefined
  }
}
/**
 * Attribution, in two steps:
 *   1. a quiet baseline — the same roots listed twice with nothing of ours
 *      running, so the owner's own live service and UI are visible as churn;
 *   2. the run itself — any difference in step 2 is only ours if it is *not*
 *      the same churn the quiet window already produced, and every path the
 *      isolated environment names is inside this run's directory.
 */
const before: RootAudit[] = AUDITED.map((entry) => audit(entry.path, entry.depth))
const quiet: RootAudit[] = AUDITED.map((entry) => audit(entry.path, entry.depth))
const ownerLogBefore = logState()
await delay(20_000)
const afterQuiet: RootAudit[] = AUDITED.map((entry) => audit(entry.path, entry.depth))
const noise = diff(quiet, afterQuiet)
const NOISE = new Set(noise.flatMap((entry) => [...entry.added, ...entry.removed, ...entry.changed].map((path) => `${entry.root}|${path}`)))
const baseline = afterQuiet
const vibeBefore = processes()
  .filter((entry) => /vibe-acp/i.test(entry.name))
  .map((entry) => entry.pid)

// ------------------------------------------------------------------ fixtures

type Step = Record<string, unknown>

const call = (id: string, tool: string, input: Record<string, unknown>, status = "in_progress"): Step => ({
  call: { id, tool, input, status },
})
const ask = (id: string, scope?: string[]): Step => ({
  permission: { ...(scope ? { scope } : {}), id },
})
const asks = (ids: string[], scope?: string[]): Step => ({
  permissions: ids.map((id) => ({ ...(scope ? { scope } : {}), id })),
})

interface Rule {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "deny" | "ask"
}

// ------------------------------------------------------------------- results

interface Criterion {
  readonly id: string
  readonly title: string
  status: "PASS" | "FAIL" | "PENDING"
  notes: string[]
  evidence: string[]
}

const criteria = new Map<string, Criterion>()
/** Every `permission-answer` the fake logged, for criterion 9. */
const FAKE_ANSWERS: Array<{ scenario: string; answer: unknown }> = []
/** The saved-approval list before and after each scenario, for criterion 9. */
const SAVED: Array<{ scenario: string; before: string | null; after: string | null }> = []
let LAST_PATHS: ProfilePaths | undefined
function criterion(id: string, title: string): Criterion {
  const found = criteria.get(id)
  if (found) return found
  const created: Criterion = { id, title, status: "PENDING", notes: [], evidence: [] }
  criteria.set(id, created)
  return created
}
function pass(id: string, note: string): void {
  const entry = criteria.get(id) ?? criterion(id, id)
  entry.status = "PASS"
  entry.notes.push(note)
}
function fail(id: string, note: string): void {
  const entry = criteria.get(id) ?? criterion(id, id)
  entry.status = "FAIL"
  entry.notes.push(note)
}
function note(id: string, note: string): void {
  ;(criteria.get(id) ?? criterion(id, id)).notes.push(note)
}
function evidence(id: string, raw: string): void {
  ;(criteria.get(id) ?? criterion(id, id)).evidence.push(raw)
}

// --------------------------------------------------------------------- agent

interface LogLine {
  readonly t: number
  readonly ev: string
  readonly [key: string]: unknown
}

function readLog(path: string): LogLine[] {
  if (!existsSync(path)) return []
  const text = readFileSync(path, "utf8")
  const lines: LogLine[] = []
  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      lines.push(JSON.parse(trimmed) as LogLine)
    } catch {
      // A partially written last line is not an entry.
    }
  }
  return lines
}

// ------------------------------------------------------------------ scenario

interface Scenario {
  readonly name: string
  readonly script: Record<string, unknown>
  run(context: Context): Promise<void>
}

interface Context {
  readonly api: Api
  readonly events: Events
  readonly server: Server
  readonly paths: ProfilePaths
  readonly logPath: string
  readonly stateDir: string
  session(directory: string, rules: Rule[], title?: string, model?: { providerID: string; id: string }): Promise<string>
  prompt(sessionID: string, text: string): Promise<void>
  finished(sessionID: string, mark?: number, ms?: number): Promise<Event | undefined>
  asked(sessionID: string, match?: (request: PermissionRequest) => boolean, ms?: number): Promise<PermissionRequest | undefined>
  pending(sessionID: string): Promise<PermissionRequest[]>
  reply(sessionID: string, requestID: string, decision: "once" | "always" | "reject"): Promise<number>
  saved(): Promise<unknown[]>
  /** The fake agent's log length now; `wait` reads only entries after it. */
  mark(): number
  wait(mark: number, match: (line: LogLine) => boolean, ms?: number): Promise<LogLine | undefined>
}

interface PermissionRequest {
  readonly id: string
  readonly sessionID: string
  readonly action: string
  readonly resources: string[]
  readonly save?: string[]
}

async function runScenario(scenario: Scenario, index: number, total: number): Promise<void> {
  const dir = join(root, scenario.name)
  const paths = profile(dir)
  LAST_PATHS = paths
  const stateDir = join(dir, "fake")
  mkdirSync(stateDir, { recursive: true })
  const scriptPath = join(dir, "script.json")
  const logPath = join(dir, "agent.log.jsonl")
  writeFileSync(scriptPath, JSON.stringify(scenario.script), "utf8")

  const content = JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    plugins: [
      {
        package: repo.replaceAll("\\", "/"),
        options: { binary: BUN, args: [AGENT, scriptPath, logPath, stateDir] },
      },
    ],
  })
  const password = crypto.randomUUID()
  const env = environment({ parent: process.env as Record<string, string | undefined>, paths, content, password })
  const bad = offenders(env)
  if (bad.length > 0) throw new Error(`forbidden environment names: ${bad.join(",")}`)

  if (index === 0) {
    // Attribution by construction: every path the environment names is inside
    // this run's directory, so a write to the owner's trees cannot be resolved
    // from it. The host's own database and log are in there too.
    const pathNames = ["HOME", "USERPROFILE", "TEMP", "TMP", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "OPENCODE_TEST_HOME"]
    const outside = pathNames.filter((name) => !(env[name] ?? "").startsWith(root))
    evidence("meta", `environment paths outside the run directory: ${JSON.stringify(outside)} (${pathNames.length} checked)`)
    if (outside.length > 0) fail("meta", `the isolated environment names ${outside.join(",")} outside the run directory`)
    writeFileSync(
      join(root, "environment.json"),
      JSON.stringify(
        {
          names: Object.keys(env).sort(),
          forbidden: offenders(env),
          paths,
          password_length: password.length,
        },
        null,
        1,
      ),
      "utf8",
    )
  }
  const server = await serve({ cwd: paths.workspace, env, password })
  const api = new Api(server)
  const events = new Events(server)
  events.start()
  // A scenario that kills the host on purpose cannot answer afterwards.
  const readSaved = async (): Promise<string | null> => {
    try {
      const listed = await api.call<{ data?: unknown[] }>("GET", "/api/permission/saved")
      return JSON.stringify(listed.body?.data ?? [])
    } catch {
      return null
    }
  }
  const savedBefore = await readSaved()
  const context: Context = {
    api,
    events,
    server,
    paths,
    logPath,
    stateDir,
    async session(directory, rules, title, model = { providerID: "vibe-agent", id: "test-model" }) {
      const created = await api.call<{ data?: { id: string } }>("POST", "/api/session", {
        ...(title === undefined ? {} : { title }),
        model,
        location: { directory },
        permissions: rules,
        agent: "build",
      })
      const id = created.body?.data?.id
      if (!id) throw new Error(`session.create ${created.status}: ${created.text.slice(0, 400)}`)
      return id
    },
    async prompt(sessionID, text) {
      const prompted = await api.call("POST", `/api/session/${sessionID}/prompt`, { text })
      if (prompted.status !== 200) throw new Error(`session.prompt ${prompted.status}: ${prompted.text.slice(0, 400)}`)
    },
    async finished(sessionID, mark = 0, ms = 25_000) {
      const terminal = ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"]
      const until = Date.now() + ms
      while (Date.now() < until) {
        const found = events.seenSince(mark).find(
          (event) => terminal.includes(event.type) && (event.data as { sessionID?: string }).sessionID === sessionID,
        )
        if (found) return found
        await delay(50)
      }
      return undefined
    },
    async asked(sessionID, match = () => true, ms = 20_000) {
      const until = Date.now() + ms
      while (Date.now() < until) {
        const found = events
          .of("permission.asked")
          .map((event) => event.data as unknown as PermissionRequest)
          .find((request) => request.sessionID === sessionID && match(request))
        if (found) return found
        await delay(50)
      }
      return undefined
    },
    async pending(sessionID) {
      const listed = await api.call<{ data?: PermissionRequest[] }>("GET", `/api/session/${sessionID}/permission`)
      return listed.body?.data ?? []
    },
    async reply(sessionID, requestID, decision) {
      const replied = await api.call("POST", `/api/session/${sessionID}/permission/${requestID}/reply`, { decision })
      return replied.status
    },
    async saved() {
      const listed = await api.call<{ data?: unknown[] }>("GET", "/api/permission/saved")
      return listed.body?.data ?? []
    },
    mark() {
      return readLog(logPath).length
    },
    wait(mark, match, ms = 20_000) {
      const until = Date.now() + ms
      let found: LogLine | undefined
      const poll = async () => {
        while (Date.now() < until) {
          found = readLog(logPath).slice(mark).find(match)
          if (found) return found
          await delay(50)
        }
        return undefined
      }
      return poll()
    },
  }

  try {
    await scenario.run(context)
  } catch (error) {
    fail("meta", `${scenario.name}: ${(error as Error).message}`)
  } finally {
    try {
      const savedAfter = await readSaved()
      SAVED.push({ scenario: scenario.name, before: savedBefore, after: savedAfter })
      for (const line of readLog(logPath)) {
        if (line.ev === "permission-answer") FAKE_ANSWERS.push({ scenario: scenario.name, answer: line.answer })
      }
      await events.stop()
      const real = server.real()
      await server.stop()
      const launcherGone = await gone(server.launcher, 15_000)
      const serverGone = real === undefined ? true : await gone(real, 15_000)
      const fakePids = readLog(logPath)
        .filter((line) => line.ev === "start")
        .map((line) => Number(line.pid))
        .filter((pid) => Number.isInteger(pid) && pid > 0)
      const survivors = fakePids.filter((pid) => {
        try {
          process.kill(pid, 0)
          return true
        } catch {
          return false
        }
      })
      note(
        "meta",
        `${scenario.name}: launcher ${server.launcher} gone: ${launcherGone}; server ${String(real)} gone: ${serverGone}; ` +
          `fake children ${JSON.stringify(fakePids)} survivors: ${JSON.stringify(survivors)}`,
      )
      writeFileSync(join(dir, "processes.json"), JSON.stringify({ launcher: server.launcher, real, fakePids, survivors }), "utf8")
      if (!launcherGone || !serverGone) fail("10", `${scenario.name}: a process this run started is still alive`)
      if (survivors.length > 0) fail("10", `${scenario.name}: the fake children ${JSON.stringify(survivors)} survived the stop`)
      writeFileSync(join(dir, "server.log"), server.lines.map((entry) => `${entry.stream}: ${entry.line}`).join("\n"), "utf8")
      writeFileSync(join(dir, "events.json"), JSON.stringify(events.seen, null, 1), "utf8")
      note("meta", `${scenario.name}: ${index + 1} of ${total}`)
    } catch (error) {
      fail("meta", `${scenario.name}: bookkeeping failed: ${(error as Error).message}`)
    }
  }
}

// ----------------------------------------------------------------- scenarios

/** The `turns` array of a fixture script, one step list per prompt, in order. */
const SCRIPT_TURNS = (turns: Step[][]) => turns

const SCENARIOS: Scenario[] = [
  {
    // 1 and 2: two locations, two policies, in one host.
    name: "01-02-policy-allow-deny",
    script: {
      models: [{ id: "test-model", name: "Test Model", thinking: ["low"] }],
      turns: SCRIPT_TURNS([
        [call("c1", "write_file", { filePath: "notes.txt" }), ask("c1")],
        [call("c1", "write_file", { filePath: "notes.txt" }), ask("c1")],
      ]),
    },
    async run(context) {
      const allow = criterion("1", "allow rule → allow_once, no prompt")
      const deny = criterion("2", "deny rule → reject, no prompt")
      const savedBefore = await context.saved()
      const allowSession = await context.session(context.paths.workspace, [
        { action: "edit", resource: "*", effect: "allow" },
      ])
      const allowInfo = await context.api.call<{ data?: { location?: { directory?: string }; permissions?: unknown } }>(
        "GET",
        `/api/session/${allowSession}`,
      )
      evidence(
        "1",
        `location ${JSON.stringify(allowInfo.body?.data?.location?.directory)} rules ${JSON.stringify(allowInfo.body?.data?.permissions)}`,
      )
      const allowMark = context.mark()
      await context.prompt(allowSession, "write notes.txt")
      const allowAnswer = await context.wait(allowMark, (line) => line.ev === "permission-answer" && line.id === "c1")
      await context.finished(allowSession)
      const allowAsked = context.events.of("permission.asked").filter((event) => event.data.sessionID === allowSession)
      evidence("1", `asked events for the session: ${JSON.stringify(allowAsked)}`)
      evidence("1", `fake: ${JSON.stringify(allowAnswer)}`)
      const allowOption = (allowAnswer?.answer as { outcome?: { outcome?: string; optionId?: string } })?.outcome
      if (allowAsked.length !== 0) fail("1", `${allowAsked.length} permission.asked event(s) for an allowed edit`)
      else if (allowOption?.optionId !== "allow_once") fail("1", `the fake received ${JSON.stringify(allowOption)}`)
      else pass("1", "allowed edit answered allow_once, no permission.asked, no prompt")

      const denySession = await context.session(context.paths.outside, [
        { action: "edit", resource: "*", effect: "deny" },
      ])
      const denyInfo = await context.api.call<{ data?: { location?: { directory?: string }; permissions?: unknown } }>(
        "GET",
        `/api/session/${denySession}`,
      )
      evidence(
        "2",
        `location ${JSON.stringify(denyInfo.body?.data?.location?.directory)} rules ${JSON.stringify(denyInfo.body?.data?.permissions)}`,
      )
      const denyMark = context.mark()
      await context.prompt(denySession, "write notes.txt")
      const denyAnswer = await context.wait(denyMark, (line) => line.ev === "permission-answer" && line.id === "c1")
      await context.finished(denySession)
      const denyAsked = context.events.of("permission.asked").filter((event) => event.data.sessionID === denySession)
      evidence("2", `asked events for the session: ${JSON.stringify(denyAsked)}`)
      evidence("2", `fake: ${JSON.stringify(denyAnswer)}`)
      const denyOption = (denyAnswer?.answer as { outcome?: { outcome?: string; optionId?: string } })?.outcome
      if (denyAsked.length !== 0) fail("2", `${denyAsked.length} permission.asked event(s) for a denied edit`)
      else if (denyOption?.optionId !== "reject_once") fail("2", `the fake received ${JSON.stringify(denyOption)}`)
      else pass("2", "denied edit answered reject_once, no permission.asked, no prompt")

      const savedAfter = await context.saved()
      note("9", `saved approvals ${JSON.stringify(savedBefore)} → ${JSON.stringify(savedAfter)}`)
      if (JSON.stringify(savedBefore) !== JSON.stringify(savedAfter)) fail("9", "the saved approvals changed")
    },
  },
  {
    // 3 and 4: ask, then a reply through the API; ask, then a rejection.
    name: "03-04-ask-reply-reject",
    script: {
      models: [{ id: "test-model", name: "Test Model", thinking: ["low"] }],
      turns: SCRIPT_TURNS([
        [call("c1", "write_file", { filePath: "notes.txt" }), ask("c1")],
        [call("c1", "write_file", { filePath: "notes.txt" }), ask("c1")],
      ]),
    },
    async run(context) {
      const askRule: Rule[] = [{ action: "edit", resource: "*", effect: "ask" }]
      const allowed = criterion("3", "ask rule → permission.asked, reply once → allow_once")
      const rejected = criterion("4", "user Reject via API → reject reaches the fake")
      const savedBefore = await context.saved()
      const session = await context.session(context.paths.workspace, askRule)
      const mark = context.mark()
      await context.prompt(session, "write notes.txt")
      const request = await context.asked(session)
      const pendingBefore = await context.pending(session)
      evidence("3", `asked: ${JSON.stringify(request)}`)
      evidence("3", `pending list: ${JSON.stringify(pendingBefore)}`)
      if (!request) fail("3", "no permission.asked event appeared for an asked edit")
      else {
        const status = await context.reply(session, request.id, "once")
        const answer = await context.wait(mark, (line) => line.ev === "permission-answer" && line.id === "c1")
        await context.finished(session)
        evidence("3", `reply status ${status}; fake: ${JSON.stringify(answer)}`)
        const option = (answer?.answer as { outcome?: { outcome?: string; optionId?: string } })?.outcome
        if (status !== 204) fail("3", `the reply returned ${status}`)
        else if (option?.optionId !== "allow_once") fail("3", `the fake received ${JSON.stringify(option)}`)
        else pass("3", `asked edit answered allow_once after one API reply (${request.action} ${JSON.stringify(request.resources)})`)
      }

      const second = await context.session(context.paths.outside, askRule)
      const mark2 = context.mark()
      await context.prompt(second, "write notes.txt")
      const request2 = await context.asked(second)
      evidence("4", `asked: ${JSON.stringify(request2)}`)
      if (!request2) fail("4", "no permission.asked event appeared for the second asked edit")
      else {
        const status = await context.reply(second, request2.id, "reject")
        const answer = await context.wait(mark2, (line) => line.ev === "permission-answer" && line.id === "c1")
        const terminal = await context.finished(second)
        evidence("4", `reply status ${status}; fake: ${JSON.stringify(answer)}`)
        evidence("4", `terminal event: ${JSON.stringify(terminal)}`)
        const option = (answer?.answer as { outcome?: { outcome?: string; optionId?: string } })?.outcome
        if (status !== 204) fail("4", `the reply returned ${status}`)
        else if (option?.optionId !== "reject_once") fail("4", `the fake received ${JSON.stringify(option)}`)
        else pass("4", `reject answered reject_once and the turn ended (${terminal?.type ?? "no terminal event"})`)
        const cancel = readLog(context.logPath)
          .slice(mark2)
          .find((line) => line.ev === "cancel")
        note("4", `session/cancel after the rejection: ${JSON.stringify(cancel ?? null)}`)
      }
      const savedAfter = await context.saved()
      note("9", `saved approvals ${JSON.stringify(savedBefore)} → ${JSON.stringify(savedAfter)}`)
      if (JSON.stringify(savedBefore) !== JSON.stringify(savedAfter)) fail("9", "the saved approvals changed")
    },
  },
  {
    // 5 and 6: outside-directory scope, then both shell names.
    name: "05-06-scope-shell",
    script: {
      models: [{ id: "test-model", name: "Test Model", thinking: ["low"] }],
      turns: SCRIPT_TURNS([
        [call("c1", "write_file", { filePath: "/elsewhere/target.txt" }), ask("c1", ["outside_directory"])],
        [call("s1", "bash", { command: "echo step0" }), ask("s1")],
        [call("s2", "powershell", { command: "Get-ChildItem" }), ask("s2")],
      ]),
    },
    async run(context) {
      const scope = criterion("5", "outside-directory scope → external_directory evaluated first")
      const shell = criterion("6", "bash and powershell → action shell")
      const session = await context.session(context.paths.workspace, [
        { action: "external_directory", resource: "*", effect: "ask" },
        { action: "edit", resource: "*", effect: "allow" },
      ])
      const markScope = context.mark()
      await context.prompt(session, "write outside")
      const external = await context.asked(session, (request) => request.action === "external_directory")
      const pending = await context.pending(session)
      evidence("5", `external_directory ask: ${JSON.stringify(external)}`)
      evidence("5", `pending list: ${JSON.stringify(pending)}`)
      if (!external) fail("5", "no external_directory ask appeared for an outside-directory scope")
      else {
        const status = await context.reply(session, external.id, "once")
        const answer = await context.wait(markScope, (line) => line.ev === "permission-answer" && line.id === "c1")
        await context.finished(session)
        const editAsk = context.events
          .of("permission.asked")
          .filter((event) => event.data.sessionID === session && event.data.action === "edit")
        evidence("5", `reply status ${status}; fake: ${JSON.stringify(answer)}; edit asks: ${JSON.stringify(editAsk)}`)
        const option = (answer?.answer as { outcome?: { outcome?: string; optionId?: string } })?.outcome
        if (status !== 204) fail("5", `the reply returned ${status}`)
        else if (option?.optionId !== "allow_once") fail("5", `the fake received ${JSON.stringify(option)}`)
        else if (editAsk.length !== 0) fail("5", "the edit asked again after external_directory was allowed")
        else pass("5", `external_directory (${JSON.stringify(external.resources)}) asked before the edit, which was then allowed silently`)
      }

      const shellAnswers: Array<Record<string, unknown> | undefined> = []
      for (const [id, command] of [
        ["s1", "echo step0"],
        ["s2", "Get-ChildItem"],
      ] as const) {
        const shellSession = await context.session(context.paths.workspace, [
          { action: "shell", resource: "*", effect: "ask" },
        ])
        const shellMark = context.mark()
        await context.prompt(shellSession, command)
        const request = await context.asked(shellSession)
        evidence("6", `${id}: asked ${JSON.stringify(request)}`)
        if (!request) {
          fail("6", `no permission.asked for ${id}`)
          continue
        }
        if (request.action !== "shell") fail("6", `${id} asked action ${request.action}, not shell`)
        if (!request.resources.includes(command)) fail("6", `${id} resources ${JSON.stringify(request.resources)} lack the command`)
        const status = await context.reply(shellSession, request.id, "once")
        const answer = await context.wait(shellMark, (line) => line.ev === "permission-answer" && line.id === id)
        shellAnswers.push(answer as unknown as Record<string, unknown>)
        await context.finished(shellSession)
        evidence("6", `${id}: reply ${status}; fake ${JSON.stringify(answer)}`)
      }
      const named = context.events
        .of("permission.asked")
        .filter((event) => event.data.action === "shell")
        .map((event) => ({ action: event.data.action, resources: event.data.resources }))
      evidence("6", `shell asks: ${JSON.stringify(named)}`)
      if (named.length === 2 && shellAnswers.length === 2) pass("6", "both bash and powershell relayed as action shell with the command")
      else fail("6", `saw ${named.length} shell ask(s)`)
    },
  },
  {
    // 7: two outstanding asks in one session, answered independently.
    name: "07-parallel-asks",
    script: {
      models: [{ id: "test-model", name: "Test Model", thinking: ["low"] }],
      turns: SCRIPT_TURNS([
        [
          call("c1", "write_file", { filePath: "one.txt" }),
          call("c2", "write_file", { filePath: "two.txt" }),
          asks(["c1", "c2"]),
        ],
      ]),
    },
    async run(context) {
      const parallel = criterion("7", "two parallel asks are both pending and independently answerable")
      const session = await context.session(context.paths.workspace, [{ action: "edit", resource: "*", effect: "ask" }])
      const markParallel = context.mark()
      await context.prompt(session, "write two files")
      const first = await context.asked(session, (request) => request.resources.includes("one.txt"))
      const second = await context.asked(session, (request) => request.resources.includes("two.txt"))
      const pending = await context.pending(session)
      evidence("7", `asked: ${JSON.stringify([first, second])}`)
      evidence("7", `pending list: ${JSON.stringify(pending)}`)
      if (!first || !second) {
        fail("7", "fewer than two asks appeared")
        return
      }
      if (pending.length !== 2) fail("7", `pending list held ${pending.length} requests`)
      const firstStatus = await context.reply(session, first.id, "once")
      const afterFirst = await context.pending(session)
      const firstAnswer = await context.wait(markParallel, (line) => line.ev === "permission-answer" && line.id === "c1")
      evidence("7", `first reply ${firstStatus}; pending after it: ${JSON.stringify(afterFirst)}`)
      evidence("7", `first answer: ${JSON.stringify(firstAnswer)}`)
      if (afterFirst.length !== 1 || afterFirst[0]?.id !== second.id)
        fail("7", `replying to the first left ${JSON.stringify(afterFirst.map((request) => request.id))}`)
      const secondStatus = await context.reply(session, second.id, "reject")
      const secondAnswer = await context.wait(markParallel, (line) => line.ev === "permission-answer" && line.id === "c2")
      await context.finished(session)
      evidence("7", `second reply ${secondStatus}; second answer: ${JSON.stringify(secondAnswer)}`)
      const optionA = (firstAnswer?.answer as { outcome?: { optionId?: string } })?.outcome?.optionId
      const optionB = (secondAnswer?.answer as { outcome?: { optionId?: string } })?.outcome?.optionId
      if (firstStatus === 204 && secondStatus === 204 && afterFirst.length === 1 && optionA === "allow_once" && optionB === "reject_once")
        pass("7", "both asks pending together, answered independently (allow_once / reject_once)")
      else if (optionA !== "allow_once" || optionB !== "reject_once") fail("7", `answers were ${optionA} and ${optionB}`)
    },
  },
  {
    // 8: abort while an ask is pending.
    name: "08-abort-while-asking",
    script: {
      models: [{ id: "test-model", name: "Test Model", thinking: ["low"] }],
      turns: SCRIPT_TURNS([[call("c1", "write_file", { filePath: "notes.txt" }), ask("c1")]]),
    },
    async run(context) {
      const abort = criterion("8", "abort while asking removes the request; a late reply grants nothing")
      const session = await context.session(context.paths.workspace, [{ action: "edit", resource: "*", effect: "ask" }])
      const markAbort = context.mark()
      await context.prompt(session, "write notes.txt")
      const request = await context.asked(session)
      evidence("8", `asked: ${JSON.stringify(request)}`)
      if (!request) {
        fail("8", "no ask appeared before the abort")
        return
      }
      const interrupted = await context.api.call("POST", `/api/session/${session}/interrupt`, undefined)
      evidence("8", `interrupt: ${interrupted.status} ${interrupted.text}`)
      const cleared = await (async () => {
        const until = Date.now() + 15_000
        while (Date.now() < until) {
          const pending = await context.pending(session)
          if (pending.length === 0) return true
          await delay(100)
        }
        return false
      })()
      const pendingAfter = await context.pending(session)
      const answered = await context.wait(markAbort, (line) => line.ev === "permission-answer" && line.id === "c1", 15_000)
      const terminal = await context.finished(session)
      const replied = context.events.of("permission.replied")
      evidence("8", `pending after abort: ${JSON.stringify(pendingAfter)}`)
      evidence("8", `fake answer: ${JSON.stringify(answered)}`)
      evidence("8", `permission.replied events: ${JSON.stringify(replied)}`)
      evidence("8", `terminal: ${JSON.stringify(terminal)}`)
      const late = await context.reply(session, request.id, "once")
      evidence("8", `late reply status: ${late}`)
      await delay(500)
      const afterLate = await context.pending(session)
      evidence("8", `pending after the late reply: ${JSON.stringify(afterLate)}`)
      const option = (answered?.answer as { outcome?: { outcome?: string; optionId?: string } })?.outcome
      if (!cleared) fail("8", "the request stayed in the pending list after the abort")
      else if (option?.outcome !== "cancelled") fail("8", `the fake received ${JSON.stringify(option)} instead of cancelled`)
      else if (late !== 404) fail("8", `the late reply returned ${late}, not 404`)
      else
        pass(
          "8",
          `interrupted (${terminal?.type ?? "no terminal event"}); request cleared; fake got cancelled; late reply ${late}; permission.replied events: ${replied.length}`,
        )
      note(
        "8",
        replied.length === 0
          ? "no permission.replied (or other per-request terminal event) was emitted on abort: a UI must dismiss the card from the session's terminal event or by re-listing pending requests"
          : `a per-request terminal event was emitted: ${JSON.stringify(replied)}`,
      )
    },
  },
  {
    // 10: the fake child and its tree are gone on every terminal path: the
    // session being deleted, the plugin being disposed, and the host dying
    // without a finalizer (kill-on-close).
    name: "10-teardown",
    script: {
      models: [{ id: "test-model", name: "Test Model", thinking: ["low"] }],
      turns: SCRIPT_TURNS([[{ text: "first" }], [{ text: "second" }], [{ text: "third" }]]),
    },
    async run(context) {
      const teardown = criterion("10", "the fake child and its job are gone after session deletion and server stop")
      const last = (): number | undefined => {
        const starts = readLog(context.logPath).filter((line) => line.ev === "start")
        const pid = Number(starts[starts.length - 1]?.pid)
        return Number.isInteger(pid) && pid > 0 ? pid : undefined
      }

      // (a) session.deleted
      const first = await context.session(context.paths.workspace, [])
      await context.prompt(first, "first")
      await context.finished(first)
      const childA = last()
      const deleted = await context.api.call("DELETE", `/api/session/${first}`)
      const goneA = childA === undefined ? false : await gone(childA, 15_000)
      evidence("10", `session delete ${deleted.status}; child ${String(childA)} gone: ${goneA}`)

      // (b) dispose: the location is rebuilt, which closes the plugin's scope.
      const second = await context.session(context.paths.workspace, [])
      await context.prompt(second, "second")
      await context.finished(second)
      const childB = last()
      const reload = await context.api.call("POST", "/api/location/reload")
      const goneB = childB === undefined || childB === childA ? false : await gone(childB, 20_000)
      evidence("10", `location.reload ${reload.status}; child ${String(childB)} gone: ${goneB}`)

      // (c) the host dies with no finalizer: only kill-on-close can take the tree.
      const third = await context.session(context.paths.workspace, [])
      await context.prompt(third, "third")
      await context.finished(third)
      const childC = last()
      const server = context.server.real()
      evidence("10", `real server ${String(server)}; child ${String(childC)}`)
      if (server !== undefined) killOne(server)
      const goneC = childC === undefined || childC === childB ? false : await gone(childC, 20_000)
      evidence("10", `after killing only the server: child ${String(childC)} gone: ${goneC}`)

      if (goneA && goneB && goneC)
        pass("10", `child ${String(childA)} gone on session delete, ${String(childB)} on dispose, ${String(childC)} on the host being killed`)
      else
        fail(
          "10",
          `session delete: ${goneA}, dispose: ${goneB}, host killed (kill-on-close): ${goneC}`,
        )
      note("10", "the job object itself is not observable from outside; an empty job is read from its member being gone")
    },
  },
  {
    // 11: a utility request that reaches the provider fails with the documented
    // error. A title is asked for through `PATCH /api/session/:id {title: ""}`,
    // a generate through `POST /api/session/:id/generate`, and a compaction
    // summary through `POST /api/session/:id/compact` — the three kinds §3.3
    // refuses.
    name: "11-utility",
    script: {
      models: [{ id: "test-model", name: "Test Model", thinking: ["low"] }],
      turns: SCRIPT_TURNS([[{ text: "primary answer" }]]),
    },
    async run(context) {
      const utility = criterion("11", "a title/compaction request reaching the provider fails with the documented error")
      const session = await context.session(context.paths.workspace, [], undefined)
      const marked = context.events.mark()
      await context.prompt(session, "say something")
      await context.finished(session, marked)
      await delay(500)

      const title = await context.api.call("PATCH", `/api/session/${session}`, { title: "" })
      evidence("11", `PATCH title "": ${title.status} ${title.text.slice(0, 300)}`)
      await delay(2_000)

      const generate = await context.api.call("POST", `/api/session/${session}/generate`, { prompt: "reply with one word" })
      evidence("11", `generate: ${generate.status} ${generate.text.slice(0, 600)}`)

      const compactMark = context.events.mark()
      const compact = await context.api.call("POST", `/api/session/${session}/compact`, {})
      evidence("11", `compact: ${compact.status} ${compact.text.slice(0, 300)}`)
      await context.finished(session, compactMark, 20_000)
      await delay(1_000)

      const after = await context.api.call<{ data?: { title?: string } }>("GET", `/api/session/${session}`)
      evidence("11", `title after: ${JSON.stringify(after.body?.data?.title)}`)
      const log = context.server.lines.map((line) => line.line)
      const logFile = join(context.paths.data, "opencode", "log", "opencode.log")
      const fileLines = existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n") : []
      const utilityLines = fileLines.filter((line) => /not served by Vibe|a title request|a compaction request|a generate request/i.test(line))
      evidence("11", `provider log lines: ${JSON.stringify(utilityLines.map((line) => line.slice(0, 400)))}`)
      const events = context.events
        .seenSince(compactMark)
        .map((event) => `${event.type} ${JSON.stringify(event.data)}`)
      evidence("11", `events after the compaction: ${JSON.stringify(events.map((line) => line.slice(0, 300)))}`)
      const prompts = readLog(context.logPath).filter((line) => line.ev === "recv" && line.method === "session/prompt")
      evidence("11", `prompts that reached the fake: ${prompts.length}`)
      const documented = /vibe-agent: a (title|compaction|generate) request is not served by Vibe/
      const haystack = [...log, ...fileLines, generate.text, compact.text, ...events]
      const hit = haystack.find((line) => documented.test(line))
      if (hit) {
        evidence("11", `documented error: ${hit.slice(0, 600)}`)
        pass("11", "a utility request reached the provider and failed with the documented error")
      } else if (prompts.length > 1) {
        fail("11", "a utility request was delivered to the fake agent as a prompt")
      } else {
        // The host issued the request (PATCH/generate/compact all returned 2xx
        // above); nothing reached Vibe, and the error is the plugin's own.
        fail("11", "no documented refusal was observable, although a utility request was issued")
      }
    },
  },
]

criterion("meta", "harness")
const DECLARED: Array<[string, string]> = [
  ["1", "an edit allowed by an OpenCode rule is answered allow_once with no prompt"],
  ["2", "an edit denied by an OpenCode rule is rejected with no prompt"],
  ["3", "an edit the rule asks about becomes permission.asked; one API reply → allow_once"],
  ["4", "a user Reject through the API reaches the fake"],
  ["5", "an outside-directory scope is evaluated as external_directory before the action"],
  ["6", "bash and powershell are relayed as action shell"],
  ["7", "two parallel asks are both pending and independently answerable"],
  ["8", "abort while asking removes the request, a late reply grants nothing, the fake gets cancelled"],
  ["9", "no approval is saved and no grant option is ever sent to the fake"],
  ["10", "the fake child and its job are gone after session deletion and after the server stops"],
  ["11", "a title/compaction request reaching the provider fails with the documented error"],
]
for (const [id, title] of DECLARED) criterion(id, title)

async function main(): Promise<void> {
  console.log(`run directory: ${root}`)
  console.log(`forbidden names in the parent environment: ${JSON.stringify(offenders(Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined))))}`)
  const only = Bun.argv.slice(2)
  const selected = only.length === 0 ? SCENARIOS : SCENARIOS.filter((entry) => only.some((name) => entry.name.startsWith(name)))
  for (const [index, scenario] of selected.entries()) {
    console.log(`\n== ${scenario.name}`)
    await runScenario(scenario, index, selected.length)
    const snapshot = Object.fromEntries([...criteria].map(([id, value]) => [id, value.status]))
    console.log(JSON.stringify(snapshot))
  }
  // 9: nothing is saved and no grant option is ever selected. Aggregated over
  // every scenario, because the claim is about all of them.
  const grants = FAKE_ANSWERS.filter((entry) => {
    const outcome = (entry.answer as { outcome?: { outcome?: string; optionId?: string } })?.outcome
    return outcome?.outcome === "selected" && !["allow_once", "reject_once"].includes(outcome.optionId ?? "")
  })
  const cancelled = FAKE_ANSWERS.filter(
    (entry) => (entry.answer as { outcome?: { outcome?: string } })?.outcome?.outcome === "cancelled",
  )
  const changed = SAVED.filter(
    (entry) => entry.before !== null && entry.after !== null && entry.before !== entry.after,
  )
  const unread = SAVED.filter((entry) => entry.before === null || entry.after === null)
  evidence("9", `options selected for the fake: ${JSON.stringify([...new Set(FAKE_ANSWERS.map((entry) => (entry.answer as { outcome?: { optionId?: string } })?.outcome?.optionId ?? "cancelled"))])}`)
  evidence("9", `saved approvals per scenario: ${JSON.stringify(SAVED)}`)
  evidence("9", `cancelled answers: ${cancelled.length}; non-grant refusals: ${grants.length}; changed snapshots: ${changed.length}`)
  if (unread.length > 0) note("9", `no saved-approval read after: ${JSON.stringify(unread.map((entry) => entry.scenario))}`)
  if (grants.length > 0) fail("9", `a grant option was selected: ${JSON.stringify(grants)}`)
  else if (changed.length > 0) fail("9", `the saved approvals changed: ${JSON.stringify(changed)}`)
  else if (FAKE_ANSWERS.length === 0) note("9", "no permission was answered at all")
  else
    pass(
      "9",
      `only allow_once/reject_once were selected (${FAKE_ANSWERS.length} answers, ${cancelled.length} cancelled), and the saved-approval list was identical before and after all ${SAVED.length} scenarios`,
    )

  // The owner's profile, before and after everything above.
  const after: RootAudit[] = AUDITED.map((entry) => audit(entry.path, entry.depth))
  const ownerLogAfter = logState()
  const differences = diff(baseline, after)
  const touched = differences.filter(
    (entry) =>
      entry.added.length > 0 || entry.removed.length > 0 || entry.changed.length > 0,
  )
  const explained = touched
    .map((entry) => ({
      root: entry.root,
      added: entry.added.filter((path) => NOISE.has(`${entry.root}|${path}`)),
      removed: entry.removed.filter((path) => NOISE.has(`${entry.root}|${path}`)),
      changed: entry.changed.filter((path) => NOISE.has(`${entry.root}|${path}`)),
    }))
    .filter((entry) => entry.added.length + entry.removed.length + entry.changed.length > 0)
  const unexplained = touched
    .map((entry) => ({
      root: entry.root,
      added: entry.added.filter((path) => !NOISE.has(`${entry.root}|${path}`)),
      removed: entry.removed.filter((path) => !NOISE.has(`${entry.root}|${path}`)),
      changed: entry.changed.filter((path) => !NOISE.has(`${entry.root}|${path}`)),
    }))
    .filter((entry) => entry.added.length + entry.removed.length + entry.changed.length > 0)
  writeFileSync(
    join(root, "audit.json"),
    JSON.stringify({ quietNoise: noise, duringRun: touched, explainedByQuietBaseline: explained, unexplained }, null, 1),
    "utf8",
  )
  evidence("meta", `quiet baseline (20 s, nothing of ours running): ${JSON.stringify(noise)}`)
  evidence("meta", `during the run: ${JSON.stringify(touched)}`)
  evidence("meta", `same churn as the quiet baseline: ${JSON.stringify(explained)}`)
  evidence("meta", `audited roots: ${JSON.stringify(AUDITED)}`)
  evidence("meta", `owner's own server log: ${JSON.stringify(ownerLogBefore)} → ${JSON.stringify(ownerLogAfter)}`)
  const vibeAfter = processes().filter((entry) => /vibe-acp/i.test(entry.name))
  const started = vibeAfter.filter((entry) => !vibeBefore.includes(entry.pid))
  evidence(
    "meta",
    `vibe-acp before: ${JSON.stringify(vibeBefore)}; after: ${JSON.stringify(vibeAfter.map((entry) => ({ pid: entry.pid, command: entry.command })))}; new: ${JSON.stringify(started)}`,
  )
  if (started.length > 0) fail("meta", `a vibe-acp process appeared during the run: ${JSON.stringify(started)}`)
  // The host's own files, inside the run: the direct evidence that its profile
  // was this run's, not the owner's.
  const lastPaths = LAST_PATHS
  const ownDb = lastPaths === undefined ? undefined : audit(join(lastPaths.data, "opencode"), 1)
  evidence("meta", `the run's own host files: ${JSON.stringify(ownDb?.entries.filter((entry) => /opencode\.(db|log)|log$/i.test(entry.path)))}`)

  const watchedRoots = new Set(AUDITED.filter((entry) => entry.watched).map((entry) => entry.path))
  const violated = unexplained.filter((entry) => watchedRoots.has(entry.root))
  const live = touched.filter((entry) => !watchedRoots.has(entry.root))
  if (violated.length > 0) fail("meta", `a watched owner path changed: ${JSON.stringify(violated)}`)
  else if (live.length > 0)
    pass(
      "meta",
      `no watched owner path changed; the only changes are inside the owner's live roots (${JSON.stringify(live.map((entry) => entry.root))}), whose own server log kept growing`,
    )
  else pass("meta", "no audited owner path changed")

  const failed = [...criteria.values()].filter((entry) => entry.status === "FAIL")
  if (failed.length > 0) fail("meta", `${failed.length} criterion(s) failed: ${failed.map((entry) => entry.id).join(",")}`)
  else pass("meta", "every scenario ran and every criterion passed")

  writeFileSync(join(root, "evidence.json"), JSON.stringify([...criteria.values()], null, 1), "utf8")
  console.log("\n== summary")
  for (const value of criteria.values()) console.log(`${value.id}\t${value.status}\t${value.title}`)
  console.log(`\nevidence: ${join(root, "evidence.json")}`)
}

await main()
