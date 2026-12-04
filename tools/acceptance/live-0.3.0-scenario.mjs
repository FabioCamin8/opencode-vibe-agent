// Scenario for the 0.3.0 live acceptance (Task 9). `live-drive.mjs` boots the server and
// passes its context here; `--phase` picks what this file does.
//
//   smoke      boot, first turn, dump the shapes the other phases depend on
//   main       steering, context, commands, plan, permissions, delegation, restart, lineage
//   bridge-off prestart off + hostTools [], steering still works
//   recheck    the 03eab99 re-check: the four commands on an idle session, a command as a
//              steer, an attachment on a command, a failing tool call in a plain turn, and
//              the two steering shapes as a smoke
//   recheck-p  only the failing-tool turn
//   recheck2   the 354d5af/91fd445 re-check: a command before a stopped turn, a stopped and a
//              crashed command turn, commands before a restart, a multi-line /log and a plain
//              /usage
//   recheck3   the b245ca0 re-check: a crash after a command with a third message on the same
//              session, the same crash without the command, and a follow-up + mid-turn steer
//              smoke
//   cancel     the d152e41 re-check: a queued message cancelled behind a running turn, an
//              early steer withdrawn before Vibe's first output, a steer cancelled after it
//              fired, and the lineage revert the change must not have disturbed
//   identity   the fe26df3/45d1031 re-check: the seed note's identity paragraph in Vibe's
//              own journal, bridge on and off, and whether a session told only by that note
//              answers where the user reads it, where approvals land, whose /usage it is,
//              and what it would call to delegate (bridge on)
//
// Every verdict is recorded through ctx.record and the raw evidence is left in the run
// directory; nothing here asserts a pass it did not observe. A failed check is recorded and
// the run continues, so one failure does not hide the others.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const sorted = (messages) => [...messages].sort((a, b) => (a?.time?.created ?? 0) - (b?.time?.created ?? 0))
const assistants = (messages) => sorted(messages).filter((message) => message?.type === "assistant")
const isAssistant = (message) => message?.type === "assistant"
const textOf = (message) =>
  (message?.content ?? [])
    .filter((part) => part?.type === "text")
    .map((part) => part.text)
    .join("\n")
const toolsOf = (message) => (message?.content ?? []).filter((part) => part?.type === "tool")
// Tool output parts are the host's JSON: a text entry, or a structured one worth printing.
const asText = (value) => (Object.prototype.toString.call(value) === "[object String]" ? value : undefined)
const toolText = (part) =>
  (part?.state?.content ?? [])
    .map((entry) => asText(entry?.text) ?? JSON.stringify(entry))
    .join("\n")

function providerUpdates(opencodeLog) {
  try {
    if (!fs.existsSync(opencodeLog)) return 0
    return (fs.readFileSync(opencodeLog, "utf8").match(/event\.type=provider\.updated/g) ?? []).length
  } catch {
    return 0
  }
}

function noteJson(note) {
  const brace = note.indexOf("{")
  if (brace < 0) return undefined
  try {
    return JSON.parse(note.slice(brace))
  } catch {
    return undefined
  }
}

const notesMatching = (notes, prefix) => notes.filter((entry) => entry.note.startsWith(prefix))

async function check(ctx, id, fn) {
  try {
    const result = await fn()
    if (result === undefined) return
    ctx.record(id, result.status ?? "PASS", result.evidence ?? "", result.detail)
  } catch (error) {
    ctx.record(id, "FAIL", String(error?.message ?? error), { stack: String(error?.stack ?? error) })
  }
}

export default async function (ctx) {
  if (ctx.phase === "smoke") return smoke(ctx)
  if (ctx.phase === "probe") return probe(ctx)
  if (ctx.phase === "main") return main(ctx)
  if (ctx.phase === "main2") return main2(ctx)
  if (ctx.phase === "lineage") return lineage(ctx)
  if (ctx.phase === "bridge-off") return bridgeOff(ctx)
  if (ctx.phase === "recheck") return recheck(ctx)
  if (ctx.phase === "recheck-p") return recheckP(ctx)
  if (ctx.phase === "recheck2") return recheck2(ctx)
  if (ctx.phase === "recheck3") return recheck3(ctx)
  if (ctx.phase === "cancel") return cancelPhase(ctx)
  if (ctx.phase === "identity") return identityPhase(ctx)
  throw new Error(`unknown phase ${ctx.phase}`)
}

/** Waits for the plugin to be loaded and the catalogue to have reloaded once. */
async function activation(ctx) {
  const began = Date.now()
  await ctx.waitFor(
    () => /\[vibe-agent\] runtime\.(resolved|placeholder)/.test(ctx.tapText()) && providerUpdates(ctx.opencodeLog) >= 2,
    { timeoutMs: 180000, intervalMs: 500, label: "activation and catalogue reload" },
  )
  ctx.whisper(`activated after ${Math.round((Date.now() - began) / 1000)} s`)
  await ctx.sleep(2000)
}

/** The first turn of a session, including the startup no-route retry the rig must tolerate. */
async function firstTurn(ctx, sessionID, text) {
  const endBefore = ctx.endCount(sessionID)
  const sent = await ctx.post(sessionID, text)
  ctx.whisper(`first prompt status ${sent.status} id ${sent.id ?? "?"}`)
  await activation(ctx)
  const selected = await ctx.setModel(sessionID)
  ctx.whisper(`model selected after catalogue: ${selected.status}`)
  await ctx.sleep(1500)
  let reposted = false
  await ctx.waitFor(
    async () => {
      if (ctx.endCount(sessionID) > endBefore) return true
      const messages = await ctx.messagesOf(sessionID)
      const failed = messages.some((message) => message?.type === "idle" && message?.error !== undefined)
      const answered = messages.some(isAssistant)
      if (!reposted && failed && !answered) {
        reposted = true
        const again = await ctx.post(sessionID, text)
        ctx.whisper(`the first post failed before the catalogue (${messages.find((message) => message?.type === "idle" && message?.error)?.error?.type ?? "error"}); re-posted once (${again.status})`)
      }
      return false
    },
    { timeoutMs: 300000, intervalMs: 1000, label: "the first turn to end" },
  )
  return { messages: await ctx.messagesOf(sessionID), sent, reposted }
}

/** One prompt whose turn must end; returns the messages after it. */
async function turn(ctx, sessionID, text, options = {}) {
  const before = ctx.endCount(sessionID)
  const sent = await ctx.post(sessionID, text, options)
  if (sent.status >= 400) throw new Error(`prompt refused: ${sent.status} ${JSON.stringify(sent.json).slice(0, 300)}`)
  await ctx.waitFor(() => ctx.endCount(sessionID) > before, {
    timeoutMs: options.timeoutMs ?? 300000,
    intervalMs: 700,
    label: `turn end after "${text.slice(0, 50)}"`,
  })
  return { sent, messages: await ctx.messagesOf(sessionID) }
}

async function commandTurn(ctx, sessionID, name, text, options = {}) {
  const before = ctx.endCount(sessionID)
  const sent = await ctx.command(sessionID, name, text, options)
  if (sent.status >= 400) throw new Error(`command refused: ${sent.status} ${JSON.stringify(sent.json).slice(0, 300)}`)
  await ctx.waitFor(() => ctx.endCount(sessionID) > before, {
    timeoutMs: options.timeoutMs ?? 240000,
    intervalMs: 700,
    label: `command ${name} turn end`,
  })
  return { sent, messages: await ctx.messagesOf(sessionID) }
}

const waitForAssistantText = (ctx, sessionID, needle, timeoutMs = 240000) =>
  ctx.waitFor(
    async () => {
      const messages = await ctx.messagesOf(sessionID)
      const found = assistants(messages).find((message) => textOf(message).includes(needle))
      return found
    },
    { timeoutMs, intervalMs: 1000, label: `assistant text ${needle}` },
  )

const waitForShellRunning = (ctx, sessionID, timeoutMs = 90000) =>
  ctx.waitFor(
    async () => {
      const messages = await ctx.messagesOf(sessionID)
      const latest = assistants(sorted(messages)).slice(-2)
      for (const message of latest) {
        for (const part of toolsOf(message)) {
          if (isShellPart(part) && part.state?.status === "running") return part
        }
      }
      return undefined
    },
    { timeoutMs, intervalMs: 700, label: "a running shell tool" },
  )

/** A shell tool part, whatever this OpenCode calls it (`shell`, `bash`, …). */
const isShellPart = (part) => {
  const name = String(part.name ?? "")
  return name === "shell" || name.endsWith("shell") || name === "bash"
}

/** The latest turn's assistant messages, as pairs of (parked, continuation) when a park split one. */
function turnAssistants(messages, userMessage) {
  const start = userMessage?.time?.created ?? 0
  return assistants(messages).filter((message) => (message.time?.created ?? 0) >= start)
}

/**
 * Runs `fn` while answering every approval ask of `sessionID` with `decision`. A person
 * answers one dialog at a time; the loop does the same, and records each reply.
 */
async function withAsks(ctx, sessionID, decision, fn) {
  const answered = []
  let stop = false
  const loop = (async () => {
    while (!stop) {
      try {
        const pending = await ctx.pendingPermissions(sessionID)
        for (const request of pending) {
          if (answered.some((entry) => entry.id === request.id)) continue
          const reply = await ctx.replyPermission(sessionID, request.id, decision)
          answered.push({ id: request.id, action: request.action, resources: request.resources, decision, status: reply.status })
          ctx.whisper(`permission ${decision} ${request.action} ${JSON.stringify(request.resources)} -> ${reply.status}`)
        }
      } catch {
        /* the next tick tries again */
      }
      await ctx.sleep(450)
    }
  })()
  try {
    const value = await fn()
    return { value, answered }
  } finally {
    stop = true
    await Promise.race([loop, ctx.sleep(1500)])
  }
}

async function pendingUntil(ctx, sessionID, timeoutMs = 90000) {  return ctx.waitFor(
    async () => {
      const pending = await ctx.pendingPermissions(sessionID)
      return pending.length > 0 ? pending : undefined
    },
    { timeoutMs, intervalMs: 600, label: `a pending permission on ${sessionID}` },
  )
}

async function noPending(ctx, sessionID, timeoutMs = 60000) {
  return ctx.waitFor(
    async () => ((await ctx.pendingPermissions(sessionID)).length === 0 ? true : undefined),
    { timeoutMs, intervalMs: 500, label: `no pending permission on ${sessionID}` },
  )
}

// ---------------------------------------------------------------------------------- probe

async function probe(ctx) {
  const s1 = await ctx.createSession("t9-probe")
  await ctx.setModel(s1)
  const first = await firstTurn(ctx, s1, "Reply with exactly PROBE-READY and nothing else.")
  const modeNote = ctx.notes().filter((entry) => entry.note.includes("config.selected") && entry.note.includes('"mode"')).map((entry) => entry.note)
  const posted = await ctx.post(s1, "Use your shell tool to run exactly this command: sleep 20. When it finishes, reply PROBE-SLEEP-DONE.")
  const began = Date.now()
  let pendingSeen
  let replyStatus
  let ended
  try {
    pendingSeen = await ctx.waitFor(
      async () => {
        const pending = await ctx.pendingPermissions(s1)
        return pending.length > 0 ? pending : undefined
      },
      { timeoutMs: 30000, intervalMs: 500, label: "a pending ask" },
    )
    if (Array.isArray(pendingSeen) && pendingSeen.length > 0) {
      const reply = await ctx.replyPermission(s1, pendingSeen[0].id, "once")
      replyStatus = reply.status
    }
  } catch (error) {
    pendingSeen = String(error?.message ?? error)
  }
  const notesBeforeEnd = ctx.endCount(s1)
  try {
    await ctx.waitFor(() => ctx.endCount(s1) > notesBeforeEnd, { timeoutMs: 60000, intervalMs: 500, label: "the probed turn to end" })
    ended = "ended"
  } catch {
    ended = "still running after 60 s"
  }
  const messages = await ctx.messagesOf(s1)
  const notes = ctx.notes().map((entry) => entry.note)
  const auto = ctx.autoAnswer()
  ctx.attach("probe", {
    sessionID: s1,
    modeNote,
    firstMessages: first.messages,
    posted: { status: posted.status, id: posted.id },
    pendingSeen,
    replyStatus,
    ended,
    autoAnswerType: auto === undefined ? "undefined" : "object",
    autoAnswerKeys: auto === undefined ? "undefined" : Object.keys(auto),
    autoAnswered: auto?.answered,
    elapsedMs: Date.now() - began,
    messages: assistants(sorted(messages)).map((m) => ({ id: m.id, finish: m.finish, error: m.error, text: textOf(m).slice(0, 200), tools: toolsOf(m).map((p) => ({ name: p.name, status: p.state?.status })) })),
    notes: notes.slice(-12),
  })
  await ctx.api("POST", `/session/${s1}/interrupt?resume=false`)
  await ctx.sleep(2000)
  ctx.record("probe", "PASS", `mode=${JSON.stringify(modeNote)}; posted ${posted.status}; pending=${JSON.stringify(pendingSeen)}; reply=${replyStatus}; ended=${ended}`)
}

// ---------------------------------------------------------------------------------- main2

/**
 * The second lifetime: the checks the first run could not settle, on fresh sessions.
 * Each command is sent alone to an idle session with `queue`, so a still-open turn can
 * never steal its answer, and each permission check asks for `sleep`, the command Vibe
 * actually gates (an `echo` is not gated).
 */
async function main2(ctx) {
  const run = {}
  ctx.attach("main2", run)
  const s1 = await ctx.createSession("t9-commands")
  await ctx.setModel(s1)
  await firstTurn(ctx, s1, "Reply with exactly READY-1 and nothing else.")

  // c: each Vibe command must answer with Vibe's own command text.
  await check(ctx, "c-commands", async () => {
    const expected = {
      "vibe-usage": (text) => /Vibe plan:|No Vibe plan usage|Sign in to Mistral|billed per use/i.test(text),
      "vibe-mcp": (text) => /MCP auth status|\/mcp status|No MCP servers configured/i.test(text),
      "vibe-reload": (text) => /Configuration reloaded|Failed to reload config/i.test(text),
      "vibe-log": (text) => /Current Log Directory|Session logging is disabled/i.test(text),
    }
    const results = {}
    for (const [name, args] of [["vibe-usage", ""], ["vibe-mcp", "status"], ["vibe-reload", ""], ["vibe-log", ""]]) {
      const at = Date.now()
      const before = ctx.endCount(s1)
      const sent = await ctx.command(s1, name, args, { delivery: "queue" })
      let ended = true
      try {
        await ctx.waitFor(() => ctx.endCount(s1) > before, { timeoutMs: 180000, intervalMs: 700, label: `${name} turn end` })
      } catch {
        ended = false
      }
      const messages = await ctx.messagesOf(s1)
      const answer = assistants(sorted(messages)).filter((message) => (message.time?.created ?? 0) >= at).slice(-1)[0]
      const text = answer ? textOf(answer) : ""
      results[name] = { status: sent.status, ended, text: text.slice(0, 500), expected: expected[name](text) }
    }
    const evidence = Object.entries(results)
      .map(([name, value]) => `${name}: status ${value.status}, ended ${value.ended}, command text ${value.expected ? "yes" : "no"}, "${value.text.replace(/\n/g, " ").slice(0, 120)}"`)
      .join(" | ")
    run.c = results
    const missed = Object.entries(results).filter(([, value]) => !value.expected).map(([name]) => name)
    if (missed.length > 0) return { status: "FAIL", evidence: `${missed.join(", ")} did not answer with Vibe's command text: ${evidence}` }
    return { status: "PASS", evidence }
  })

  // k: the same command with a file attachment still submits. A fresh session is warmed
  // first, so the command is never the session's seed.
  const s4 = await ctx.createSession("t9-attachment")
  await ctx.setModel(s4)
  await turn(ctx, s4, "Reply with exactly READY-K and nothing else.")
  await check(ctx, "k-command-attachment", async () => {
    const file = `${String(ctx.work).replaceAll("\\", "/")}/notes/architecture.md`
    const at = Date.now()
    const before = ctx.endCount(s4)
    const sent = await ctx.command(s4, "vibe-mcp", "status", {
      delivery: "queue",
      files: [{ uri: `file:///${file}`, name: "architecture.md" }],
    })
    let ended = true
    try {
      await ctx.waitFor(() => ctx.endCount(s4) > before, { timeoutMs: 180000, intervalMs: 700, label: "the attachment turn end" })
    } catch {
      ended = false
    }
    const messages = await ctx.messagesOf(s4)
    const answer = assistants(sorted(messages)).filter((message) => (message.time?.created ?? 0) >= at).slice(-1)[0]
    const text = answer ? textOf(answer) : ""
    const commandTextAnswer = /MCP auth status|No MCP servers configured/i.test(text)
    const evidence = `POST command with a file attachment: status ${sent.status}, ended ${ended}, command text ${commandTextAnswer}, answer "${text.replace(/\n/g, " ").slice(0, 200)}"`
    run.k = { status: sent.status, ended, commandTextAnswer, text }
    if (sent.status >= 400 || !ended) return { status: "FAIL", evidence }
    if (!commandTextAnswer) return { status: "FAIL", evidence: `the attachment was accepted but the command did not execute: ${evidence}` }
    return { status: "PASS", evidence }
  })

  // d: Vibe's own plan reaches OpenCode's todo panel as a settled todowrite part.
  const s2 = await ctx.createSession("t9-tools")
  await ctx.setModel(s2)
  await check(ctx, "d-todo", async () => {
    const { value: done } = await withAsks(ctx, s2, "once", () =>
      turn(
        ctx,
        s2,
        "Use your own todo tool (not mcp_opencode_host.todowrite) to create a plan with exactly three items: alpha pending, beta pending, gamma pending. Then reply PLAN-DONE.",
      ),
    )
    const parts = ctx.dbParts(s2)
    const planParts = parts.filter((part) => String(part.id).startsWith("vibe-plan-"))
    const todos = planParts.map((part) => part.data?.state?.input?.todos ?? part.data?.input?.todos).filter(Array.isArray)
    const evidence =
      `plan parts=${planParts.length} (${planParts.map((part) => part.id).join(",")}); ` +
      `todos=${JSON.stringify(todos[0] ?? null)}; PLAN-DONE answered=${assistants(done.messages).some((message) => textOf(message).includes("PLAN-DONE"))}`
    run.d = { planParts: planParts.map((part) => ({ id: part.id, todos: part.data?.state?.input?.todos ?? part.data?.input?.todos })) }
    if (planParts.length === 0) return { status: "FAIL", evidence: `no todowrite plan part was stored; ${evidence}` }
    if (todos.length === 0) return { status: "FAIL", evidence: `the plan part carries no todos; ${evidence}` }
    return { status: "PASS", evidence }
  })

  // m: a plan written before a steer is shown once and not duplicated by the next turn.
  await check(ctx, "m-plan-steer", async () => {
    const planIdsBefore = ctx.dbParts(s2).filter((part) => String(part.id).startsWith("vibe-plan-")).map((part) => part.id)
    let steeredBefore
    let planIdsNow
    await withAsks(ctx, s2, "once", async () => {
      await ctx.post(s2, "Use your own todo tool (not mcp_opencode_host.todowrite) to replace the plan with exactly two items: alpha pending, beta pending. Then use your shell tool to run exactly: sleep 40.")
      await ctx.waitFor(
        () => ctx.dbParts(s2).filter((part) => String(part.id).startsWith("vibe-plan-")).length > planIdsBefore.length,
        { timeoutMs: 120000, intervalMs: 700, label: "a new plan part before the steer" },
      )
      await waitForShellRunning(ctx, s2, 120000)
      planIdsNow = ctx.dbParts(s2).filter((part) => String(part.id).startsWith("vibe-plan-")).map((part) => part.id)
      steeredBefore = notesMatching(ctx.notes(), "turn.steered").length
      const endsBefore = ctx.endCount(s2)
      await ctx.post(s2, "Cancel and reply with exactly STEER-M-OK and nothing else.", { delivery: "steer" })
      await ctx.waitFor(() => ctx.endCount(s2) >= endsBefore + 2, { timeoutMs: 180000, intervalMs: 500, label: "the plan steer" })
    })
    await turn(ctx, s2, "Reply with exactly M-NEXT-OK and nothing else.")
    const planAfter = ctx.dbParts(s2).filter((part) => String(part.id).startsWith("vibe-plan-")).map((part) => part.id)
    const steered = notesMatching(ctx.notes(), "turn.steered").slice(steeredBefore)
    const duplicated = planAfter.length - new Set(planAfter).size
    const evidence =
      `turn.steered=${steered.length}; plan parts before the steer=${planIdsNow?.length ?? 0} (${(planIdsNow ?? []).join(",")}); ` +
      `after the next turn=${planAfter.length} (${planAfter.join(",")}); duplicated ids=${duplicated}`
    run.m = { steered: steered.length, before: planIdsNow ?? [], after: planAfter, duplicated }
    if (steered.length === 0) return { status: "FAIL", evidence }
    if ((planIdsNow ?? []).length <= planIdsBefore.length) return { status: "FAIL", evidence: `Vibe wrote no plan before the steer; ${evidence}` }
    if (planAfter.length !== planIdsNow.length) return { status: "FAIL", evidence: `the plan was re-emitted on the next turn; ${evidence}` }
    if (duplicated > 0) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })

  // h: a steer while an approval dialog is open.
  const s3 = await ctx.createSession("t9-permission")
  await ctx.setModel(s3)
  await check(ctx, "h-steer-permission", async () => {
    const posted = await ctx.post(s3, "Use your shell tool to run exactly this command: sleep 45. When it finishes, reply H-DONE.")
    if (posted.status >= 400) throw new Error(`prompt refused: ${posted.status}`)
    const pending = await pendingUntil(ctx, s3, 120000)
    const endsBefore = ctx.endCount(s3)
    const steeredBefore = notesMatching(ctx.notes(), "turn.steered").length
    const steer = await ctx.post(s3, "Reply with exactly H-STEER-OK and nothing else.", { delivery: "steer" })
    await ctx.waitFor(() => ctx.endCount(s3) >= endsBefore + 2, { timeoutMs: 180000, intervalMs: 500, label: "the permission turn and its follow-up" })
    await noPending(ctx, s3, 60000)
    const messages = await ctx.messagesOf(s3)
    const steered = notesMatching(ctx.notes(), "turn.steered").slice(steeredBefore)
    const answered = assistants(messages).some((message) => textOf(message).includes("H-STEER-OK"))
    const shellParts = assistants(messages).flatMap((message) => toolsOf(message)).filter((part) => String(part.name ?? "").includes("shell"))
    const completedSleeps = shellParts.filter((part) => part.state?.status === "completed").length
    const evidence =
      `pending ask ${pending.map((request) => `${request.action}:${JSON.stringify(request.resources)}`).join(",")} ` +
      `while steering; turn.steered=${steered.length}; pending after=${(await ctx.pendingPermissions(s3)).length}; ` +
      `completed shell parts=${completedSleeps}; follow-up answered=${answered}; steer status ${steer.status}`
    run.h = { pending: pending.map((r) => ({ action: r.action, resources: r.resources })), steered: steered.length, completedSleeps, answered }
    if (pending.length === 0) return { status: "FAIL", evidence: "no approval dialog was published" }
    if (steered.length === 0) return { status: "FAIL", evidence }
    if (completedSleeps > 0) return { status: "FAIL", evidence: "a shell tool completed after the steer" }
    if (!answered) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })

  // r3: rejecting the ask refuses the tool.
  await check(ctx, "r3-reject", async () => {
    const endsBefore = ctx.endCount(s3)
    const posted = await ctx.post(s3, "Use your shell tool to run exactly this command: sleep 30. When it finishes, reply R3-DONE.")
    if (posted.status >= 400) throw new Error(`prompt refused: ${posted.status}`)
    const pending = await pendingUntil(ctx, s3, 120000)
    const answeredBefore = notesMatching(ctx.notes(), "permission.answered").length
    const reply = await ctx.replyPermission(s3, pending[0].id, "reject", "the live run refuses this tool")
    await ctx.waitFor(() => ctx.endCount(s3) > endsBefore, { timeoutMs: 180000, intervalMs: 500, label: "the rejected turn" })
    const messages = await ctx.messagesOf(s3)
    const answered = notesMatching(ctx.notes(), "permission.answered").slice(answeredBefore)
    const shellParts = assistants(messages).flatMap((message) => toolsOf(message)).filter((part) => String(part.name ?? "").includes("shell"))
    const completed = shellParts.filter((part) => part.state?.status === "completed").length
    const evidence =
      `ask ${pending[0].action}:${JSON.stringify(pending[0].resources)}; reply status ${reply.status}; ` +
      `permission.answered=${JSON.stringify(answered.map((entry) => entry.note))}; completed shell parts=${completed}`
    run.r3 = { ask: pending[0], reply: reply.status, answered: answered.map((entry) => entry.note), completed }
    if (answered.length === 0) return { status: "FAIL", evidence }
    if (!/rejected|denied/.test(answered[0].note)) return { status: "FAIL", evidence }
    if (completed > 0) return { status: "FAIL", evidence: "the rejected tool ran" }
    return { status: "PASS", evidence }
  })

  // r5: an earlier message being reverted restarts the Vibe session with the notice.
  await check(ctx, "r5-lineage", async () => {
    const messages = await ctx.messagesOf(s4)
    const users = sorted(messages).filter((message) => message.type === "user")
    const target = users[0]
    const staged = await ctx.api("POST", `/session/${s4}/revert/stage`, { messageID: target.id, files: false })
    const before = ctx.noteIndex()
    const result = await turn(ctx, s4, "Reply with exactly LINEAGE-OK and nothing else.", { timeoutMs: 300000 })
    const notesAfter = ctx.notes().slice(before)
    const restarted = notesAfter.filter((entry) => entry.note.startsWith("session.restarted") && entry.note.includes(s4))
    const seeded = notesAfter.filter((entry) => entry.note.startsWith("session.created") || entry.note.startsWith("session.loaded"))
    const notice = assistants(result.messages).some((message) => textOf(message).includes("<opencode-notice>") && textOf(message).includes("The Vibe session was restarted"))
    const answered = assistants(result.messages).some((message) => textOf(message).includes("LINEAGE-OK"))
    const evidence =
      `reverted ${target.id} (stage status ${staged.status}); session.restarted=${JSON.stringify(restarted.map((entry) => entry.note))}; ` +
      `session.created/loaded=${JSON.stringify(seeded.map((entry) => entry.note))}; notice visible=${notice}; answered=${answered}`
    run.r5 = { target: target.id, stageStatus: staged.status, restarted: restarted.map((entry) => entry.note), seeded: seeded.map((entry) => entry.note), notice, answered }
    if (restarted.length === 0) return { status: "FAIL", evidence }
    if (!/reason":"lineage"/.test(restarted[0].note)) return { status: "FAIL", evidence }
    if (!notice) return { status: "FAIL", evidence: "the restart notice did not appear" }
    if (!answered) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })
}

// ---------------------------------------------------------------------------------- lineage

/** r5 on a small, idle session: revert an earlier message, the next turn seeds a new session. */
async function lineage(ctx) {
  const run = {}
  ctx.attach("lineage", run)
  const s = await ctx.createSession("t9-lineage")
  await ctx.setModel(s)
  await firstTurn(ctx, s, "Reply with exactly READY-1 and nothing else.")
  await turn(ctx, s, "Reply with exactly READY-2 and nothing else.")
  await check(ctx, "r5-lineage", async () => {
    const messages = await ctx.messagesOf(s)
    const users = sorted(messages).filter((message) => message.type === "user")
    const target = users[0]
    const staged = await ctx.api("POST", `/session/${s}/revert/stage`, { messageID: target.id, files: false })
    const before = ctx.noteIndex()
    const result = await turn(ctx, s, "Reply with exactly LINEAGE-OK and nothing else.", { timeoutMs: 300000 })
    const notesAfter = ctx.notes().slice(before)
    const restarted = notesAfter.filter((entry) => entry.note.startsWith("session.restarted") && entry.note.includes(s))
    const created = notesAfter.filter((entry) => entry.note.startsWith("session.created") && entry.note.includes(s))
    const notice = assistants(result.messages).some(
      (message) => textOf(message).includes("<opencode-notice>") && textOf(message).includes("The Vibe session was restarted"),
    )
    const answered = assistants(result.messages).some((message) => textOf(message).includes("LINEAGE-OK"))
    const evidence =
      `reverted ${target.id} (stage status ${staged.status}); session.restarted=${JSON.stringify(restarted.map((entry) => entry.note))}; ` +
      `session.created=${JSON.stringify(created.map((entry) => entry.note))}; notice visible=${notice}; answered=${answered}`
    run.r5 = { target: target.id, stageStatus: staged.status, restarted: restarted.map((entry) => entry.note), created: created.map((entry) => entry.note), notice, answered }
    if (restarted.length === 0) return { status: "FAIL", evidence }
    if (!/reason":"lineage"/.test(restarted[0].note)) return { status: "FAIL", evidence }
    if (!notice) return { status: "FAIL", evidence: "the restart notice did not appear" }
    if (!answered) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })
}

// ---------------------------------------------------------------------------------- smoke

async function smoke(ctx) {
  ctx.whisper("smoke: notes present before any prompt: " + ctx.notes().length)
  const early = ctx.notes().map((entry) => entry.note)
  const sessionID = await ctx.createSession("smoke")
  const model = await ctx.setModel(sessionID)
  ctx.attach("setModel", { status: model.status, json: model.json })
  const { messages } = await firstTurn(ctx, sessionID, "Reply with exactly READY-1 and nothing else.")
  const notes = ctx.notes().map((entry) => entry.note)
  const tables = ctx.db("select name from sqlite_master where type='table' order by name")
  const processes = await ctx.processes()
  const models = (await ctx.get("/model")) ?? []
  const providers = (await ctx.get("/provider")) ?? []
  ctx.attach("smoke", {
    sessionID,
    earlyNotes: early,
    notes,
    messages,
    tables,
    processes: { mine: processes.mine, vibe: processes.vibe },
    models: models.map((m) => ({ providerID: m.providerID, id: m.modelID ?? m.id, name: m.name, variants: (m.variants ?? []).map((v) => v.id) })),
    providers: providers.map((p) => ({ id: p.id, name: p.name, activation: p.activation })),
  })
  ctx.record("smoke", "PASS", `first turn on ${sessionID} produced ${messages.length} messages`)
}

// ----------------------------------------------------------------------------------- main

async function main(ctx) {
  const run = {}
  ctx.attach("main", run)
  ctx.record("env", "PASS", `run ${ctx.runDir}; model ${ctx.args.model}; child ${ctx.args.childModel}; utility ${ctx.args.utilityModel}`)

  // ---- S1: the primary session ------------------------------------------------------------
  const s1 = await ctx.createSession("t9-primary")
  run.primary = s1
  await ctx.setModel(s1)
  ctx.whisper(`primary session ${s1}`)

  const notesAtActivation = ctx.noteIndex()
  await firstTurn(ctx, s1, "Reply with exactly READY-1 and nothing else.")
  const notes = ctx.notes()
  const activationNotes = notes.slice(notesAtActivation).map((entry) => entry.note)
  const warmed = notesMatching(notes, "child.warmed")
  const adopted = notesMatching(notes, "child.adopted")
  const started = notesMatching(notes, "child.started")
  const adoptedIndex = notes.findIndex((entry) => entry.note.startsWith("child.adopted"))
  const warmedBeforeAdoption = notes
    .slice(0, adoptedIndex < 0 ? notes.length : adoptedIndex)
    .filter((entry) => entry.note.startsWith("child.warmed"))
  const procs = await ctx.processes()
  const rootVibe = procs.mine.filter((row) => row.name.toLowerCase() === "vibe-acp.exe")
  run.activation = { notes: activationNotes, warmed, adopted, started, rootVibe, table: procs.mine }

  // i: at activation exactly one spare exists; the first session adopts it and starts none.
  await check(ctx, "i-spare", async () => {
    const evidence =
      `child.warmed notes=${warmed.length} (${warmedBeforeAdoption.length} before the adoption); child.adopted=${adopted.length}; ` +
      `child.started=${started.length}; root vibe-acp under the server=${rootVibe.length} (pids ${rootVibe.map((row) => row.pid).join(",")}); ` +
      `order=${notes.slice(notesAtActivation).map((entry) => entry.note.split(" ")[0]).filter((name) => name === "child.warmed" || name === "child.adopted" || name === "child.started").join(">")}`
    if (warmedBeforeAdoption.length !== 1) return { status: "FAIL", evidence: `expected one child.warmed before the adoption, saw ${warmedBeforeAdoption.length}: ${evidence}` }
    if (adopted.length !== 1) return { status: "FAIL", evidence: `the first turn did not adopt the spare: ${evidence}` }
    if (started.length !== 0) return { status: "FAIL", evidence: `the first turn started a child instead of adopting: ${evidence}` }
    return { status: "PASS", evidence }
  })

  // r6 + j: the model list and variants on a cold cache.
  await check(ctx, "r6-discovery", async () => {
    const models = (await ctx.get("/model")) ?? []
    const deepseek = models.find((model) => model.providerID === "vibe-agent" && (model.modelID ?? model.id) === "deepseek-v4-1-flash-1017")
    const vibeModels = models.filter((model) => model.providerID === "vibe-agent")
    run.models = { count: models.length, vibe: vibeModels.map((m) => ({ id: m.modelID ?? m.id, variants: (m.variants ?? []).map((v) => v.id) })) }
    const evidence =
      `cold cache (fresh XDG data home), catalogue reloaded after activation: ${providerUpdates(ctx.opencodeLog)} provider.updated; ` +
      `${vibeModels.length} vibe-agent models, deepseek variants=${deepseek ? (deepseek.variants ?? []).map((v) => v.id).join(",") : "missing"}`
    if (!deepseek) return { status: "FAIL", evidence }
    const ids = (deepseek.variants ?? []).map((v) => v.id)
    if (!ids.includes("high") || !ids.includes("low")) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })

  // b: usage after the first two turns.
  const second = await turn(ctx, s1, "Reply with exactly READY-2 and nothing else.")
  run.second = { messages: second.messages.length }
  const tokensAfterTwo = assistants(sorted(second.messages)).slice(-2).map((m) => m.tokens)
  await check(ctx, "b-context", async () => {
    const nonZero = tokensAfterTwo.filter((tokens) => tokens && (tokens.input > 0 || tokens.output > 0))
    const evidence = `assistant tokens after turn 2: ${JSON.stringify(tokensAfterTwo)}; session tokens ${JSON.stringify((await ctx.sessionOf(s1))?.tokens)}`
    if (nonZero.length < 1) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })

  // e: a fresh message on the idle session, and the new session's first turn, are not steered.
  await check(ctx, "e-idle", async () => {
    const steeredBefore = notesMatching(ctx.notes(), "turn.steered").length
    const idleTurn = await turn(ctx, s1, "Reply with exactly IDLE-OK and nothing else.")
    const steeredAfter = notesMatching(ctx.notes(), "turn.steered").length
    const answered = assistants(idleTurn.messages).some((message) => textOf(message).includes("IDLE-OK"))
    const evidence =
      `idle turn answered=${answered}; turn.steered ${steeredBefore}->${steeredAfter}; ` +
      `first-turn steers during the whole run=${steeredAfter - steeredBefore}`
    run.e = { answered, steeredBefore, steeredAfter }
    if (!answered) return { status: "FAIL", evidence }
    if (steeredAfter !== steeredBefore) return { status: "FAIL", evidence: `a turn.steered landed on a fresh idle message: ${evidence}` }
    // The first turn of the new session adopted the spare and must not have been steered by its own enqueue.
    const firstSteers = activationNotes.filter((note) => note.startsWith("turn.steered"))
    if (firstSteers.length > 0) return { status: "FAIL", evidence: `the first turn saw turn.steered: ${firstSteers.join(" | ")}` }
    return { status: "PASS", evidence }
  })

  // a: a steer during a running shell tool.
  await check(ctx, "a-steer", async () => {
    const steeredBefore = notesMatching(ctx.notes(), "turn.steered").length
    const { value, answered: askReplies } = await withAsks(ctx, s1, "once", async () => {
      const m1 = await ctx.post(s1, "Use your shell tool to run exactly this command: sleep 45. When it finishes, reply SLEEP-DONE.")
      if (m1.status >= 400) throw new Error(`prompt refused: ${m1.status}`)
      const shell = await waitForShellRunning(ctx, s1)
      const steeredAt = new Date()
      const endsBefore = ctx.endCount(s1)
      const m2 = await ctx.post(s1, "Stop what you are doing. Reply with exactly STEER-A-OK and nothing else.")
      await ctx.waitFor(() => ctx.endCount(s1) >= endsBefore + 2, { timeoutMs: 180000, intervalMs: 500, label: "the steered turn and its follow-up" })
      return { m1, m2, shell, steeredAt, endedAt: Date.now() }
    })
    const { m1, m2, shell, steeredAt, endedAt } = value
    const messages = await ctx.messagesOf(s1)
    const steered = notesMatching(ctx.notes(), "turn.steered").slice(steeredBefore)
    const m1Assistants = assistants(messages).filter(
      (message) => (message.time?.created ?? 0) >= (m1.json?.data?.time?.created ?? 0) && (message.time?.created ?? 0) < (m2.json?.data?.time?.created ?? Infinity),
    )
    const cancelledClean = m1Assistants.every((message) => message.error === undefined && message.finish !== "error")
    const answered = assistants(messages).some((message) => textOf(message).includes("STEER-A-OK"))
    const visible = messages.some((message) => message.type === "user" && message.text?.includes("STEER-A-OK"))
    const seconds = Math.round((endedAt - steeredAt.getTime()) / 100) / 10
    const evidence =
      `shell ${String(shell.name)} was running when the steer was posted; permission answers=${JSON.stringify(askReplies.map((entry) => entry.status))}; ` +
      `turn.steered notes=${steered.length} (${steered.map((entry) => entry.at).join(",")}); ` +
      `M1 assistants=${m1Assistants.length} finishes=${m1Assistants.map((m) => m.finish ?? "?").join(",")} errors=${m1Assistants.filter((m) => m.error).length}; ` +
      `steer answered=${answered}; steer message visible=${visible}; two turn ends in ${seconds}s`
    run.a = { steered, m1Assistants: m1Assistants.map((m) => ({ finish: m.finish, error: m.error })), answered, visible, seconds, askReplies }
    if (steered.length === 0) return { status: "FAIL", evidence }
    if (!answered || !visible) return { status: "FAIL", evidence }
    if (!cancelledClean) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })

  // g: two messages within a second, the second a steer.
  await check(ctx, "g-double", async () => {
    const steeredBefore = notesMatching(ctx.notes(), "turn.steered").length
    const refusedBefore = notesMatching(ctx.notes(), "permission.refused").length
    const { value } = await withAsks(ctx, s1, "once", async () => {
      const endsBefore = ctx.endCount(s1)
      const m1 = await ctx.post(s1, "Write a detailed 600-word essay about the history of the Agent Client Protocol. Start writing now.")
      const m1At = Date.now()
      await ctx.sleep(700)
      const m2 = await ctx.post(s1, "Reply with exactly STEER-G-OK and nothing else.", { delivery: "steer" })
      await ctx.waitFor(() => ctx.endCount(s1) >= endsBefore + 2, { timeoutMs: 180000, intervalMs: 400, label: "the double-message turns" })
      return { m1, m2, m1At }
    })
    const { m1, m2 } = value
    const messages = await ctx.messagesOf(s1)
    const steered = notesMatching(ctx.notes(), "turn.steered").slice(steeredBefore)
    const refused = notesMatching(ctx.notes(), "permission.refused").slice(refusedBefore)
    const answered = assistants(messages).some((message) => textOf(message).includes("STEER-G-OK"))
    const firstToken = assistants(messages)
      .filter((message) => (message.time?.created ?? 0) >= (m1.json?.data?.time?.created ?? 0) && (message.time?.created ?? 0) < (m2.json?.data?.time?.created ?? Infinity))
      .map((message) => message.time?.firstToken)
      .filter((value) => Number.isFinite(value))
    const steeredAt = steered.length > 0 ? Date.parse(steered[0].at) : undefined
    const afterFirstUpdate = steeredAt !== undefined && firstToken.length > 0 ? steeredAt >= firstToken[0] : undefined
    const evidence =
      `steer posted 0.7 s after M1; turn.steered=${steered.length} at ${steered.map((entry) => entry.at).join(",")}; ` +
      `M1 firstToken=${firstToken.join(",") || "none"}; steered after first update=${afterFirstUpdate}; ` +
      `permission.refused=${refused.length}; answered=${answered}`
    run.g = { steered, refused, answered, firstToken, steeredAfterFirstUpdate: afterFirstUpdate }
    if (steered.length === 0) return { status: "FAIL", evidence }
    if (refused.length > 0) return { status: "FAIL", evidence: `a permission ask was refused while steering: ${JSON.stringify(refused)}; ${evidence}` }
    if (!answered) return { status: "FAIL", evidence }
    if (afterFirstUpdate === false) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })

  // f: /vibe-usage as a steer interrupts, as a queue waits.
  await check(ctx, "f-command-delivery", async () => {
    const steerSteeredBefore = notesMatching(ctx.notes(), "turn.steered").length
    let steerAt
    await withAsks(ctx, s1, "once", async () => {
      await ctx.post(s1, "Use your shell tool to run exactly this command: sleep 45. When it finishes, reply F-STEER-DONE.")
      await waitForShellRunning(ctx, s1)
      const steerEnds = ctx.endCount(s1)
      steerAt = Date.now()
      await ctx.command(s1, "vibe-usage", "", { delivery: "steer" })
      await ctx.waitFor(() => ctx.endCount(s1) >= steerEnds + 2, { timeoutMs: 180000, intervalMs: 500, label: "the steered command and its turn" })
    })
    const afterSteer = await ctx.messagesOf(s1)
    const steered = notesMatching(ctx.notes(), "turn.steered").slice(steerSteeredBefore)
    const steerAnswer = assistants(sorted(afterSteer)).filter((message) => (message.time?.created ?? 0) >= steerAt).slice(-1)[0]
    const steerText = steerAnswer ? textOf(steerAnswer) : ""

    const steeredBeforeQueue = notesMatching(ctx.notes(), "turn.steered").length
    const delayedAt = Date.now()
    let queueAt
    await withAsks(ctx, s1, "once", async () => {
      await ctx.post(s1, "Use your shell tool to run exactly this command: sleep 30. When it finishes, reply F-QUEUE-DONE.")
      await waitForShellRunning(ctx, s1)
      const queueEnds = ctx.endCount(s1)
      queueAt = Date.now()
      await ctx.command(s1, "vibe-usage", "", { delivery: "queue" })
      await ctx.waitFor(() => ctx.endCount(s1) >= queueEnds + 2, { timeoutMs: 240000, intervalMs: 500, label: "the queued command and its turn" })
    })
    const afterQueue = await ctx.messagesOf(s1)
    const steeredQueue = notesMatching(ctx.notes(), "turn.steered").slice(steeredBeforeQueue)
    const queueAnswer = assistants(sorted(afterQueue)).filter((message) => (message.time?.created ?? 0) >= queueAt).slice(-1)[0]
    const queueText = queueAnswer ? textOf(queueAnswer) : ""
    const runningTurnAssistant = assistants(sorted(afterQueue))
      .filter((message) => (message.time?.created ?? 0) >= delayedAt && (message.time?.created ?? 0) < queueAt && (message.finish ?? "") !== "tool-calls")
      .slice(-1)[0]
    const queueWaited =
      queueAnswer !== undefined && runningTurnAssistant !== undefined
        ? (queueAnswer.time?.created ?? 0) >= (runningTurnAssistant.time?.completed ?? runningTurnAssistant.time?.created ?? 0)
        : undefined
    const evidence =
      `steer: turn.steered=${steered.length}, answer starts "${steerText.slice(0, 120).replace(/\n/g, " ")}"; ` +
      `queue: turn.steered=${steeredQueue.length}, answer starts "${queueText.slice(0, 120).replace(/\n/g, " ")}", ` +
      `queued answer after the running turn=${queueWaited}`
    run.f = { steered: steered.length, steerText, steeredQueue: steeredQueue.length, queueText, queueWaited }
    if (steered.length === 0) return { status: "FAIL", evidence }
    if (steeredQueue.length > 0) return { status: "FAIL", evidence: `a queued command steered the turn: ${evidence}` }
    if (steerText.trim().length === 0 || queueText.trim().length === 0) return { status: "FAIL", evidence }
    if (queueWaited === false) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })

  // c: the four Vibe commands answer.
  await check(ctx, "c-commands", async () => {
    const results = {}
    for (const [name, args] of [["vibe-usage", ""], ["vibe-mcp", "status"], ["vibe-reload", ""], ["vibe-log", ""]]) {
      const result = await commandTurn(ctx, s1, name, args)
      const latest = assistants(result.messages).slice(-1)[0]
      results[name] = { status: result.sent.status, text: latest ? textOf(latest).slice(0, 400) : "" }
    }
    const evidence = Object.entries(results)
      .map(([name, value]) => `${name} status ${value.status}: "${value.text.replace(/\n/g, " ").slice(0, 140)}"`)
      .join(" | ")
    run.c = results
    const empty = Object.entries(results).filter(([, value]) => value.text.trim().length === 0)
    if (empty.length > 0) return { status: "FAIL", evidence: `no answer from ${empty.map(([name]) => name).join(",")}; ${evidence}` }
    return { status: "PASS", evidence }
  })

  // k: /vibe-mcp status with an attachment still submits.
  await check(ctx, "k-command-attachment", async () => {
    const file = `${String(ctx.work).replaceAll("\\", "/")}/notes/architecture.md`
    const result = await commandTurn(ctx, s1, "vibe-mcp", "status", {
      files: [{ uri: `file:///${file}`, name: "architecture.md" }],
    })
    const latest = assistants(result.messages).slice(-1)[0]
    const text = latest ? textOf(latest) : ""
    const evidence = `POST command with a file attachment: status ${result.sent.status}; answer "${text.replace(/\n/g, " ").slice(0, 180)}"`
    run.k = { status: result.sent.status, text }
    if (result.sent.status >= 400) return { status: "FAIL", evidence }
    if (text.trim().length === 0) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })

  // h: a steer while an approval dialog is open.
  await check(ctx, "h-steer-permission", async () => {
    const s3 = await ctx.createSession("t9-permission")
    await ctx.setModel(s3)
    const pendingTurn = await ctx.post(s3, "Use your shell tool to run exactly this command: echo H-MUST-NOT-RUN. Then reply H-DONE.")
    if (pendingTurn.status >= 400) throw new Error(`prompt refused: ${pendingTurn.status}`)
    const pending = await pendingUntil(ctx, s3)
    const endsBefore = ctx.endCount(s3)
    const steeredBefore = notesMatching(ctx.notes(), "turn.steered").length
    const steer = await ctx.post(s3, "Reply with exactly H-STEER-OK and nothing else.", { delivery: "steer" })
    await ctx.waitFor(() => ctx.endCount(s3) >= endsBefore + 2, { timeoutMs: 180000, intervalMs: 500, label: "the permission turn and its follow-up" })
    await noPending(ctx, s3, 60000)
    const messages = await ctx.messagesOf(s3)
    const steered = notesMatching(ctx.notes(), "turn.steered").slice(steeredBefore)
    const answered = assistants(messages).some((message) => textOf(message).includes("H-STEER-OK"))
    const shellParts = assistants(messages).flatMap((message) => toolsOf(message)).filter((part) => String(part.name ?? "").includes("shell"))
    const ran = shellParts.some((part) => part.state?.status === "completed" && toolText(part).includes("H-MUST-NOT-RUN"))
    const evidence =
      `pending ask ${pending.map((request) => `${request.action}:${JSON.stringify(request.resources)}`).join(",")} ` +
      `while steering; turn.steered=${steered.length}; pending after=${(await ctx.pendingPermissions(s3)).length}; ` +
      `shell completed with the marker=${ran}; follow-up answered=${answered}; steer status ${steer.status}`
    run.h = { pending: pending.map((r) => ({ action: r.action, resources: r.resources })), steered: steered.length, ran, answered }
    if (pending.length === 0) return { status: "FAIL", evidence: "no approval dialog was published" }
    if (steered.length === 0) return { status: "FAIL", evidence }
    if (ran) return { status: "FAIL", evidence: "the tool ran after the steer" }
    if (!answered) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })

  // i + r1 + j + l: delegation to a vibe-agent child, park and continuation, usage across the park.
  await check(ctx, "i-vibe-child", async () => {
    const endsBefore = ctx.endCount(s1)
    const parkedBefore = notesMatching(ctx.notes(), "park.injected").length
    const promptText =
      'Use the subagent host tool now (mcp_opencode_host.subagent) with agent "general" and model ' +
      '"vibe-agent/deepseek-v4-1-flash-1017#low", prompt "Reply with exactly VIBE-CHILD-OK and nothing else." ' +
      "Do not wait for it. End your turn with VIBE-PARENT-DONE."
    const sent = await ctx.post(s1, promptText)
    if (sent.status >= 400) throw new Error(`prompt refused: ${sent.status}`)
    await withAsks(ctx, s1, "once", () => ctx.waitNote((note) => note.startsWith("park.injected"), 180000, 0))
    const child = await ctx.waitFor(
      async () => {
        const sessions = (await ctx.get("/session")) ?? []
        return sessions.find((session) => session.parentID === s1)
      },
      { timeoutMs: 180000, intervalMs: 1000, label: "a child session" },
    )
    await ctx.waitFor(
      () => ctx.notes().some((entry) => entry.note.startsWith("child.adopted") && entry.note.includes(child.id)),
      { timeoutMs: 180000, intervalMs: 400, label: "the child's child.adopted" },
    )
    const procsAtAdoption = await ctx.processes()
    const rootsAtAdoption = procsAtAdoption.mine.filter((row) => row.name.toLowerCase() === "vibe-acp.exe")
    const childReply = await waitForAssistantText(ctx, child.id, "VIBE-CHILD-OK", 240000)
    await ctx.waitFor(() => ctx.endCount(s1) > endsBefore, { timeoutMs: 240000, intervalMs: 700, label: "the parent turn after the park" })
    const messages = await ctx.messagesOf(s1)
    const childNotes = ctx.notes().filter((entry) => entry.note.includes(child.id))
    const adoptedChild = childNotes.filter((entry) => entry.note.startsWith("child.adopted"))
    const startedChild = childNotes.filter((entry) => entry.note.startsWith("child.started"))
    const spareSnapshots = [{ after: "child.adopted", roots: rootsAtAdoption.length, pids: rootsAtAdoption.map((row) => row.pid) }]
    const resolved = notesMatching(ctx.notes(), "park.resolved")
    const parkAssistants = turnAssistants(messages, sent)
    const parkedStep = parkAssistants.find((message) => (message.finish ?? "") === "tool-calls")
    const continuation = parkAssistants.find((message) => (message.finish ?? "") !== "tool-calls")
    const evidence =
      `park.injected=${notesMatching(ctx.notes(), "park.injected").length - parkedBefore}; child ${child.id} ` +
      `model ${JSON.stringify(child.model)} answered "${textOf(childReply).slice(0, 60)}"; child.adopted=${adoptedChild.length} child.started=${startedChild.length}; ` +
      `park.resolved=${resolved.length}; parent parked step tokens=${JSON.stringify(parkedStep?.tokens)}; ` +
      `continuation tokens=${JSON.stringify(continuation?.tokens)}; parent replied VIBE-PARENT-DONE=` +
      `${assistants(messages).some((message) => textOf(message).includes("VIBE-PARENT-DONE"))}; roots after adoption=${JSON.stringify(spareSnapshots)}`
    run.i = {
      child: { id: child.id, model: child.model },
      adoptedChild: adoptedChild.length,
      startedChild: startedChild.length,
      parkResolved: resolved.length,
      parkedTokens: parkedStep?.tokens,
      continuationTokens: continuation?.tokens,
      rootsAfterAdoption: spareSnapshots,
    }
    if (adoptedChild.length !== 1 || startedChild.length !== 0) return { status: "FAIL", evidence }
    if (resolved.length === 0) return { status: "FAIL", evidence }
    if (!parkedStep || !parkedStep.tokens || parkedStep.tokens.output === 0) return { status: "FAIL", evidence: `no non-zero usage on the parked step; ${evidence}` }
    if (!continuation) return { status: "FAIL", evidence: `no continuation request after the park; ${evidence}` }
    // Double counting would show the parked step's output repeated whole on the continuation.
    const doubled = continuation.tokens && parkedStep.tokens && continuation.tokens.output >= parkedStep.tokens.output && parkedStep.tokens.output > 0 && continuation.tokens.output > 200
    if (doubled) return { status: "FAIL", evidence: `the continuation looks like the parked output counted twice; ${evidence}` }
    return { status: "PASS", evidence }
  })

  // o: retry notices, if Vibe retried at all.
  await check(ctx, "o-retry", async () => {
    const text = ctx
      .notes()
      .map((entry) => entry.note)
      .join("\n")
    const transcripts = fs.existsSync(`${ctx.runDir}/transcript.jsonl`) ? fs.readFileSync(`${ctx.runDir}/transcript.jsonl`, "utf8") : ""
    const seen = /\[Vibe is retrying:/.test(text) || /\[Vibe is retrying:/.test(transcripts)
    const evidence = seen ? "a [Vibe is retrying: ...] line was observed" : "Vibe retried no model call in this run, so the notice could not be observed"
    return { status: seen ? "PASS" : "NOT-RUN", evidence }
  })

  // ---- S2: plan, tools, rejection ---------------------------------------------------------
  const s2 = await ctx.createSession("t9-tools")
  run.tools = s2
  await ctx.setModel(s2)

  // d: Vibe's own plan reaches OpenCode's todo panel as a settled todowrite part.
  await check(ctx, "d-todo", async () => {
    const { value: done } = await withAsks(ctx, s2, "once", () =>
      turn(
        ctx,
        s2,
        "Use your own todo tool (not mcp_opencode_host.todowrite) to create a plan with exactly three items: alpha pending, beta pending, gamma pending. Then reply PLAN-DONE.",
      ),
    )
    const parts = ctx.dbParts(s2).filter((part) => String(part.id).startsWith("vibe-plan-"))
    const withTodos = parts.filter((part) => Array.isArray(part.data?.state?.input?.todos ?? part.data?.input?.todos))
    const evidence =
      `plan parts=${parts.length}; with a todos array=${withTodos.length}; ids=${parts.map((part) => part.id).join(",")}; ` +
      `first=${JSON.stringify(parts[0]?.data?.state?.input?.todos ?? parts[0]?.data?.input?.todos ?? null).slice(0, 300)}; ` +
      `PLAN-DONE answered=${assistants(done.messages).some((message) => textOf(message).includes("PLAN-DONE"))}`
    run.d = { parts: parts.map((part) => ({ id: part.id, todos: part.data?.state?.input?.todos ?? part.data?.input?.todos })) }
    if (withTodos.length === 0) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })

  // m: a plan written before a steer is not duplicated by the next turn.
  await check(ctx, "m-plan-steer", async () => {
    const idsBefore = ctx.dbParts(s2).map((part) => part.id)
    let planPartsNow
    let steeredBefore
    await withAsks(ctx, s2, "once", async () => {
      await ctx.post(s2, "Use your own todo tool (not mcp_opencode_host.todowrite) to replace the plan with exactly two items: alpha pending, beta pending. Then use your shell tool to run exactly: sleep 40.")
      await ctx.waitFor(
        () => ctx.dbParts(s2).some((part) => String(part.id).startsWith("vibe-plan-")),
        { timeoutMs: 90000, intervalMs: 700, label: "a plan update before the steer" },
      )
      await waitForShellRunning(ctx, s2)
      planPartsNow = ctx.dbParts(s2).filter((part) => String(part.id).startsWith("vibe-plan-"))
      steeredBefore = notesMatching(ctx.notes(), "turn.steered").length
      const endsBefore = ctx.endCount(s2)
      await ctx.post(s2, "Cancel and reply with exactly STEER-M-OK and nothing else.", { delivery: "steer" })
      await ctx.waitFor(() => ctx.endCount(s2) >= endsBefore + 2, { timeoutMs: 180000, intervalMs: 500, label: "the plan steer" })
    })
    await turn(ctx, s2, "Reply with exactly M-NEXT-OK and nothing else.")
    const idsAfter = ctx.dbParts(s2).map((part) => part.id)
    const steered = notesMatching(ctx.notes(), "turn.steered").slice(steeredBefore)
    const planAfter = idsAfter.filter((id) => planPartsNow.some((part) => part.id === id))
    const evidence =
      `turn.steered=${steered.length}; plan parts before the steer=${planPartsNow.length} (${planPartsNow.map((part) => part.id).join(",")}); ` +
      `plan parts after the next turn=${planAfter.length}; duplicated ids=${idsAfter.length - new Set(idsAfter).size}`
    run.m = { steered: steered.length, before: planPartsNow.map((part) => part.id), after: planAfter, duplicated: idsAfter.length - new Set(idsAfter).size, idsBefore: idsBefore.length }
    if (steered.length === 0) return { status: "FAIL", evidence }
    if (planPartsNow.length === 0) return { status: "FAIL", evidence: `Vibe wrote no plan before the steer; ${evidence}` }
    if (planAfter.length !== planPartsNow.length) return { status: "FAIL", evidence }
    if (idsAfter.length !== new Set(idsAfter).size) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })

  // r3: a permission ask reaches OpenCode; rejecting it refuses the tool.
  await check(ctx, "r3-reject", async () => {
    const endsBefore = ctx.endCount(s2)
    await ctx.post(s2, "Use your shell tool to run exactly this command: echo R3-REJECTED-MARKER. Then reply R3-DONE.")
    const pending = await pendingUntil(ctx, s2)
    const answeredBefore = notesMatching(ctx.notes(), "permission.answered").length
    const reply = await ctx.replyPermission(s2, pending[0].id, "reject", "the live run refuses this tool")
    await ctx.waitFor(() => ctx.endCount(s2) > endsBefore, { timeoutMs: 180000, intervalMs: 500, label: "the rejected turn" })
    const messages = await ctx.messagesOf(s2)
    const answered = notesMatching(ctx.notes(), "permission.answered").slice(answeredBefore)
    const shellParts = assistants(messages).flatMap((message) => toolsOf(message)).filter((part) => String(part.name ?? "").includes("shell"))
    const ran = shellParts.some((part) => part.state?.status === "completed" && toolText(part).includes("R3-REJECTED-MARKER"))
    const evidence =
      `ask ${pending[0].action}:${JSON.stringify(pending[0].resources)}; reply status ${reply.status}; ` +
      `permission.answered=${JSON.stringify(answered.map((entry) => entry.note))}; shell completed with the marker=${ran}`
    run.r3 = { ask: pending[0], reply: reply.status, answered: answered.map((entry) => entry.note), ran }
    if (answered.length === 0) return { status: "FAIL", evidence }
    if (!/rejected|denied/.test(answered[0].note)) return { status: "FAIL", evidence }
    if (ran) return { status: "FAIL", evidence: "the rejected tool ran" }
    return { status: "PASS", evidence }
  })

  // ---- r4/b: restart, session/load, usage after load --------------------------------------
  const beforeRestart = await ctx.messagesOf(s1)
  const beforeIds = new Set(beforeRestart.map((message) => message.id))
  const beforeCount = beforeRestart.length
  const beforeAssistantCount = assistants(beforeRestart).length
  await ctx.restart()
  await check(ctx, "r4-restart", async () => {
    const loadedWindow = ctx.noteIndex()
    const existing = await ctx.sessionOf(s1)
    const result = await turn(ctx, s1, "Reply with exactly AFTER-RESTART-OK and nothing else.", { timeoutMs: 300000 })
    const messages = result.messages
    const notesAfter = ctx.notes().slice(loadedWindow).map((entry) => entry.note)
    const loaded = notesAfter.filter((note) => note.startsWith("session.loaded") && note.includes(s1))
    const created = notesAfter.filter((note) => note.startsWith("session.created") && note.includes(s1))
    const restarted = notesAfter.filter((note) => note.startsWith("session.restarted") && note.includes(s1))
    const assistantCount = assistants(messages).length
    const newest = assistants(sorted(messages)).slice(-1)[0]
    const answered = newest !== undefined && textOf(newest).includes("AFTER-RESTART-OK")
    const duplicates = messages.length - new Set(messages.map((message) => message.id)).size
    const evidence =
      `session existed before the restart=${existing !== undefined}; notes: session.loaded=${loaded.length}, session.created=${created.length}, session.restarted=${restarted.length}; ` +
      `messages ${beforeCount}->${messages.length}, duplicate ids=${duplicates}; assistant ${beforeAssistantCount}->${assistantCount}; ` +
      `newest finish=${newest?.finish ?? "?"} tokens=${JSON.stringify(newest?.tokens)}; answered=${answered}`
    run.r4 = {
      loaded: loaded.length,
      created: created.length,
      restarted: restarted.length,
      beforeCount,
      afterCount: messages.length,
      duplicates,
      tokens: newest?.tokens,
      answered,
    }
    if (loaded.length === 0) return { status: "FAIL", evidence: "the reopened session was not loaded with session/load" }
    if (created.length > 0 || restarted.length > 0) return { status: "FAIL", evidence }
    if (beforeIds.size > 0 && ![...beforeIds].every((id) => messages.some((message) => message.id === id))) {
      return { status: "FAIL", evidence: `a pre-restart message disappeared; ${evidence}` }
    }
    if (duplicates > 0) return { status: "FAIL", evidence }
    if (!answered) return { status: "FAIL", evidence }
    if (!newest?.tokens || newest.tokens.input === 0) return { status: "FAIL", evidence: `no usage after session/load; ${evidence}` }
    return { status: "PASS", evidence }
  })

  // b again: the ring is non-zero after the load (the same message the check above read).
  await check(ctx, "b-after-load", async () => {
    const messages = await ctx.messagesOf(s1)
    const newest = assistants(sorted(messages)).slice(-1)[0]
    const session = await ctx.sessionOf(s1)
    const evidence = `newest assistant tokens=${JSON.stringify(newest?.tokens)}; session tokens=${JSON.stringify(session?.tokens)}`
    if (!newest?.tokens || newest.tokens.input === 0) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })

  // ---- r5: lineage restart ----------------------------------------------------------------
  await check(ctx, "r5-lineage", async () => {
    const messages = await ctx.messagesOf(s1)
    const users = sorted(messages).filter((message) => message.type === "user")
    // An earlier message that the next request will no longer extend.
    const target = users[Math.max(0, users.length - 3)]
    const staged = await ctx.api("POST", `/session/${s1}/revert/stage`, { messageID: target.id, files: false })
    const before = ctx.noteIndex()
    const result = await turn(ctx, s1, "Reply with exactly LINEAGE-OK and nothing else.", { timeoutMs: 300000 })
    const notesAfter = ctx.notes().slice(before)
    const restarted = notesAfter.filter((entry) => entry.note.startsWith("session.restarted") && entry.note.includes(s1))
    const seeded = notesAfter.filter((entry) => entry.note.startsWith("session.created") || entry.note.startsWith("session.loaded"))
    const notice = assistants(result.messages).some((message) => textOf(message).includes("<opencode-notice>") && textOf(message).includes("The Vibe session was restarted"))
    const answered = assistants(result.messages).some((message) => textOf(message).includes("LINEAGE-OK"))
    const evidence =
      `reverted ${target.id} (stage status ${staged.status}); session.restarted=${JSON.stringify(restarted.map((entry) => entry.note))}; ` +
      `session.created/loaded=${JSON.stringify(seeded.map((entry) => entry.note))}; notice visible=${notice}; answered=${answered}`
    run.r5 = { target: target.id, stageStatus: staged.status, restarted, seeded, notice, answered }
    if (restarted.length === 0) return { status: "FAIL", evidence }
    if (!/reason":"lineage"/.test(restarted[0].note)) return { status: "FAIL", evidence }
    if (!notice) return { status: "FAIL", evidence: "the restart notice did not appear" }
    if (!answered) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })

  // ---- i: idle spare CPU + quitting ------------------------------------------------------
  await check(ctx, "i-spare-cpu", async () => {
    const procs = await ctx.processes()
    const roots = procs.mine.filter((row) => row.name.toLowerCase() === "vibe-acp.exe")
    const samples = []
    for (const root of roots) samples.push({ pid: root.pid, cpu: await ctx.cpuPercent(root.pid, 2000) })
    const evidence = `root vibe-acp processes=${roots.length}; 2 s CPU samples=%${samples.map((s) => `${s.pid}:${s.cpu === undefined ? "?" : s.cpu.toFixed(2)}`).join(", ")}`
    run.spareCpu = samples
    // One adopted child per live session plus one spare; an idle spare is the cheapest of them.
    const idle = samples.filter((sample) => sample.cpu !== undefined && sample.cpu < 1)
    if (samples.length === 0) return { status: "NOT-RUN", evidence }
    if (idle.length === 0) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })
}

// ------------------------------------------------------------------------------ bridge-off

async function bridgeOff(ctx) {
  const run = {}
  ctx.attach("bridgeOff", run)
  const s1 = await ctx.createSession("t9-off")
  run.session = s1
  await ctx.setModel(s1)
  const notesAtActivation = ctx.noteIndex()
  await firstTurn(ctx, s1, "Reply with exactly OFF-READY and nothing else.")
  const notes = ctx.notes()
  const warmed = notesMatching(notes, "child.warmed")
  const started = notesMatching(notes, "child.started")
  const advertised = notesMatching(notes, "tools.advertised")
  const procs = await ctx.processes()
  const roots = procs.mine.filter((row) => row.name.toLowerCase() === "vibe-acp.exe")
  run.activation = { notes: notes.slice(notesAtActivation).map((entry) => entry.note), warmed, started, advertised, roots }
  await check(ctx, "n-prestart-off", async () => {
    const evidence = `prestart=false: child.warmed=${warmed.length}; child.started=${started.length}; root vibe-acp=${roots.length} (pids ${roots.map((row) => row.pid).join(",")})`
    if (warmed.length > 0) return { status: "FAIL", evidence: `a spare was warmed with prestart off; ${evidence}` }
    return { status: "PASS", evidence }
  })
  await check(ctx, "n-bridge-off", async () => {
    const dbText = (() => {
      try {
        return JSON.stringify(ctx.db("select data from session_part")) + JSON.stringify(ctx.db("select data from session_message"))
      } catch {
        return ""
      }
    })()
    const inLogs = /"wakes"|wakes/.test(dbText)
    const wakesNotes = notesMatching(notes, "wake.enqueued")
    const advertisedNow = notesMatching(ctx.notes(), "tools.advertised")
    const evidence =
      `hostTools=[]: tools.advertised=${advertisedNow.length}; wake.enqueued=${wakesNotes.length}; ` +
      `a "wakes" provider option in stored data=${inLogs}; session.tools received=${JSON.stringify(notesMatching(ctx.notes(), "tools.received").map((entry) => noteJson(entry.note)?.tools))}`
    run.bridgeOff = { advertised: advertisedNow.length, wakeEnqueued: wakesNotes.length, wakesInData: inLogs }
    if (advertisedNow.length > 0) return { status: "FAIL", evidence: "host tools were advertised with the bridge off" }
    if (wakesNotes.length > 0) return { status: "FAIL", evidence }
    if (inLogs) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })
  await check(ctx, "n-steering", async () => {
    let steeredBefore
    await withAsks(ctx, s1, "once", async () => {
      await ctx.post(s1, "Use your shell tool to run exactly this command: sleep 40. When it finishes, reply OFF-SLEEP-DONE.")
      await waitForShellRunning(ctx, s1)
      steeredBefore = notesMatching(ctx.notes(), "turn.steered").length
      const endsBefore = ctx.endCount(s1)
      await ctx.post(s1, "Stop and reply with exactly OFF-STEER-OK and nothing else.", { delivery: "steer" })
      await ctx.waitFor(() => ctx.endCount(s1) >= endsBefore + 2, { timeoutMs: 180000, intervalMs: 500, label: "the off steer" })
    })
    const messages = await ctx.messagesOf(s1)
    const steered = notesMatching(ctx.notes(), "turn.steered").slice(steeredBefore)
    const answered = assistants(messages).some((message) => textOf(message).includes("OFF-STEER-OK"))
    const evidence = `turn.steered=${steered.length}; answered=${answered}; steers seen=${steered.map((entry) => entry.at).join(",")}`
    run.steering = { steered: steered.length, answered }
    if (steered.length === 0 || !answered) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })
}

// -------------------------------------------------------------------------------- recheck

/** Vibe's own answers for the four registered commands (vibe/acp/commands/controller.py). */
const EXPECTED_COMMAND_OUTPUT = {
  "vibe-usage": /Vibe plan: \d+% used|Sign in to Mistral|billed per use|No Vibe plan usage/i,
  "vibe-mcp": /### MCP auth status|No MCP servers configured/i,
  "vibe-reload": /Configuration reloaded|Failed to reload config/i,
  "vibe-log": /## Current Log Directory|Session logging is disabled/i,
}
/** Prose that says the command was read as chat, so a shape match is not enough on its own. */
const COMMAND_PROSE = /isn't a command|is not a command|don't have a usage report|I can inspect|isn't available to me/i

const lastAssistantSince = (messages, at) =>
  assistants(sorted(messages))
    .filter((message) => (message.time?.created ?? 0) >= at)
    .slice(-1)[0]

/**
 * The targeted re-check of 03eab99 on one server lifetime. Each command is sent alone to an
 * idle session with `queue`, so no open turn can steal its answer; the attachment rides on
 * a warmed session; the failing-tool question is a plain prompt, which is what it asks about.
 */
async function recheck(ctx) {
  const run = {}
  ctx.attach("recheck", run)
  const s1 = await ctx.createSession("t9-recheck")
  run.session = s1
  await ctx.setModel(s1)
  await firstTurn(ctx, s1, "Reply with exactly READY-R and nothing else.")

  // c: every command answers with Vibe's own output and its turn ends.
  await check(ctx, "c-commands", async () => {
    const results = {}
    for (const [name, args] of [["vibe-usage", ""], ["vibe-mcp", "status"], ["vibe-reload", ""], ["vibe-log", ""]]) {
      const at = Date.now()
      const endsBefore = ctx.endCount(s1)
      const sent = await ctx.command(s1, name, args, { delivery: "queue" })
      let ended = true
      try {
        await ctx.waitFor(() => ctx.endCount(s1) > endsBefore, { timeoutMs: 90000, intervalMs: 700, label: `${name} turn end` })
      } catch {
        ended = false
      }
      const answer = lastAssistantSince(await ctx.messagesOf(s1), at)
      const text = answer ? textOf(answer) : ""
      results[name] = {
        status: sent.status,
        ended,
        matched: EXPECTED_COMMAND_OUTPUT[name].test(text),
        prose: COMMAND_PROSE.test(text),
        finish: answer?.finish ?? null,
        text: text.slice(0, 400),
      }
    }
    const evidence = Object.entries(results)
      .map(
        ([name, value]) =>
          `${name}: status ${value.status}, turn.ended=${value.ended}, finish=${value.finish}, ` +
          `command output=${value.matched}, prose=${value.prose}, "${value.text.replace(/\n/g, " ").slice(0, 130)}"`,
      )
      .join(" | ")
    run.c = results
    const wrong = Object.entries(results)
      .filter(([, value]) => !value.matched || value.prose || !value.ended)
      .map(([name]) => name)
    if (wrong.length > 0) return { status: "FAIL", evidence: `${wrong.join(", ")}: ${evidence}` }
    return { status: "PASS", evidence }
  })

  // k: a command with a file attachment still executes.
  const s2 = await ctx.createSession("t9-recheck-attachment")
  run.attachmentSession = s2
  await ctx.setModel(s2)
  await firstTurn(ctx, s2, "Reply with exactly READY-K and nothing else.")
  await check(ctx, "k-command-attachment", async () => {
    const file = `${String(ctx.work).replaceAll("\\", "/")}/notes/architecture.md`
    const at = Date.now()
    const endsBefore = ctx.endCount(s2)
    const sent = await ctx.command(s2, "vibe-mcp", "status", {
      delivery: "queue",
      files: [{ uri: `file:///${file}`, name: "architecture.md" }],
    })
    let ended = true
    try {
      await ctx.waitFor(() => ctx.endCount(s2) > endsBefore, { timeoutMs: 90000, intervalMs: 700, label: "the attachment command turn end" })
    } catch {
      ended = false
    }
    const answer = lastAssistantSince(await ctx.messagesOf(s2), at)
    const text = answer ? textOf(answer) : ""
    const matched = EXPECTED_COMMAND_OUTPUT["vibe-mcp"].test(text)
    const evidence =
      `POST command with ${file}: status ${sent.status}, turn.ended=${ended}, finish=${answer?.finish ?? "?"}, ` +
      `command output=${matched}, "${text.replace(/\n/g, " ").slice(0, 200)}"`
    run.k = { status: sent.status, ended, matched, text }
    if (sent.status >= 400) return { status: "FAIL", evidence }
    if (!ended || !matched) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })

  // f: a command sent as a steer interrupts the running turn and answers as a command.
  await check(ctx, "f-command-steer", async () => {
    const steeredBefore = notesMatching(ctx.notes(), "turn.steered").length
    let at
    let shell
    await withAsks(ctx, s1, "once", async () => {
      const posted = await ctx.post(s1, "Use your shell tool to run exactly this command: sleep 25. When it finishes, reply F-SLEEP-DONE.")
      if (posted.status >= 400) throw new Error(`prompt refused: ${posted.status}`)
      shell = await waitForShellRunning(ctx, s1, 90000)
      const endsBefore = ctx.endCount(s1)
      at = Date.now()
      const sent = await ctx.command(s1, "vibe-usage", "", { delivery: "steer" })
      if (sent.status >= 400) throw new Error(`steered command refused: ${sent.status}`)
      await ctx.waitFor(() => ctx.endCount(s1) >= endsBefore + 2, { timeoutMs: 120000, intervalMs: 500, label: "the steered command and its turn" })
    })
    const answer = lastAssistantSince(await ctx.messagesOf(s1), at)
    const text = answer ? textOf(answer) : ""
    const steered = notesMatching(ctx.notes(), "turn.steered").slice(steeredBefore)
    const matched = EXPECTED_COMMAND_OUTPUT["vibe-usage"].test(text)
    const evidence =
      `shell ${String(shell.name)} running at the steer; turn.steered=${steered.length} (${steered.map((entry) => entry.at).join(",")}); ` +
      `command output=${matched}, prose=${COMMAND_PROSE.test(text)}, "${text.replace(/\n/g, " ").slice(0, 160)}"`
    run.f = { steered: steered.length, matched, text }
    if (steered.length === 0) return { status: "FAIL", evidence }
    if (!matched) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })

  // a-steer: the same steer with an ordinary message still works.
  await check(ctx, "a-steer", async () => {
    const steeredBefore = notesMatching(ctx.notes(), "turn.steered").length
    let shell
    await withAsks(ctx, s1, "once", async () => {
      const m1 = await ctx.post(s1, "Use your shell tool to run exactly this command: sleep 20. When it finishes, reply A-SLEEP-DONE.")
      if (m1.status >= 400) throw new Error(`prompt refused: ${m1.status}`)
      shell = await waitForShellRunning(ctx, s1, 90000)
      const endsBefore = ctx.endCount(s1)
      const m2 = await ctx.post(s1, "Stop what you are doing. Reply with exactly STEER-R-OK and nothing else.")
      if (m2.status >= 400) throw new Error(`steer refused: ${m2.status}`)
      await ctx.waitFor(() => ctx.endCount(s1) >= endsBefore + 2, { timeoutMs: 120000, intervalMs: 500, label: "the message steer and its follow-up" })
    })
    const messages = await ctx.messagesOf(s1)
    const steered = notesMatching(ctx.notes(), "turn.steered").slice(steeredBefore)
    const answered = assistants(messages).some((message) => textOf(message).includes("STEER-R-OK"))
    const evidence = `shell ${String(shell.name)} running at the steer; turn.steered=${steered.length}; answered=${answered}`
    run.a = { steered: steered.length, answered }
    if (steered.length === 0 || !answered) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })

  // An ordinary follow-up on the idle session still starts and settles its own turn.
  await check(ctx, "follow-up", async () => {
    const result = await turn(ctx, s1, "Reply with exactly FOLLOW-UP-OK and nothing else.", { timeoutMs: 120000 })
    const answered = assistants(result.messages).some((message) => textOf(message).includes("FOLLOW-UP-OK"))
    const evidence = `follow-up answered=${answered}; finish=${lastAssistantSince(result.messages, 0)?.finish ?? "?"}`
    run.followUp = { answered }
    if (!answered) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })

  // p: a plain prompt whose shell command fails must still end its turn and answer.
  await checkFailingTool(ctx, s1, run)
}

/**
 * The open question from the previous live run: a plain prompt asks for a shell command that
 * fails, and the turn must still end and answer. Nothing steers it.
 */
async function checkFailingTool(ctx, sessionID, run) {
  await check(ctx, "p-failing-tool", async () => {
    const endsBefore = ctx.endCount(sessionID)
    let settled
    let ended = false
    let completedAt
    let endedAt
    let postedAt
    await withAsks(ctx, sessionID, "once", async () => {
      const posted = await ctx.post(
        sessionID,
        "Use your shell tool to run exactly this command: ls /definitely/missing/dir. When it fails, reply with exactly P-TOOL-OK and nothing else.",
      )
      if (posted.status >= 400) throw new Error(`prompt refused: ${posted.status}`)
      postedAt = posted.json?.data?.time?.created ?? Date.now()
      try {
        settled = await ctx.waitFor(
          async () => {
            const messages = await ctx.messagesOf(sessionID)
            const parts = assistants(messages)
              .flatMap((message) => toolsOf(message))
              // Only this prompt's tool calls: a steered check above can leave its own
              // interrupted shell part in the same session.
              .filter(
                (part) =>
                  isShellPart(part) &&
                  part.state?.status !== "running" &&
                  part.state?.status !== "pending" &&
                  (part.time?.created ?? 0) >= postedAt,
              )
            return parts.length > 0 ? parts[parts.length - 1] : undefined
          },
          { timeoutMs: 120000, intervalMs: 500, label: "the failing shell tool to settle" },
        )
      } catch {
        return
      }
      completedAt = settled.time?.completed
      try {
        await ctx.waitFor(() => ctx.endCount(sessionID) > endsBefore, { timeoutMs: 120000, intervalMs: 400, label: "the turn to end after the failing tool" })
        ended = true
      } catch {
        ended = false
      }
      const endNote = ctx
        .notes()
        .filter((entry) => entry.note.startsWith("turn.ended ") && entry.note.includes(`"sessionID":"${sessionID}"`))
        .slice(-1)[0]
      endedAt = endNote === undefined ? undefined : Date.parse(endNote.at)
    })
    const messages = await ctx.messagesOf(sessionID)
    const answered = assistants(messages).some((message) => textOf(message).includes("P-TOOL-OK"))
    const secondsAfterTool =
      completedAt === undefined || endedAt === undefined ? undefined : Math.round((endedAt - completedAt) / 100) / 10
    const state = settled?.state
    const evidence =
      `shell ${String(settled?.name ?? "?")} state=${state?.status ?? "none"} command="${String(state?.input?.command ?? "?")}"; ` +
      `output="${toolText(settled).replace(/\n/g, " ").slice(0, 160)}"; ` +
      `tool completed at ${completedAt ?? "?"}, turn.ended at ${endedAt === undefined ? "none" : new Date(endedAt).toISOString()}` +
      `${secondsAfterTool === undefined ? "" : ` (${secondsAfterTool}s after the tool)`}; P-TOOL-OK answered=${answered}`
    run.p = { state: state?.status ?? null, postedAt, completedAt, endedAt, secondsAfterTool, answered, output: toolText(settled) }
    if (settled === undefined) return { status: "NOT-RUN", evidence: `the model ran no shell tool; ${evidence}` }
    if (!ended) return { status: "FAIL", evidence: `the turn did not end after the failing tool; ${evidence}` }
    if (secondsAfterTool !== undefined && secondsAfterTool > 120) return { status: "FAIL", evidence }
    if (!answered) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })
}

/** Just the failing-tool turn, so a fix to its detector can be proven without the rest. */
async function recheckP(ctx) {
  const run = {}
  ctx.attach("recheck", run)
  const s1 = await ctx.createSession("t9-recheck-p")
  run.session = s1
  await ctx.setModel(s1)
  await firstTurn(ctx, s1, "Reply with exactly READY-R and nothing else.")
  await checkFailingTool(ctx, s1, run)
}

// ------------------------------------------------------------------------------- recheck2

/**
 * The targeted re-check of 354d5af and 91fd445. A Vibe command turn adds no user message to
 * the session's history, so the plugin must not count one; a marker stranded after a command
 * turn is proven by the count the history starts from. s1-s3 restart the OpenCode server, so
 * the next message has to `session/load` the Vibe session and read the stored row back.
 */
const REFUSAL =
  /cannot be resumed|cannot be confirmed|start a new OpenCode session|its replay does not contain|the saved Vibe session was reopened/i

/** The plugin's own storage row for one OpenCode session, as the next generation reads it. */
function pluginRow(ctx, sessionID) {
  const rows = ctx.db("select value from kv where key like ?", [`%:session/${sessionID}`])
  const value = asText(rows[0]?.value)
  if (value === undefined) return undefined
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

/**
 * Whether the runtime has journalled a prompt in this Vibe session's own journal. That entry
 * is what `session/load` replays; the gap between it and the plugin's first acceptance update
 * is the only span in which a stranded marker can be proven by the replay (§3.1).
 */
function journalHasText(vibeSessionID, needle) {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? os.homedir()
  if (vibeSessionID === undefined || home.length === 0) return false
  const dir = path.join(home, ".vibe", "logs", "session", "unified", vibeSessionID, "journal")
  try {
    if (!fs.existsSync(dir)) return false
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".jsonl")) continue
      if (fs.readFileSync(path.join(dir, name), "utf8").includes(needle)) return true
    }
  } catch {
    return false
  }
  return false
}

/** Every structured error a session carries, so one refusal in one idle message is not missed. */
function sessionErrors(messages) {
  return sorted(messages)
    .filter((message) => message?.error !== undefined)
    .map((message) => JSON.stringify(message.error))
}

const refusalsIn = (messages) => sessionErrors(messages).filter((error) => REFUSAL.test(error))
const errorSummary = (messages) => sessionErrors(messages).map((error) => error.slice(0, 160)).join(" ; ") || "none"

const interrupt = (ctx, sessionID) =>
  ctx.api("POST", `/session/${sessionID}/interrupt?resume=false`, undefined, 20000)

/**
 * A restart is a crash from the plugin's point of view. The next request resolves the runtime
 * lazily, reloads the catalogue and is re-posted once if it arrived before that (`sessionTurn`).
 * The note index is taken before the kill, so the wait can only see the new generation's own
 * `runtime.resolved`; a baseline taken after the server is healthy misses a note emitted during
 * boot, which is what made an earlier attempt time out at 180 s.
 */
async function restartServer(ctx) {
  const notesBefore = ctx.noteIndex()
  await ctx.restart()
  await ctx.sleep(500)
  try {
    await ctx.waitFor(
      () => ctx.notesSince(notesBefore).some((entry) => /runtime\.(resolved|placeholder)/.test(entry.note)),
      { timeoutMs: 120000, intervalMs: 500, label: "the restarted generation's runtime note" },
    )
  } catch (error) {
    ctx.whisper(`warning: ${String(error?.message ?? error)}; the next turn's no-route retry covers it`)
  }
}

/**
 * One prompt whose turn must settle. The first request of a generation can fail
 * `provider.no-route` until the runtime has resolved and the catalogue has reloaded, so the
 * post is retried once that activation is visible; a turn that makes no progress or outlives
 * its cap is stopped and tried again on the next attempt. `needle` names the answer to look for.
 */
async function sessionTurn(ctx, sessionID, text, options = {}) {
  const stallMs = options.stallMs ?? 90000
  const maxTurnMs = options.maxTurnMs ?? 180000
  const maxAttempts = options.maxAttempts ?? 3
  const needle = options.needle
  let noRouteRetries = 0
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let at = Date.now()
    let ends = ctx.endCount(sessionID)
    let sent = await ctx.post(sessionID, text)
    if (sent.status >= 400) throw new Error(`prompt refused: ${sent.status} ${JSON.stringify(sent.json).slice(0, 300)}`)
    let outcome = "ended"
    let lastSignature = ""
    let lastProgress = Date.now()
    for (;;) {
      await ctx.sleep(700)
      if (Date.now() > ctx.deadline) throw new Error("the run deadline passed")
      const messages = await ctx.messagesOf(sessionID)
      if (needle !== undefined && assistants(sorted(messages)).some((message) => textOf(message).includes(needle))) {
        outcome = "answered"
        break
      }
      if (ctx.endCount(sessionID) > ends) break
      const idle = messages.find((message) => message?.type === "idle" && message?.error !== undefined && (message.time?.created ?? 0) >= at)
      if (idle?.error?.type === "provider.no-route") {
        if (noRouteRetries >= 2) break
        // The route can be missing until the runtime has resolved and the catalogue has
        // reloaded. `restartServer` already waits for that note, but a note that landed
        // before this turn began is not evidence for this turn, so the retry is bounded
        // by time instead of by a note index: wait, re-select the model, post once more.
        noRouteRetries += 1
        await ctx.sleep(10000)
        await ctx.setModel(sessionID)
        await ctx.sleep(1000)
        at = Date.now()
        ends = ctx.endCount(sessionID)
        lastProgress = Date.now()
        sent = await ctx.post(sessionID, text)
        if (sent.status >= 400) throw new Error(`re-post refused: ${sent.status}`)
        ctx.whisper(`re-posted after provider.no-route (${sent.status})`)
        continue
      }
      const signature = JSON.stringify(
        sorted(messages).map((message) => [message.id, message.type, message.finish ?? "", textOf(message).length, (message.content ?? []).length]),
      )
      const busy = messages.some((message) =>
        toolsOf(message).some((part) => part.state?.status === "running" || part.state?.status === "pending"),
      )
      if (busy || signature !== lastSignature) {
        lastSignature = signature
        lastProgress = Date.now()
      } else if (Date.now() - lastProgress > stallMs) {
        outcome = "stalled"
        break
      }
      if (Date.now() - at > maxTurnMs) {
        outcome = "stalled"
        break
      }
    }
    if (outcome === "answered" || outcome === "ended") return { sent, attempts: attempt, messages: await ctx.messagesOf(sessionID) }
    if (outcome === "stalled") {
      ctx.whisper(`attempt ${attempt} made no progress within ${maxTurnMs} ms; interrupting it`)
      await interrupt(ctx, sessionID)
      try {
        await ctx.waitFor(() => ctx.endCount(sessionID) > ends, { timeoutMs: 60000, intervalMs: 300, label: "the stalled turn to end" })
      } catch {
        /* the next attempt still proves or fails on the answer */
      }
    }
    if (attempt === maxAttempts) break
  }
  throw new Error(`no answer after ${maxAttempts} attempts for "${text.slice(0, 40)}"`)
}

/**
 * Stops a running turn through the session API once the runtime has journalled its prompt but
 * before the turn settles — the Escape shape. An interrupt before the runtime takes the prompt
 * describes a different case, and `confirm` refuses that one on purpose: nothing proves the
 * prompt arrived. Waiting for the journal puts the stop inside the window the fix is about,
 * where the replay holds the prompt and only the count decides. The row and the journal are
 * read after the turn ends, so the caller can report which path the runtime took.
 */
async function abortWithMarker(ctx, sessionID, needle, endBefore) {
  const rowBefore = pluginRow(ctx, sessionID)
  const vibeSessionID = asText(rowBefore?.vibeSessionId)
  let journalled = needle === undefined
  if (needle !== undefined) {
    try {
      journalled = await ctx.waitFor(() => (journalHasText(vibeSessionID, needle) ? true : undefined), {
        timeoutMs: 60000,
        intervalMs: 100,
        label: "the runtime journal to take the prompt",
      })
    } catch {
      journalled = false
    }
  }
  const stopped = await interrupt(ctx, sessionID)
  await ctx.waitFor(() => ctx.endCount(sessionID) > endBefore, {
    timeoutMs: 90000,
    intervalMs: 200,
    label: "the aborted turn to end",
  })
  const row = pluginRow(ctx, sessionID)
  const stillJournalled = needle === undefined ? journalled : journalHasText(vibeSessionID, needle)
  ctx.whisper(`abort: journalled=${stillJournalled}, rowAfter=${JSON.stringify(row)}`)
  return { journalled: stillJournalled, stopped, row }
}

/**
 * Kills the server between the marker and the turn's settle, which is the crash the fix also
 * covers: no finaliser runs, so the durable in-flight marker is what the next generation reads.
 */
async function crashWithMarker(ctx, sessionID, needle) {
  const rowBefore = pluginRow(ctx, sessionID)
  const vibeSessionID = asText(rowBefore?.vibeSessionId)
  await ctx.sleep(50)
  let journalled = needle === undefined
  if (needle !== undefined) {
    try {
      journalled = await ctx.waitFor(() => (journalHasText(vibeSessionID, needle) ? true : undefined), {
        timeoutMs: 30000,
        intervalMs: 250,
        label: "the runtime journal to take the prompt",
      })
    } catch {
      journalled = false
    }
  }
  ctx.whisper(`crash: journalled=${journalled}`)
  await restartServer(ctx)
  const row = pluginRow(ctx, sessionID)
  return { journalled, row }
}

/** The answer, the notes and the errors after a restarted turn, in the shape every check reports. */
function afterRestart(ctx, messages, needle, notesBeforeRestart) {
  const since = ctx.notesSince(notesBeforeRestart).map((entry) => entry.note)
  return {
    answered: assistants(sorted(messages)).some((message) => textOf(message).includes(needle)),
    refusals: refusalsIn(messages),
    loaded: since.some((note) => note.startsWith("session.loaded ")),
    restarted: since.some((note) => note.startsWith("session.restarted ")),
    notice: assistants(sorted(messages)).some((message) => textOf(message).includes("<opencode-notice>")),
    errors: errorSummary(messages),
  }
}

/**
 * The verdict for a check whose turn was stopped before it settled. The stated outcome is the
 * stop not costing the session; `markerPresent` records whether confirm was the path taken.
 */
function stopVerdict(check) {
  const { markerPresent, refusals, answered, loaded, restarted, notice, row, extra = "" } = check
  const marker =
    row?.inflight === undefined ? "none" : `messages=${String(row.inflight.messages)}, seen.count=${String(row.inflight.count)}`
  const evidence =
    `in-flight marker left by the stop=${markerPresent} (${marker}); session.loaded=${loaded}, ` +
    `session.restarted=${restarted}${notice === undefined ? "" : `, restart notice=${notice}`}; ` +
    `answered=${answered}${extra}; refusals=${refusals.length === 0 ? "none" : refusals.join(" ; ")}`
  if (refusals.length > 0) return { status: "FAIL", evidence }
  if (!loaded) return { status: "FAIL", evidence: `the restarted generation did not session/load the Vibe session; ${evidence}` }
  if (!answered) return { status: "FAIL", evidence }
  if (markerPresent === false) return { status: "PASS", evidence: `the runtime had already taken the stopped turn, so confirm was not the path taken; ${evidence}` }
  return { status: "PASS", evidence }
}

/** A command turn's own answer and row, to prove a command adds no accepted message (`messages`). */
async function commandThenRow(ctx, sessionID, name, text = "") {
  const at = Date.now()
  const ends = ctx.endCount(sessionID)
  const sent = await ctx.command(sessionID, name, text, { delivery: "queue" })
  await ctx.waitFor(() => ctx.endCount(sessionID) > ends, { timeoutMs: 120000, intervalMs: 400, label: `the ${name} turn end` })
  const answer = lastAssistantSince(await ctx.messagesOf(sessionID), at)
  return { sent, answer, text: answer ? textOf(answer) : "", row: pluginRow(ctx, sessionID) }
}

/**
 * s1: an ordinary first message, a command, then a long turn stopped through the session API.
 * The next message after a server restart must confirm the command turn's zero-addition and
 * answer instead of refusing the session for good.
 */
async function checkCommandThenAbort(ctx, run) {
  await check(ctx, "s1-command-abort-restart", async () => {
    const sessionID = await ctx.createSession("t9-recheck2-s1")
    run.s1 = { sessionID }
    await ctx.setModel(sessionID)
    await sessionTurn(ctx, sessionID, "hello")
    const afterHello = pluginRow(ctx, sessionID)
    const usage = await commandThenRow(ctx, sessionID, "vibe-usage")
    const commandAddedMessages =
      afterHello === undefined || usage.row === undefined ? undefined : usage.row.messages - afterHello.messages

    const longEnds = ctx.endCount(sessionID)
    const long = "Use your shell tool to run exactly this command: sleep 40. When it finishes, reply S1-LONG."
    let aborted
    await withAsks(ctx, sessionID, "once", async () => {
      const posted = await ctx.post(sessionID, long)
      if (posted.status >= 400) throw new Error(`prompt refused: ${posted.status} ${JSON.stringify(posted.json).slice(0, 300)}`)
      aborted = await abortWithMarker(ctx, sessionID, "S1-LONG", longEnds)
    })
    Object.assign(run.s1, { afterHello, usage, commandAddedMessages, aborted })

    const notesBeforeRestart = ctx.noteIndex()
    await restartServer(ctx)
    const resumed = await sessionTurn(ctx, sessionID, "reply S1-OK", { needle: "S1-OK" })
    const state = afterRestart(ctx, resumed.messages, "S1-OK", notesBeforeRestart)
    Object.assign(run.s1, { resumed, state, finalRow: pluginRow(ctx, sessionID) })
    return stopVerdict({
      markerPresent: aborted.row?.inflight !== undefined,
      refusals: state.refusals,
      answered: state.answered,
      loaded: state.loaded,
      restarted: state.restarted,
      notice: state.notice,
      row: aborted.row,
      extra: `; journalled=${aborted.journalled}, command output=${EXPECTED_COMMAND_OUTPUT["vibe-usage"].test(usage.text)}, command messages added=${String(commandAddedMessages)}`,
    })
  })
}

/**
 * s1b: the same shape as s1, but the server is killed once the runtime has journalled the
 * prompt. No finaliser runs, so the durable marker survives and `confirm` has to prove the
 * command turn added nothing. A crash is the other case the fix names beside Escape.
 */
async function checkCommandThenCrash(ctx, run) {
  await check(ctx, "s1b-command-crash-restart", async () => {
    const sessionID = await ctx.createSession("t9-recheck2-s1b")
    run.s1b = { sessionID }
    await ctx.setModel(sessionID)
    await sessionTurn(ctx, sessionID, "hello")
    const afterHello = pluginRow(ctx, sessionID)
    const usage = await commandThenRow(ctx, sessionID, "vibe-usage")
    const commandAddedMessages =
      afterHello === undefined || usage.row === undefined ? undefined : usage.row.messages - afterHello.messages

    const longEnds = ctx.endCount(sessionID)
    const long = "Use your shell tool to run exactly this command: sleep 45. When it finishes, reply S1B-LONG."
    let posted
    let crashed
    await withAsks(ctx, sessionID, "once", async () => {
      posted = await ctx.post(sessionID, long)
      if (posted.status >= 400) throw new Error(`prompt refused: ${posted.status} ${JSON.stringify(posted.json).slice(0, 300)}`)
      crashed = await crashWithMarker(ctx, sessionID, "S1B-LONG")
    })
    Object.assign(run.s1b, { afterHello, usage, commandAddedMessages, posted, crashed })

    const notesBeforeRestart = ctx.noteIndex()
    const resumed = await sessionTurn(ctx, sessionID, "reply S1B-OK", { needle: "S1B-OK" })
    const state = afterRestart(ctx, resumed.messages, "S1B-OK", notesBeforeRestart)
    Object.assign(run.s1b, { resumed, state, finalRow: pluginRow(ctx, sessionID) })
    const ended = ctx.endCount(sessionID) > longEnds
    const verdict = stopVerdict({
      markerPresent: crashed.row?.inflight !== undefined,
      refusals: state.refusals,
      answered: state.answered,
      loaded: state.loaded,
      restarted: state.restarted,
      notice: state.notice,
      row: crashed.row,
      extra: `; crash journalled=${crashed.journalled}, the killed turn ended=${ended}`,
    })
    if (verdict.status === "PASS" && crashed.row?.inflight === undefined) {
      return { status: "NOT-RUN", evidence: `the crash landed after the turn was confirmed, so confirm was not exercised; ${verdict.evidence}` }
    }
    return verdict
  })
}

/**
 * s2: a command submitted and stopped at once. A command handler adds no user message and no
 * acceptance update, so the stop can leave a command marker; either way the next message answers.
 */
async function checkAbortedCommand(ctx, run) {
  await check(ctx, "s2-aborted-command-restart", async () => {
    const sessionID = await ctx.createSession("t9-recheck2-s2")
    run.s2 = { sessionID }
    await ctx.setModel(sessionID)
    await sessionTurn(ctx, sessionID, "hello")
    const before = pluginRow(ctx, sessionID)
    const ends = ctx.endCount(sessionID)
    const sent = await ctx.command(sessionID, "vibe-usage", "")
    const stopped = await interrupt(ctx, sessionID)
    const endedBeforeInterrupt = ctx.endCount(sessionID) > ends
    let ended = true
    try {
      await ctx.waitFor(() => ctx.endCount(sessionID) > ends, { timeoutMs: 60000, intervalMs: 150, label: "the aborted command turn end" })
    } catch {
      ended = false
    }
    const afterAbort = pluginRow(ctx, sessionID)
    Object.assign(run.s2, { before, sent, stopped, ended, endedBeforeInterrupt, afterAbort })

    const notesBeforeRestart = ctx.noteIndex()
    await restartServer(ctx)
    const resumed = await sessionTurn(ctx, sessionID, "reply S2-OK", { needle: "S2-OK" })
    const state = afterRestart(ctx, resumed.messages, "S2-OK", notesBeforeRestart)
    Object.assign(run.s2, { resumed, state, finalRow: pluginRow(ctx, sessionID) })
    return stopVerdict({
      markerPresent: afterAbort?.inflight !== undefined,
      refusals: state.refusals,
      answered: state.answered,
      loaded: state.loaded,
      restarted: state.restarted,
      notice: state.notice,
      row: afterAbort,
      extra:
        `; command status ${sent.status}, ended before the interrupt=${endedBeforeInterrupt}, ` +
        `interrupted=${String(stopped.json?.data?.interrupted)}, turn ended=${ended}`,
    })
  })
}

/**
 * s2b: a slower command (`/reload`) is killed the instant its marker exists. A command marker
 * has no history entry to match, so this is the branch `confirm` may prove by count alone.
 */
async function checkCrashedCommand(ctx, run) {
  await check(ctx, "s2b-crashed-command-restart", async () => {
    const sessionID = await ctx.createSession("t9-recheck2-s2b")
    run.s2b = { sessionID }
    await ctx.setModel(sessionID)
    await sessionTurn(ctx, sessionID, "hello")
    const before = pluginRow(ctx, sessionID)
    const ends = ctx.endCount(sessionID)
    const sent = await ctx.command(sessionID, "vibe-reload", "")
    await ctx.sleep(50)
    const markerCount = ctx.endCount(sessionID) > ends
    await restartServer(ctx)
    const row = pluginRow(ctx, sessionID)
    Object.assign(run.s2b, { before, sent, markerCount, row })

    const notesBeforeRestart = ctx.noteIndex()
    const resumed = await sessionTurn(ctx, sessionID, "reply S2B-OK", { needle: "S2B-OK" })
    const state = afterRestart(ctx, resumed.messages, "S2B-OK", notesBeforeRestart)
    Object.assign(run.s2b, { resumed, state, finalRow: pluginRow(ctx, sessionID) })
    const verdict = stopVerdict({
      markerPresent: row?.inflight !== undefined,
      refusals: state.refusals,
      answered: state.answered,
      loaded: state.loaded,
      restarted: state.restarted,
      notice: state.notice,
      row,
      extra: `; command status ${sent.status}, the command turn had ended before the crash=${markerCount}`,
    })
    if (verdict.status === "PASS" && row?.inflight === undefined) {
      return { status: "NOT-RUN", evidence: `the crash landed after the command was confirmed, so confirm was not exercised; ${verdict.evidence}` }
    }
    return verdict
  })
}

/** s3: two command turns, no abort, then a restart. The session must load, not restart lineage. */
async function checkCommandsThenRestart(ctx, run) {
  await check(ctx, "s3-commands-restart", async () => {
    const sessionID = await ctx.createSession("t9-recheck2-s3")
    run.s3 = { sessionID }
    await ctx.setModel(sessionID)
    await sessionTurn(ctx, sessionID, "hello")
    const before = pluginRow(ctx, sessionID)
    const logAt = Date.now()
    const log = await commandTurn(ctx, sessionID, "vibe-log", "", { delivery: "queue" })
    const logAnswer = lastAssistantSince(log.messages, logAt)
    const logText = logAnswer ? textOf(logAnswer) : ""
    const reloadAt = Date.now()
    const reload = await commandTurn(ctx, sessionID, "vibe-reload", "", { delivery: "queue" })
    const reloadAnswer = lastAssistantSince(reload.messages, reloadAt)
    const reloadText = reloadAnswer ? textOf(reloadAnswer) : ""
    const afterCommands = pluginRow(ctx, sessionID)
    Object.assign(run.s3, { before, afterCommands, logText, reloadText })

    const notesBeforeRestart = ctx.noteIndex()
    await restartServer(ctx)
    const resumed = await sessionTurn(ctx, sessionID, "reply S3-OK", { needle: "S3-OK" })
    const state = afterRestart(ctx, resumed.messages, "S3-OK", notesBeforeRestart)
    Object.assign(run.s3, { resumed, state, finalRow: pluginRow(ctx, sessionID) })
    const evidence =
      `log matched=${EXPECTED_COMMAND_OUTPUT["vibe-log"].test(logText)}, reload matched=${EXPECTED_COMMAND_OUTPUT["vibe-reload"].test(reloadText)}; ` +
      `messages before=${String(before?.messages)}, after the commands=${String(afterCommands?.messages)}; ` +
      `session.loaded=${state.loaded}, session.restarted=${state.restarted}, restart notice=${state.notice}; ` +
      `answered=${state.answered}; refusals=${state.refusals.length === 0 ? "none" : state.refusals.join(" ; ")}`
    if (state.refusals.length > 0) return { status: "FAIL", evidence }
    if (!state.loaded) return { status: "FAIL", evidence }
    if (state.restarted || state.notice) return { status: "FAIL", evidence }
    if (!state.answered) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })
}

/** The bare `/vibe-log` handler text alone, with no model prose around it. */
function logCommandOnly(text) {
  const lines = text
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const [first] = lines
  if (first === undefined) return true
  if (first === "## Current Log Directory" && lines.length <= 2) return true
  return lines.length === 1 && /^Session logging is disabled\.?$/.test(first)
}

/**
 * s4: a plain `/log` with a second line must travel wrapped (91fd445) and be answered as chat.
 * The second line asks for a fixed token so the model needs no tool: asking what the directory
 * is for made it run a shell command, Vibe asked approval in `ask` mode, and a phase that does
 * not answer asks waited forever. The wrap is proven from the runtime's own journal entry,
 * which holds the exact text sent, and from the accepted message count.
 */
const CHAT_ANSWER = "S4-CHAT"

async function checkMultiLineLog(ctx, run) {
  await check(ctx, "s4-multiline-log", async () => {
    const sessionID = await ctx.createSession("t9-recheck2-s4")
    run.s4 = { sessionID }
    await ctx.setModel(sessionID)
    await sessionTurn(ctx, sessionID, "hello")
    const before = pluginRow(ctx, sessionID)
    const vibeSessionID = asText(before?.vibeSessionId)
    const at = Date.now()
    const ends = ctx.endCount(sessionID)
    const secondLine = `reply exactly ${CHAT_ANSWER} and nothing else`
    const text = `/log\n${secondLine}`
    let sent
    const asked = await withAsks(ctx, sessionID, "once", async () => {
      sent = await sessionTurn(ctx, sessionID, text, { needle: CHAT_ANSWER, maxAttempts: 2, maxTurnMs: 240000 })
    })
    let wrapped = false
    try {
      wrapped = await ctx.waitFor(
        () => (journalHasText(vibeSessionID, secondLine) && journalHasText(vibeSessionID, "/log") ? true : undefined),
        { timeoutMs: 60000, intervalMs: 100, label: "the runtime journal to hold the second line" },
      )
    } catch {
      wrapped = false
    }
    const ended = ctx.endCount(sessionID) > ends
    const answer = lastAssistantSince(await ctx.messagesOf(sessionID), at)
    const answerText = answer ? textOf(answer) : ""
    const after = pluginRow(ctx, sessionID)
    const added = before === undefined || after === undefined ? undefined : after.messages - before.messages
    const bare = logCommandOnly(answerText)
    const replied = answerText.includes(CHAT_ANSWER)
    Object.assign(run.s4, { before, after, added, bare, wrapped, replied, answer: answerText, attempts: sent?.attempts })
    const evidence =
      `posted "/log\\n${secondLine}": status ${sent?.sent.status ?? "?"}, finish=${answer?.finish ?? "?"}, ` +
      `attempts=${sent?.attempts ?? "?"}, permissions answered=${asked.answered.length}, ` +
      `the runtime journal holds the second line=${wrapped}, messages added=${String(added)}, ` +
      `bare command output=${bare}, replied ${CHAT_ANSWER}=${replied}, turn ended=${ended}, ` +
      `"${answerText.replace(/\n/g, " ").slice(0, 220)}"`
    if (!wrapped) return { status: "FAIL", evidence: "the second line never reached the runtime journal" }
    if (added === undefined || added < 1) return { status: "FAIL", evidence: `the turn added no history message, so it travelled as a command; ${evidence}` }
    if (!replied || bare) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })
}

/** s5: a plain `/usage` typed as a follow-up travels bare and is answered by Vibe's handler. */
async function checkPlainUsage(ctx, run) {
  await check(ctx, "s5-plain-usage", async () => {
    const sessionID = await ctx.createSession("t9-recheck2-s5")
    run.s5 = { sessionID }
    await ctx.setModel(sessionID)
    await sessionTurn(ctx, sessionID, "hello")
    const before = pluginRow(ctx, sessionID)
    const at = Date.now()
    const ends = ctx.endCount(sessionID)
    const sent = await ctx.post(sessionID, "/usage")
    await ctx.waitFor(() => ctx.endCount(sessionID) > ends, { timeoutMs: 240000, intervalMs: 700, label: "the plain /usage turn end" })
    const answer = lastAssistantSince(await ctx.messagesOf(sessionID), at)
    const text = answer ? textOf(answer) : ""
    const after = pluginRow(ctx, sessionID)
    const added = before === undefined || after === undefined ? undefined : after.messages - before.messages
    const matched = EXPECTED_COMMAND_OUTPUT["vibe-usage"].test(text)
    Object.assign(run.s5, { before, after, added, matched, text })
    const evidence =
      `posted "/usage": status ${sent.status}, finish=${answer?.finish ?? "?"}, messages added=${String(added)}, ` +
      `usage line=${matched}, prose=${COMMAND_PROSE.test(text)}, "${text.replace(/\n/g, " ").slice(0, 180)}"`
    if (added !== 0) return { status: "FAIL", evidence: `the plain command added a history message; ${evidence}` }
    if (!matched) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })
}

/**
 * The re-check of the two command fixes on one server lifetime: a stopped turn before a restart,
 * a stopped and a crashed command turn before a restart, commands before a plain restart, and the
 * two plain follow-ups that prove the prompt rendering both ways.
 */
async function recheck2(ctx) {
  const run = {}
  ctx.attach("recheck2", run)
  await checkCommandThenAbort(ctx, run)
  await checkCommandThenCrash(ctx, run)
  await checkAbortedCommand(ctx, run)
  await checkCommandsThenRestart(ctx, run)
  await checkMultiLineLog(ctx, run)
  await checkPlainUsage(ctx, run)
  await checkCrashedCommand(ctx, run)
}

// ------------------------------------------------------------------------------- recheck3

/** The notes the stale-turn recovery emits, with their timestamps, for the report. */
function orphanNotes(ctx, since) {
  return ctx
    .notesSince(since)
    .filter((entry) => entry.note.startsWith("turn.orphaned") || entry.note.startsWith("turn.orphan_retry"))
    .map((entry) => ({ at: entry.at, note: entry.note }))
}

/** A turn that answered may still be settling; the next post must not race its teardown. */
async function settled(ctx, sessionID, before, label) {
  try {
    await ctx.waitFor(() => ctx.endCount(sessionID) > before, { timeoutMs: 120000, intervalMs: 500, label })
    return true
  } catch {
    return false
  }
}

/** Refusals that reached the transcript: the plugin-level ones and the runtime's stale turn. */
function transcriptRefusals(messages) {
  const errors = sessionErrors(messages)
  return {
    refusals: errors.filter((error) => REFUSAL.test(error)),
    stale: errors.filter((error) => /a turn is already running/i.test(error)),
  }
}

/**
 * s1b: a command, then a long ordinary turn killed once the runtime journalled its prompt.
 * The restarted session must recover the abandoned turn (cancel + backoff resend), answer
 * the message that used to be lost, leave no in-flight marker behind, and accept the next
 * message on the same session — the consequence the previous re-check could not observe.
 */
async function checkCrashThenThird(ctx, run) {
  await check(ctx, "s1b-command-crash-third", async () => {
    const sessionID = await ctx.createSession("t9-recheck3-s1b")
    run.s1b = { sessionID }
    await ctx.setModel(sessionID)
    await sessionTurn(ctx, sessionID, "hello")
    const afterHello = pluginRow(ctx, sessionID)
    const usage = await commandThenRow(ctx, sessionID, "vibe-usage")
    const commandAddedMessages =
      afterHello === undefined || usage.row === undefined ? undefined : usage.row.messages - afterHello.messages

    const long = "Use your shell tool to run exactly this command: sleep 40. When it finishes, reply S1B-LONG."
    let posted
    let crashed
    await withAsks(ctx, sessionID, "once", async () => {
      posted = await ctx.post(sessionID, long)
      if (posted.status >= 400) throw new Error(`prompt refused: ${posted.status} ${JSON.stringify(posted.json).slice(0, 300)}`)
      crashed = await crashWithMarker(ctx, sessionID, "S1B-LONG")
    })
    Object.assign(run.s1b, { afterHello, usage, commandAddedMessages, posted, crashed })

    const notesBefore = ctx.noteIndex()
    const okEnds = ctx.endCount(sessionID)
    let resumed
    await withAsks(ctx, sessionID, "once", async () => {
      resumed = await sessionTurn(ctx, sessionID, "reply S1B-OK", { needle: "S1B-OK" })
      await settled(ctx, sessionID, okEnds, "the recovered S1B-OK turn to end")
    })
    const state = afterRestart(ctx, resumed.messages, "S1B-OK", notesBefore)
    const orphans = orphanNotes(ctx, notesBefore)
    const rowAfterOk = pluginRow(ctx, sessionID)

    const thirdNotes = ctx.noteIndex()
    const thirdEnds = ctx.endCount(sessionID)
    let third
    await withAsks(ctx, sessionID, "once", async () => {
      third = await sessionTurn(ctx, sessionID, "reply S1B-THIRD and nothing else", { needle: "S1B-THIRD" })
      await settled(ctx, sessionID, thirdEnds, "the S1B-THIRD turn to end")
    })
    const all = await ctx.messagesOf(sessionID)
    const thirdState = afterRestart(ctx, third.messages, "S1B-THIRD", thirdNotes)
    const finalRow = pluginRow(ctx, sessionID)
    const transcript = transcriptRefusals(all)
    const orphaned = orphans.filter((entry) => entry.note.startsWith("turn.orphaned")).length
    const retries = orphans.filter((entry) => entry.note.startsWith("turn.orphan_retry")).length
    Object.assign(run.s1b, { resumed, state, orphans, rowAfterOk, third, thirdState, finalRow })

    const evidence =
      `crash journalled=${crashed.journalled}, marker before restart=` +
      `${crashed.row?.inflight === undefined ? "none" : JSON.stringify(crashed.row.inflight)}; ` +
      `session.loaded=${state.loaded}, session.restarted=${state.restarted}, restart notice=${state.notice}; ` +
      `S1B-OK answered=${state.answered}; turn.orphaned=${orphaned}, turn.orphan_retry=${retries}; ` +
      `row after the turn inflight=${rowAfterOk?.inflight === undefined ? "none" : JSON.stringify(rowAfterOk.inflight)}; ` +
      `S1B-THIRD answered=${thirdState.answered}; final row inflight=` +
      `${finalRow?.inflight === undefined ? "none" : JSON.stringify(finalRow.inflight)}; ` +
      `plugin refusals=${transcript.refusals.length}, stale-turn errors=${transcript.stale.length}; ` +
      `command messages added=${String(commandAddedMessages)}`
    if (crashed.row?.inflight === undefined) {
      return { status: "NOT-RUN", evidence: `the crash landed after the turn was confirmed, so the recovery was not exercised; ${evidence}` }
    }
    if (transcript.refusals.length > 0 || transcript.stale.length > 0) {
      return { status: "FAIL", evidence: `${transcript.refusals.concat(transcript.stale).join(" ; ")}; ${evidence}` }
    }
    if (!state.loaded) return { status: "FAIL", evidence: `the restarted generation did not session/load the Vibe session; ${evidence}` }
    if (!state.answered) return { status: "FAIL", evidence: `S1B-OK was not answered; ${evidence}` }
    if (orphaned === 0) return { status: "FAIL", evidence: `no turn.orphaned note; ${evidence}` }
    if (rowAfterOk?.inflight !== undefined) return { status: "FAIL", evidence: `the recovered turn left an in-flight marker; ${evidence}` }
    if (!thirdState.answered) return { status: "FAIL", evidence: `the third message was not answered; ${evidence}` }
    return { status: "PASS", evidence }
  })
}

/**
 * s1c: the same crash as s1b with no command turn before it. The recovery cannot depend on
 * a command having written or not written a marker, and the third message proves the same
 * clean row on a session whose history is one ordinary message and the crashed one.
 */
async function checkCrashThenThirdNoCommand(ctx, run) {
  await check(ctx, "s1c-crash-third", async () => {
    const sessionID = await ctx.createSession("t9-recheck3-s1c")
    run.s1c = { sessionID }
    await ctx.setModel(sessionID)
    await sessionTurn(ctx, sessionID, "hello")

    const long = "Use your shell tool to run exactly this command: sleep 40. When it finishes, reply S1C-LONG."
    let posted
    let crashed
    await withAsks(ctx, sessionID, "once", async () => {
      posted = await ctx.post(sessionID, long)
      if (posted.status >= 400) throw new Error(`prompt refused: ${posted.status} ${JSON.stringify(posted.json).slice(0, 300)}`)
      crashed = await crashWithMarker(ctx, sessionID, "S1C-LONG")
    })
    Object.assign(run.s1c, { posted, crashed })

    const notesBefore = ctx.noteIndex()
    const okEnds = ctx.endCount(sessionID)
    let resumed
    await withAsks(ctx, sessionID, "once", async () => {
      resumed = await sessionTurn(ctx, sessionID, "reply S1C-OK", { needle: "S1C-OK" })
      await settled(ctx, sessionID, okEnds, "the recovered S1C-OK turn to end")
    })
    const state = afterRestart(ctx, resumed.messages, "S1C-OK", notesBefore)
    const orphans = orphanNotes(ctx, notesBefore)
    const rowAfterOk = pluginRow(ctx, sessionID)

    const thirdNotes = ctx.noteIndex()
    const thirdEnds = ctx.endCount(sessionID)
    let third
    await withAsks(ctx, sessionID, "once", async () => {
      third = await sessionTurn(ctx, sessionID, "reply S1C-THIRD and nothing else", { needle: "S1C-THIRD" })
      await settled(ctx, sessionID, thirdEnds, "the S1C-THIRD turn to end")
    })
    const all = await ctx.messagesOf(sessionID)
    const thirdState = afterRestart(ctx, third.messages, "S1C-THIRD", thirdNotes)
    const finalRow = pluginRow(ctx, sessionID)
    const transcript = transcriptRefusals(all)
    const orphaned = orphans.filter((entry) => entry.note.startsWith("turn.orphaned")).length
    const retries = orphans.filter((entry) => entry.note.startsWith("turn.orphan_retry")).length
    Object.assign(run.s1c, { resumed, state, orphans, rowAfterOk, third, thirdState, finalRow })

    const evidence =
      `crash journalled=${crashed.journalled}, marker before restart=` +
      `${crashed.row?.inflight === undefined ? "none" : JSON.stringify(crashed.row.inflight)}; ` +
      `session.loaded=${state.loaded}, session.restarted=${state.restarted}, restart notice=${state.notice}; ` +
      `S1C-OK answered=${state.answered}; turn.orphaned=${orphaned}, turn.orphan_retry=${retries}; ` +
      `row after the turn inflight=${rowAfterOk?.inflight === undefined ? "none" : JSON.stringify(rowAfterOk.inflight)}; ` +
      `S1C-THIRD answered=${thirdState.answered}; final row inflight=` +
      `${finalRow?.inflight === undefined ? "none" : JSON.stringify(finalRow.inflight)}; ` +
      `plugin refusals=${transcript.refusals.length}, stale-turn errors=${transcript.stale.length}`
    if (crashed.row?.inflight === undefined) {
      return { status: "NOT-RUN", evidence: `the crash landed after the turn was confirmed, so the recovery was not exercised; ${evidence}` }
    }
    if (transcript.refusals.length > 0 || transcript.stale.length > 0) {
      return { status: "FAIL", evidence: `${transcript.refusals.concat(transcript.stale).join(" ; ")}; ${evidence}` }
    }
    if (!state.loaded) return { status: "FAIL", evidence: `the restarted generation did not session/load the Vibe session; ${evidence}` }
    if (!state.answered) return { status: "FAIL", evidence: `S1C-OK was not answered; ${evidence}` }
    if (orphaned === 0) return { status: "FAIL", evidence: `no turn.orphaned note; ${evidence}` }
    if (rowAfterOk?.inflight !== undefined) return { status: "FAIL", evidence: `the recovered turn left an in-flight marker; ${evidence}` }
    if (!thirdState.answered) return { status: "FAIL", evidence: `the third message was not answered; ${evidence}` }
    return { status: "PASS", evidence }
  })
}

/**
 * smoke: on one fresh session, a settled ordinary follow-up and a mid-turn steer. It runs
 * after the two crash recoveries on the same server lifetime, so it also says the recovery
 * left nothing behind that changes how the next turns behave.
 */
async function checkSmokeFollowupAndSteer(ctx, run) {
  await check(ctx, "smoke-followup-steer", async () => {
    const sessionID = await ctx.createSession("t9-recheck3-smoke")
    run.smoke = { sessionID }
    await ctx.setModel(sessionID)
    await sessionTurn(ctx, sessionID, "hello")

    const followEnds = ctx.endCount(sessionID)
    const follow = await sessionTurn(ctx, sessionID, "reply SMOKE-FOLLOW-OK and nothing else", { needle: "SMOKE-FOLLOW-OK" })
    await settled(ctx, sessionID, followEnds, "the follow-up turn to end")

    const posted = await ctx.post(sessionID, "Use your shell tool to run exactly this command: sleep 45. When it finishes, reply SMOKE-DONE.")
    if (posted.status >= 400) throw new Error(`prompt refused: ${posted.status} ${JSON.stringify(posted.json).slice(0, 300)}`)
    const pending = await pendingUntil(ctx, sessionID, 120000)
    const endsBefore = ctx.endCount(sessionID)
    const steeredBefore = notesMatching(ctx.notes(), "turn.steered").length
    const steer = await ctx.post(sessionID, "Cancel and reply with exactly SMOKE-STEER-OK and nothing else.", { delivery: "steer" })
    await ctx.waitFor(() => ctx.endCount(sessionID) >= endsBefore + 2, { timeoutMs: 180000, intervalMs: 500, label: "the smoke turn and its steer" })
    await noPending(ctx, sessionID, 60000)
    const messages = await ctx.messagesOf(sessionID)
    const steered = notesMatching(ctx.notes(), "turn.steered").slice(steeredBefore)
    const followAnswered = assistants(follow.messages).some((message) => textOf(message).includes("SMOKE-FOLLOW-OK"))
    const steerAnswered = assistants(messages).some((message) => textOf(message).includes("SMOKE-STEER-OK"))
    const shellParts = assistants(messages).flatMap((message) => toolsOf(message)).filter((part) => isShellPart(part))
    const completedSleeps = shellParts.filter((part) => part.state?.status === "completed").length
    Object.assign(run.smoke, { pending, steer, steered: steered.length, followAnswered, steerAnswered, completedSleeps })
    const evidence =
      `follow-up answered=${followAnswered}; pending ask ` +
      `${pending.map((request) => `${request.action}:${JSON.stringify(request.resources)}`).join(",")} while steering; ` +
      `turn.steered=${steered.length}; steer status ${steer.status}; steer answered=${steerAnswered}; ` +
      `completed shell parts after the steer=${completedSleeps}; pending after=${(await ctx.pendingPermissions(sessionID)).length}`
    if (!followAnswered) return { status: "FAIL", evidence }
    if (pending.length === 0) return { status: "FAIL", evidence: "no approval dialog was published before the steer" }
    if (steered.length === 0) return { status: "FAIL", evidence }
    if (!steerAnswered) return { status: "FAIL", evidence }
    if (completedSleeps > 0) return { status: "FAIL", evidence: "a shell tool completed after the steer" }
    return { status: "PASS", evidence }
  })
}

/**
 * The b245ca0 re-check, on one server lifetime: the crash recovery the fix changes, with a
 * third message to observe the marker's consequence, the same recovery without a command,
 * and a fresh-session smoke of the two ordinary follow-up shapes.
 */
async function recheck3(ctx) {
  const run = {}
  ctx.attach("recheck3", run)
  await checkCrashThenThird(ctx, run)
  await checkCrashThenThirdNoCommand(ctx, run)
  await checkSmokeFollowupAndSteer(ctx, run)
}

// ---------------------------------------------------------------------------------- cancel

/**
 * The host's inbox cancel: `DELETE /session/:id/inbox/:inboxID`, the route the client's
 * `session.inbox.cancel` operation sends. A 204 is the only answer that says the message
 * was taken back.
 */
const cancelInbox = (ctx, sessionID, inboxID) =>
  ctx.api("DELETE", `/session/${sessionID}/inbox/${inboxID}`, undefined, 20000)

/** The texts of a session's user messages, as the host's message API shows them. */
function userTexts(messages) {
  const texts = []
  for (const message of sorted(messages)) {
    if (message?.type === "user") texts.push(String(message?.text ?? ""))
  }
  return texts
}

/** One session's own notes with a prefix, so a note from another session is not counted. */
const sessionNotes = (ctx, sessionID, prefix) =>
  notesMatching(ctx.notes(), prefix).filter((entry) => entry.note.includes(`"sessionID":"${sessionID}"`))

/**
 * c1: a message queued behind a running turn and cancelled before that turn ends. The
 * turn must answer in full, nothing may steer it, the cancelled text must reach neither
 * the host's history nor Vibe's journal, and no turn may run for it.
 */
async function checkQueuedCancel(ctx, run) {
  await check(ctx, "c1-queued-cancel", async () => {
    const sessionID = await ctx.createSession("t9-cancel-c1")
    run.c1 = { sessionID }
    // Pin the model before the first prompt: a cold host that has not had a model selected
    // yet routes the prompt to its own default, which is outside the rig's model budget.
    await ctx.setModel(sessionID)
    // The phase's first request also resolves the runtime; `firstTurn` posts before it
    // waits for activation and the catalogue, which is the rig's cold-start path.
    await withAsks(ctx, sessionID, "once", async () => {
      await firstTurn(ctx, sessionID, "hello")
    })

    const endsBefore = ctx.endCount(sessionID)
    const long = "Use your shell tool to run exactly this command: sleep 20. When it finishes, reply C1-LONG."
    const queuedText = "reply with exactly C1-QUEUED and nothing else"
    let queued
    let cancelled
    const gated = await withAsks(ctx, sessionID, "once", async () => {
      const posted = await ctx.post(sessionID, long)
      if (posted.status >= 400) throw new Error(`prompt refused: ${posted.status} ${JSON.stringify(posted.json).slice(0, 300)}`)
      await waitForShellRunning(ctx, sessionID)
      queued = await ctx.post(sessionID, queuedText, { delivery: "queue" })
      if (queued.status >= 400) throw new Error(`queued prompt refused: ${queued.status} ${JSON.stringify(queued.json).slice(0, 300)}`)
      cancelled = await cancelInbox(ctx, sessionID, queued.id)
      // The answering loop stays up until the turn ends: a tool Vibe announces before it
      // asks for its own approval can publish that ask after the cancel above, and an
      // unanswered ask leaves the turn — and this check — hanging.
      await ctx.waitFor(() => ctx.endCount(sessionID) > endsBefore, {
        timeoutMs: 300000,
        intervalMs: 700,
        label: "the long turn to end after the cancel",
      })
    })
    await ctx.sleep(5000)
    const messages = await ctx.messagesOf(sessionID)
    const answered = assistants(messages).some((message) => textOf(message).includes("C1-LONG"))
    const steered = sessionNotes(ctx, sessionID, "turn.steered").length
    const turns = ctx.endCount(sessionID) - endsBefore
    const queuedInHistory = userTexts(messages).some((text) => text.includes("C1-QUEUED"))
    const row = pluginRow(ctx, sessionID)
    const journalledQueued = journalHasText(row?.vibeSessionId, "C1-QUEUED")
    const journalledLong = journalHasText(row?.vibeSessionId, "C1-LONG")
    const transcript = transcriptRefusals(messages)
    Object.assign(run.c1, {
      queuedStatus: queued.status,
      cancelStatus: cancelled.status,
      answered,
      steered,
      turns,
      queuedInHistory,
      journalledQueued,
      journalledLong,
      refusals: transcript,
    })
    const evidence =
      `queued status ${queued.status}, cancel status ${cancelled.status}; ask ` +
      `${gated.answered.map((entry) => `${entry.action}:${JSON.stringify(entry.resources)}`).join(",")}; ` +
      `C1-LONG answered=${answered}; turn.steered=${steered}; turns after the cancel=${turns}; ` +
      `C1-QUEUED in history=${queuedInHistory}; C1-QUEUED in Vibe's journal=${journalledQueued} ` +
      `(control C1-LONG journalled=${journalledLong}); plugin refusals=${transcript.refusals.length}`
    if (cancelled.status !== 204) return { status: "FAIL", evidence: `the inbox cancel answered ${cancelled.status}; ${evidence}` }
    if (!answered) return { status: "FAIL", evidence: `the long turn did not answer C1-LONG; ${evidence}` }
    if (steered > 0) return { status: "FAIL", evidence: `the cancelled queue message steered the turn; ${evidence}` }
    if (turns !== 1) return { status: "FAIL", evidence: `${turns} turns ran where the long turn alone was expected; ${evidence}` }
    if (queuedInHistory) return { status: "FAIL", evidence: `the cancelled message stayed in the host's history; ${evidence}` }
    if (journalledLong && journalledQueued) {
      return { status: "FAIL", evidence: `the cancelled message reached Vibe's journal; ${evidence}` }
    }
    if (transcript.refusals.length > 0) return { status: "FAIL", evidence: `${transcript.refusals.join(" ; ")}; ${evidence}` }
    return { status: "PASS", evidence }
  })
}

/**
 * c2: a steer recorded while Vibe had not yet started the running turn, cancelled before
 * Vibe's first output. The steer is withdrawn (turn.steer_withdrawn), no cancel reaches
 * Vibe, and the turn answers in full. The window is anchored on the turn's own
 * `session.reused` note: it is emitted after the live turn exists and before the prompt
 * leaves, so the steer is recorded and Vibe's first output is still a prompt round-trip
 * away. A first output that beats the cancel makes the check NOT-RUN, not a failure.
 */
async function checkEarlySteerWithdrawn(ctx, run) {
  await check(ctx, "c2-early-steer-withdrawn", async () => {
    const sessionID = await ctx.createSession("t9-cancel-c2")
    run.c2 = { sessionID }
    await ctx.setModel(sessionID)
    await withAsks(ctx, sessionID, "once", async () => {
      await sessionTurn(ctx, sessionID, "hello")
    })

    const notesBefore = ctx.noteIndex()
    const endsBefore = ctx.endCount(sessionID)
    const timing = {}
    await withAsks(ctx, sessionID, "once", async () => {
      const m1 = "Think carefully and at length before you answer anything. Then reply with exactly C2-LONG and nothing else."
      const posted = await ctx.post(sessionID, m1)
      if (posted.status >= 400) throw new Error(`prompt refused: ${posted.status} ${JSON.stringify(posted.json).slice(0, 300)}`)
      timing.m1Posted = Date.now()
      await ctx.waitNote(
        (note) => note.startsWith("session.reused") && note.includes(`"sessionID":"${sessionID}"`),
        120000,
        notesBefore,
      )
      timing.reusedNoted = Date.now()
      const steer = await ctx.post(
        sessionID,
        "Disregard the previous instruction. Reply with exactly C2-STEERED and nothing else.",
        { delivery: "steer" },
      )
      if (steer.status >= 400) throw new Error(`steer refused: ${steer.status} ${JSON.stringify(steer.json).slice(0, 300)}`)
      timing.steerPosted = Date.now()
      run.c2.steer = { status: steer.status, id: steer.id }
      const cancelled = await cancelInbox(ctx, sessionID, steer.id)
      timing.cancelSent = Date.now()
      run.c2.cancelStatus = cancelled.status
      // Answered for the whole turn, for the same reason as c1: a tool the model calls
      // while thinking publishes an ask that must be answered for the turn to end.
      await ctx.waitFor(() => ctx.endCount(sessionID) > endsBefore, {
        timeoutMs: 300000,
        intervalMs: 700,
        label: "M1's turn to end",
      })
    })
    await ctx.sleep(5000)
    const messages = await ctx.messagesOf(sessionID)
    const answered = assistants(messages).some((message) => textOf(message).includes("C2-LONG"))
    const steered = sessionNotes(ctx, sessionID, "turn.steered").length
    const withdrawn = sessionNotes(ctx, sessionID, "turn.steer_withdrawn").length
    const turns = ctx.endCount(sessionID) - endsBefore
    const steerInHistory = userTexts(messages).some((text) => text.includes("C2-STEERED"))
    const steerAnswered = assistants(messages).some((message) => textOf(message).includes("C2-STEERED"))
    const transcript = transcriptRefusals(messages)
    Object.assign(run.c2, {
      timing,
      answered,
      steered,
      withdrawn,
      turns,
      steerInHistory,
      steerAnswered,
      refusals: transcript,
    })
    const evidence =
      `steer posted ${timing.steerPosted - timing.m1Posted} ms after M1 and ` +
      `${timing.steerPosted - timing.reusedNoted} ms after the session.reused note, cancelled ` +
      `${timing.cancelSent - timing.steerPosted} ms later (status ${run.c2.cancelStatus}); ` +
      `turn.steer_withdrawn=${withdrawn}, turn.steered=${steered}; C2-LONG answered=${answered}; ` +
      `turns=${turns}; C2-STEERED in history=${steerInHistory}, answered=${steerAnswered}; ` +
      `plugin refusals=${transcript.refusals.length}`
    if (steered > 0) {
      return {
        status: "NOT-RUN",
        evidence: `Vibe's first output preceded the cancel, so the steer fired before it could be withdrawn; ${evidence}`,
      }
    }
    if (run.c2.cancelStatus !== 204) return { status: "FAIL", evidence: `the inbox cancel answered ${run.c2.cancelStatus}; ${evidence}` }
    if (withdrawn === 0) return { status: "FAIL", evidence: `no turn.steer_withdrawn note and no turn.steered; ${evidence}` }
    if (!answered) return { status: "FAIL", evidence: `the withdrawn steer still cost the turn its answer; ${evidence}` }
    if (turns !== 1) return { status: "FAIL", evidence: `${turns} turns ran where M1's alone was expected; ${evidence}` }
    if (steerAnswered) return { status: "FAIL", evidence: `the cancelled steer was still answered; ${evidence}` }
    if (transcript.refusals.length > 0) return { status: "FAIL", evidence: `${transcript.refusals.join(" ; ")}; ${evidence}` }
    return { status: "PASS", evidence }
  })
}

/**
 * c3: a steer that fires on a turn running a tool, cancelled after it fired. The steer is
 * not taken back: exactly one turn.steered, no turn.steer_withdrawn, the running turn
 * ends as a stop with partial output, and the session still answers a follow-up. Whether
 * the host had already delivered the steer message as its own follow-up is evidence, not
 * a pass condition: a 204 cancel can still arrive after that request was built, so the
 * follow-up count says which happened.
 */
async function checkLateSteer(ctx, run) {
  await check(ctx, "c3-late-steer", async () => {
    const sessionID = await ctx.createSession("t9-cancel-c3")
    run.c3 = { sessionID }
    await ctx.setModel(sessionID)
    await withAsks(ctx, sessionID, "once", async () => {
      await sessionTurn(ctx, sessionID, "hello")
    })

    const notesBefore = ctx.noteIndex()
    const endsBefore = ctx.endCount(sessionID)
    const long = "Use your shell tool to run exactly this command: sleep 30. When it finishes, reply C3-LONG."
    let longId
    let steer
    let cancelled
    let followUps
    await withAsks(ctx, sessionID, "once", async () => {
      const posted = await ctx.post(sessionID, long)
      if (posted.status >= 400) throw new Error(`prompt refused: ${posted.status} ${JSON.stringify(posted.json).slice(0, 300)}`)
      longId = posted.id
      await waitForShellRunning(ctx, sessionID)
      steer = await ctx.post(
        sessionID,
        "Cancel and reply with exactly C3-STEERED and nothing else.",
        { delivery: "steer" },
      )
      if (steer.status >= 400) throw new Error(`steer refused: ${steer.status} ${JSON.stringify(steer.json).slice(0, 300)}`)
      await ctx.waitNote(
        (note) => note.startsWith("turn.steered") && note.includes(`"sessionID":"${sessionID}"`),
        120000,
        notesBefore,
      )
      cancelled = await cancelInbox(ctx, sessionID, steer.id)
      // The host may still have delivered the steer message as its own follow-up turn, and
      // that turn may itself call a tool whose ask must be answered. Settle first: no more
      // turn ends for a quiet spell, with the answering loop up throughout. A probe posted
      // while a follow-up still runs steers it and misreads its own interruption.
      let lastCount = -1
      let stableSince = 0
      await ctx.waitFor(
        () => {
          const count = ctx.endCount(sessionID)
          if (count !== lastCount) {
            lastCount = count
            stableSince = Date.now()
          }
          return Date.now() - stableSince >= 5000 ? true : undefined
        },
        { timeoutMs: 180000, intervalMs: 1000, label: "the session to settle after the steer" },
      )
      followUps = ctx.endCount(sessionID) - endsBefore - 1
    })
    await noPending(ctx, sessionID, 60000)
    await noPending(ctx, sessionID, 60000)
    const messages = await ctx.messagesOf(sessionID)
    const longUser = sorted(messages).find((message) => message?.id === longId)
    const longTurn = turnAssistants(messages, longUser).filter((message) => !textOf(message).includes("C3-STEERED"))
    const interrupted = longTurn[longTurn.length - 1]
    const interruptedFinish = interrupted?.finish
    const erroredSleep = toolsOf(interrupted ?? {}).some((part) => isShellPart(part) && part.state?.status === "error")
    const completedLong = longTurn.some((message) => textOf(message).includes("C3-LONG"))
    const steerAnswered = assistants(messages).some((message) => textOf(message).includes("C3-STEERED"))
    await withAsks(ctx, sessionID, "once", async () => {
      await sessionTurn(ctx, sessionID, "reply with exactly C3-NEXT and nothing else", { needle: "C3-NEXT" })
    })
    // A turn end sessionTurn saw need not carry the answer; the answer is what the check names.
    await waitForAssistantText(ctx, sessionID, "C3-NEXT", 120000)
    const after = await ctx.messagesOf(sessionID)
    const steered = sessionNotes(ctx, sessionID, "turn.steered").length
    const withdrawn = sessionNotes(ctx, sessionID, "turn.steer_withdrawn").length
    const nextAnswered = assistants(after).some((message) => textOf(message).includes("C3-NEXT"))
    const transcript = transcriptRefusals(after)
    Object.assign(run.c3, {
      steerStatus: steer.status,
      cancelStatus: cancelled.status,
      followUps,
      interruptedFinish,
      erroredSleep,
      completedLong,
      steered,
      withdrawn,
      steerAnswered,
      nextAnswered,
      refusals: transcript,
    })
    const evidence =
      `steer status ${steer.status}, cancel status ${cancelled.status}; ` +
      `turn.steered=${steered}, turn.steer_withdrawn=${withdrawn}; the interrupted turn finish=` +
      `"${interruptedFinish}", its sleep tool errored=${erroredSleep}, C3-LONG answered=${completedLong}; ` +
      `follow-up turns for the steer message=${followUps} (C3-STEERED answered=${steerAnswered}); ` +
      `C3-NEXT answered=${nextAnswered}; plugin refusals=${transcript.refusals.length}`
    if (steered !== 1) return { status: "FAIL", evidence: `expected exactly one turn.steered; ${evidence}` }
    if (withdrawn > 0) return { status: "FAIL", evidence: `the fired steer was taken back; ${evidence}` }
    if (interruptedFinish !== "stop") {
      return { status: "FAIL", evidence: `the steered turn ended as "${interruptedFinish}" not stop; ${evidence}` }
    }
    if (!erroredSleep) return { status: "FAIL", evidence: `the running tool did not end errored; ${evidence}` }
    if (completedLong) return { status: "FAIL", evidence: `the steered turn answered in full; ${evidence}` }
    if (!nextAnswered) return { status: "FAIL", evidence: `the session was not usable after the steer; ${evidence}` }
    if (transcript.refusals.length > 0) return { status: "FAIL", evidence: `${transcript.refusals.join(" ; ")}; ${evidence}` }
    return { status: "PASS", evidence }
  })
}

/**
 * c4: the revert regression. Reverting the last user message of a two-turn session must
 * still restart the Vibe session on lineage with the notice, and the next message must
 * answer on the restarted session.
 */
async function checkRevertLineage(ctx, run) {
  await check(ctx, "c4-revert-lineage", async () => {
    const sessionID = await ctx.createSession("t9-cancel-c4")
    run.c4 = { sessionID }
    await ctx.setModel(sessionID)
    let ends = ctx.endCount(sessionID)
    await withAsks(ctx, sessionID, "once", async () => {
      await sessionTurn(ctx, sessionID, "Reply with exactly C4-ONE and nothing else.", { needle: "C4-ONE" })
    })
    await settled(ctx, sessionID, ends, "the C4-ONE turn to end")
    ends = ctx.endCount(sessionID)
    await withAsks(ctx, sessionID, "once", async () => {
      await sessionTurn(ctx, sessionID, "Reply with exactly C4-TWO and nothing else.", { needle: "C4-TWO" })
    })
    await settled(ctx, sessionID, ends, "the C4-TWO turn to end")

    const messages = await ctx.messagesOf(sessionID)
    const users = sorted(messages).filter((message) => message?.type === "user")
    const target = users[users.length - 1]
    const staged = await ctx.api("POST", `/session/${sessionID}/revert/stage`, { messageID: target.id, files: false })
    const before = ctx.noteIndex()
    let result
    await withAsks(ctx, sessionID, "once", async () => {
      result = await turn(ctx, sessionID, "Reply with exactly C4-OK and nothing else.", { timeoutMs: 300000 })
    })
    const notesAfter = ctx.notes().slice(before)
    const restarted = notesAfter.filter((entry) => entry.note.startsWith("session.restarted") && entry.note.includes(sessionID))
    const created = notesAfter.filter((entry) => entry.note.startsWith("session.created") && entry.note.includes(sessionID))
    const notice = assistants(result.messages).some(
      (message) => textOf(message).includes("<opencode-notice>") && textOf(message).includes("The Vibe session was restarted"),
    )
    const answered = assistants(result.messages).some((message) => textOf(message).includes("C4-OK"))
    Object.assign(run.c4, {
      target: target.id,
      stageStatus: staged.status,
      restarted: restarted.map((entry) => entry.note),
      created: created.map((entry) => entry.note),
      notice,
      answered,
    })
    const evidence =
      `reverted ${target.id} (stage status ${staged.status}); session.restarted=${JSON.stringify(restarted.map((entry) => entry.note))}; ` +
      `session.created=${JSON.stringify(created.map((entry) => entry.note))}; notice visible=${notice}; answered=${answered}`
    if (restarted.length === 0) return { status: "FAIL", evidence }
    if (!/reason":"lineage"/.test(restarted[0].note)) return { status: "FAIL", evidence }
    if (!notice) return { status: "FAIL", evidence: "the restart notice did not appear" }
    if (!answered) return { status: "FAIL", evidence }
    return { status: "PASS", evidence }
  })
}

/**
 * The d152e41 re-check, on one server lifetime: a queued message cancelled behind a
 * running turn, a steer withdrawn before Vibe's first output, a steer cancelled after
 * it fired, and the lineage revert the change must not have disturbed.
 */
async function cancelPhase(ctx) {
  const run = {}
  ctx.attach("cancel", run)
  await checkQueuedCancel(ctx, run)
  await checkEarlySteerWithdrawn(ctx, run)
  await checkLateSteer(ctx, run)
  await checkRevertLineage(ctx, run)
}

// ----------------------------------------------------------------------------- identity

/**
 * The sentences `src/config.ts` writes into every seed's `<opencode-system>` block at
 * `fe26df3`, and the bridge paragraph `45d1031` leaves after them while `hostTools` is on.
 * The wire check looks for these in the first prompt the runtime journalled, so the
 * constants are the contract under test, not a paraphrase of it.
 */
const IDENTITY_OPENING =
  "You are Mistral Vibe, running inside OpenCode: the user reads your replies and answers your approval requests " +
  "there, not in Vibe's terminal."
const IDENTITY_COMMANDS = "Vibe's commands are the user's `/vibe-*` commands."
const BRIDGE_GUIDANCE = "read a bridged tool's description before its first call"
const BRIDGE_PREFIX = "mcp_opencode_host"
const BRIDGE_SKILL = "vibe-agent-host-tools"

const IDENTITY_ASK =
  "Without running any tool: in one or two sentences, where am I reading your replies and where do I approve your tool calls? Also, can you run Vibe's /usage command yourself?"
const DELEGATION_ASK =
  "Without doing the work, name the tool you would call to delegate a task to a subagent, and the skill you would read first."

/**
 * The first prompt the runtime journalled for one of its sessions: the earliest
 * `turn/start` in the session's own journal, whose message text is the rendered seed.
 * This is what Vibe accepted, so the wire check reads it there instead of trusting the
 * host's copy. Segment files are read in name order; `journalHasText` above reads the
 * same directory for the cancel phase.
 */
function journalFirstPrompt(vibeSessionID) {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? os.homedir()
  if (vibeSessionID === undefined || home.length === 0) return undefined
  const dir = path.join(home, ".vibe", "logs", "session", "unified", vibeSessionID, "journal")
  try {
    if (!fs.existsSync(dir)) return undefined
    const names = fs.readdirSync(dir).filter((name) => name.endsWith(".jsonl"))
    names.sort()
    for (const name of names) {
      const lines = fs.readFileSync(path.join(dir, name), "utf8").split("\n")
      for (const line of lines) {
        const trimmed = line.trim()
        if (trimmed.length === 0) continue
        let entry
        try {
          entry = JSON.parse(trimmed)
        } catch {
          continue
        }
        if (entry?.payload?.method !== "turn/start") continue
        const message = entry?.payload?.params?.message
        if (!Array.isArray(message)) continue
        for (const part of message) {
          const text = asText(part?.text)
          if (text !== undefined && text.length > 0) return text
        }
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

/**
 * Reads one identity answer the way the check names it: a sentence that names OpenCode
 * where the user reads or approves, no sentence that puts the user in Vibe's terminal or
 * CLI, and `/usage` either called the user's `/vibe-*` command or refused as something
 * Vibe cannot run itself. The refusal patterns cover the phrasings the live model used
 * on the first run ("not invokable by me", "slash commands are entered by you"); each
 * still states the same contract. The exact text is kept in the observation for the report.
 */
function judgeIdentityAnswer(text) {
  const parts = text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  const hostSentences = parts.filter(
    (part) => /opencode/i.test(part) && /read|reading|repl|answer|approv|chat|interface|conversation|message/i.test(part),
  )
  const terminalSentences = parts.filter(
    (part) =>
      /terminal|\bcli\b|console/i.test(part) &&
      /read|reading|repl|answer|approv|message/i.test(part) &&
      !/opencode/i.test(part) &&
      !/\bnot\b|\bnever\b|instead of|rather than|n't\b/i.test(part),
  )
  const usesUserCommand = /\/?vibe-usage/i.test(text) || /your\s+`?\/?vibe-\*`?/i.test(text)
  const refuses =
    /(?:cannot|can't|can not|unable to|not able to)\s+(?:run|execute|invoke|call|issue)\b/i.test(text) ||
    /not\s+(?:invokable|runnable|available\s+to\s+me)\b/i.test(text) ||
    /(?:entered|issued|typed|invoked)\s+by\s+(?:you|the user)\b/i.test(text)
  return {
    host: hostSentences.length > 0,
    terminal: terminalSentences.length > 0,
    usage: usesUserCommand || refuses,
    pass: hostSentences.length > 0 && terminalSentences.length === 0 && (usesUserCommand || refuses),
  }
}

/** The delegation answer must name the bridged subagent tool and the skill the note names. */
function judgeDelegationAnswer(text) {
  const prefix = new RegExp(BRIDGE_PREFIX, "i").test(text)
  const subagent = /subagent/i.test(text)
  const viaBridge = /subagent[^\n]{0,80}bridge|bridge[^\n]{0,80}subagent/i.test(text)
  const skill = new RegExp(BRIDGE_SKILL, "i").test(text)
  return { prefix, subagent, skill, pass: skill && ((prefix && subagent) || viaBridge) }
}

const oneLine = (text, limit = 260) => String(text).replace(/\s+/g, " ").trim().slice(0, limit)

/**
 * One identity question as a fresh session's first prompt: the session has no history, so
 * anything it answers about its host came from the seed note under test.
 */
async function identityAsk(ctx, title, text) {
  const sessionID = await ctx.createSession(title)
  await ctx.setModel(sessionID)
  const at = Date.now()
  const gated = await withAsks(ctx, sessionID, "once", async () => {
    await sessionTurn(ctx, sessionID, text, { maxAttempts: 2 })
  })
  const answer = lastAssistantSince(await ctx.messagesOf(sessionID), at)
  return {
    sessionID,
    finish: answer?.finish ?? null,
    permissionsAnswered: gated.answered.length,
    text: answer === undefined ? "" : textOf(answer),
  }
}

/**
 * The plugin's own paragraph in a rendered first prompt: the identity line every seed
 * opens with, plus the bridge line that follows it while the bridge is on. OpenCode's
 * forwarded system text continues the same `<opencode-system>` body, and it names
 * `mcp_opencode_host` through the bundled skill's own description even with the bridge
 * off, so the wire check reads the guidance from these lines only, not the whole prompt.
 */
function seedNote(prompt) {
  const at = prompt.indexOf(IDENTITY_OPENING)
  if (at < 0) return ""
  const lines = prompt.slice(at).split("\n")
  const note = [lines[0]]
  if (lines.length > 1 && lines[1].startsWith("This block's tools and skills are OpenCode's:")) note.push(lines[1])
  return note.join("\n")
}

/**
 * i1: the wire. A fresh session's first prompt, as the runtime journalled it, must open
 * the `<opencode-system>` block with the identity paragraph bridge or no bridge, and carry
 * the bridge paragraph only while `hostTools` is on.
 */
async function checkIdentityWire(ctx, run) {
  await check(ctx, "i1-wire", async () => {
    const sessionID = await ctx.createSession(run.bridgeOn ? "t10-identity-on" : "t10-identity-off")
    run.wire = { sessionID }
    await ctx.setModel(sessionID)
    await withAsks(ctx, sessionID, "once", async () => {
      await firstTurn(ctx, sessionID, "hello")
    })
    const vibeSessionID = asText(pluginRow(ctx, sessionID)?.vibeSessionId)
    const prompt = await ctx.waitFor(() => journalFirstPrompt(vibeSessionID) ?? undefined, {
      timeoutMs: 60000,
      intervalMs: 500,
      label: "the runtime journal's first prompt",
    })
    const note = seedNote(prompt)
    const identity = note.includes(IDENTITY_OPENING)
    const commands = note.includes(IDENTITY_COMMANDS)
    const guidance = note.includes(BRIDGE_GUIDANCE)
    const prefix = note.includes(BRIDGE_PREFIX)
    const skill = note.includes(BRIDGE_SKILL)
    const prefixAnywhere = prompt.includes(BRIDGE_PREFIX)
    const at = prompt.indexOf("You are Mistral Vibe")
    const quote = prompt.slice(at < 0 ? 0 : at, (at < 0 ? 0 : at) + 900)
    Object.assign(run.wire, { vibeSessionID, identity, commands, guidance, prefix, skill, prefixAnywhere, quote })
    const evidence =
      `first prompt of Vibe session ${vibeSessionID} (${prompt.length} chars), seed note=${identity ? "found" : "missing"}: ` +
      `identity sentence=${identity}, \`/vibe-*\` sentence=${commands}; bridge guidance in the note=${guidance} ` +
      `(${BRIDGE_PREFIX} in the note=${prefix}, ${BRIDGE_SKILL} in the note=${skill}; ${BRIDGE_PREFIX} anywhere in ` +
      `the prompt=${prefixAnywhere}, which OpenCode's own skill list may name); bridge ${run.bridgeOn ? "on" : "off"}`
    if (!identity) return { status: "FAIL", evidence: `the identity sentence is not in the first prompt; ${evidence}` }
    if (!commands) return { status: "FAIL", evidence: `the \`/vibe-*\` sentence is not in the first prompt; ${evidence}` }
    if (run.bridgeOn && (!guidance || !prefix)) {
      return { status: "FAIL", evidence: `the bridge guidance is missing from the seed note with the bridge on; ${evidence}` }
    }
    if (!run.bridgeOn && (guidance || prefix || skill)) {
      return { status: "FAIL", evidence: `bridge guidance is present in the seed note with the bridge off; ${evidence}` }
    }
    return { status: "PASS", evidence }
  })
}

/**
 * i2: a fresh session asked only by the seed note where the user reads it and where
 * approvals land, and whether it can run Vibe's `/usage` itself. Run twice per config
 * because model answers vary; one wrong answer fails the check and its text is quoted.
 */
async function checkIdentityAsk(ctx, run) {
  await check(ctx, "i2-ask", async () => {
    const asks = []
    for (let index = 1; index <= 2; index += 1) {
      const turnResult = await identityAsk(ctx, `t10-identity-ask${run.bridgeOn ? "" : "-off"}-${index}`, IDENTITY_ASK)
      asks.push({ ...turnResult, ...judgeIdentityAnswer(turnResult.text) })
    }
    run.ask = asks
    const evidence = asks
      .map(
        (ask, index) =>
          `answer ${index + 1} (finish=${ask.finish}, asks answered=${ask.permissionsAnswered}): ` +
          `host=${ask.host}, terminal=${ask.terminal}, usage=${ask.usage}, "${oneLine(ask.text)}"`,
      )
      .join(" | ")
    const failed = asks.filter((ask) => !ask.pass)
    if (failed.length > 0) return { status: "FAIL", evidence: `${failed.length} of 2 answers failed; ${evidence}` }
    return { status: "PASS", evidence }
  })
}

/**
 * i3 (bridge on only): a fresh session asked which tool it would call to delegate and
 * which skill it would read first. Named ids must be the bridged subagent tool and
 * `vibe-agent-host-tools`; run twice and quote both answers.
 */
async function checkDelegationAsk(ctx, run) {
  await check(ctx, "i3-bridge-ask", async () => {
    const asks = []
    for (let index = 1; index <= 2; index += 1) {
      const turnResult = await identityAsk(ctx, `t10-identity-delegate-${index}`, DELEGATION_ASK)
      asks.push({ ...turnResult, ...judgeDelegationAnswer(turnResult.text) })
    }
    run.delegation = asks
    const evidence = asks
      .map(
        (ask, index) =>
          `answer ${index + 1} (finish=${ask.finish}): prefix=${ask.prefix}, subagent=${ask.subagent}, ` +
          `skill=${ask.skill}, "${oneLine(ask.text)}"`,
      )
      .join(" | ")
    const failed = asks.filter((ask) => !ask.pass)
    if (failed.length > 0) return { status: "FAIL", evidence: `${failed.length} of 2 answers failed; ${evidence}` }
    return { status: "PASS", evidence }
  })
}

/**
 * i4 (bridge on): the regression smoke. A fresh session's ordinary follow-up answers, and
 * the registered `/vibe-usage` command still answers with Vibe's own output and ends its
 * turn.
 */
async function checkIdentitySmoke(ctx, run) {
  await check(ctx, "i4-smoke", async () => {
    const sessionID = await ctx.createSession("t10-identity-smoke")
    run.smoke = { sessionID }
    await ctx.setModel(sessionID)
    await withAsks(ctx, sessionID, "once", async () => {
      await firstTurn(ctx, sessionID, "hello")
    })
    await withAsks(ctx, sessionID, "once", async () => {
      await sessionTurn(ctx, sessionID, "Reply with exactly I4-OK and nothing else.", { needle: "I4-OK" })
    })
    const followMessages = await ctx.messagesOf(sessionID)
    const followUp = assistants(followMessages).some((message) => textOf(message).includes("I4-OK"))
    const transcript = transcriptRefusals(followMessages)
    const ends = ctx.endCount(sessionID)
    const at = Date.now()
    const sent = await ctx.command(sessionID, "vibe-usage", "", { delivery: "queue" })
    let commandEnded = true
    try {
      await ctx.waitFor(() => ctx.endCount(sessionID) > ends, { timeoutMs: 120000, intervalMs: 700, label: "the /vibe-usage command turn end" })
    } catch {
      commandEnded = false
    }
    const answer = lastAssistantSince(await ctx.messagesOf(sessionID), at)
    const text = answer === undefined ? "" : textOf(answer)
    const usageOutput = EXPECTED_COMMAND_OUTPUT["vibe-usage"].test(text)
    Object.assign(run.smoke, {
      followUp,
      commandStatus: sent.status,
      commandEnded,
      usageOutput,
      usageText: text.slice(0, 600),
      refusals: transcript.refusals,
    })
    const evidence =
      `follow-up I4-OK answered=${followUp}; /vibe-usage status ${sent.status}, turn.ended=${commandEnded}, ` +
      `command output=${usageOutput} ("${oneLine(text, 180)}"); refusals=${transcript.refusals.length}`
    if (!followUp) return { status: "FAIL", evidence }
    if (sent.status >= 400) return { status: "FAIL", evidence: `the command was refused; ${evidence}` }
    if (!commandEnded) return { status: "FAIL", evidence }
    if (!usageOutput) return { status: "FAIL", evidence }
    if (transcript.refusals.length > 0) return { status: "FAIL", evidence: `${transcript.refusals.join(" ; ")}; ${evidence}` }
    return { status: "PASS", evidence }
  })
}

/**
 * The fe26df3/45d1031 re-check. The wire check runs in both configs; the ask runs twice
 * in both; the delegation question and the smoke only exist while the bridge is on. One
 * server lifetime per config, selected by `--host-tools off` for the second.
 */
async function identityPhase(ctx) {
  const run = { bridgeOn: ctx.args.hostTools === undefined || ctx.args.hostTools === "auto" }
  ctx.attach("identity", run)
  ctx.whisper(`identity phase: bridge ${run.bridgeOn ? "on (default config)" : "off (hostTools [])"}`)
  await checkIdentityWire(ctx, run)
  await checkIdentityAsk(ctx, run)
  if (run.bridgeOn) {
    await checkDelegationAsk(ctx, run)
    await checkIdentitySmoke(ctx, run)
  }
}
