// A live OpenCode session driven end to end, for watching the plugin work.
//
// Unlike run-acceptance.mjs this asserts almost nothing: it boots opencode with the
// plugin built from a worktree, posts one prompt, and streams every message of every
// session it can see — the parent and any subagent sessions — to stdout and to
// <run>/transcript.jsonl. It exists so a human can read what actually happened, and so
// a subagent that is itself a Vibe agent can be exercised, which the assertion rig
// deliberately does not do (its child is scripted).
//
//   node tools/acceptance/live-session.mjs --plugin-root <worktree> \
//     --vibe-acp <vibe-acp.exe> --opencode <opencode.exe> \
//     --model vibe-agent/<id> --child-model vibe-agent/<id> \
//     --prompt-file <file.md> --out <dir> [--port 4790] [--deadline-ms 600000]
//
// Nothing is written into --plugin-root; the plugin is copied into the run directory.

import { spawn } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import path from "node:path"

const WIN = (value) => String(value).replaceAll("\\", "/")
const ts = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "")
const now = () => new Date().toISOString()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function parseArgs(argv) {
  const args = {}
  const next = () => {
    const value = argv.shift()
    if (value === undefined) throw new Error("a flag is missing its value")
    return value
  }
  while (argv.length > 0) {
    const flag = argv.shift()
    switch (flag) {
      case "--plugin-root": args.pluginRoot = next(); break
      case "--vibe-acp": args.vibeAcp = next(); break
      case "--opencode": args.opencode = next(); break
      case "--model": args.model = next(); break
      case "--child-model": args.childModel = next(); break
      case "--prompt-file": args.promptFile = next(); break
      case "--out": args.out = next(); break
      case "--port": args.port = Number(next()); break
      case "--deadline-ms": args.deadlineMs = Number(next()); break
      case "--bridge-binary": args.bridgeBinary = next(); break
      case "--reuse-plugin": args.reusePlugin = next(); break
      default: throw new Error(`unknown flag: ${flag}`)
    }
  }
  return args
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2))
}

async function portFree(port) {
  return await new Promise((resolve) => {
    const server = net.createServer()
    server.once("error", () => resolve(false))
    server.once("listening", () => server.close(() => resolve(true)))
    server.listen(port, "127.0.0.1")
  })
}

async function pickPort(preferred) {
  if (preferred && (await portFree(preferred))) return preferred
  const base = preferred ?? 4790
  for (let offset = 0; offset < 40; offset += 1) {
    const candidate = base + offset
    if (await portFree(candidate)) return candidate
  }
  throw new Error(`no free port near ${base}`)
}

function makeApi(port, password) {
  const base = `http://127.0.0.1:${port}/api`
  const auth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64")
  return async function api(method, route, body, timeoutMs = 60000) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetch(base + route, {
        method,
        headers: { authorization: auth, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      })
      const text = await response.text()
      let json
      try {
        json = JSON.parse(text)
      } catch {
        json = { raw: text }
      }
      return { status: response.status, json }
    } catch (error) {
      return { status: 0, json: { error: String(error?.message ?? error) } }
    } finally {
      clearTimeout(timer)
    }
  }
}

/** A one-line reading of a message, whatever shape opencode returns. */
function summarise(message) {
  const type = message?.type ?? message?.role ?? "?"
  if (message?.error) {
    const errorType = message.error.type ?? "error"
    const errorMessage = String(message.error.message ?? "").slice(0, 160)
    return `${type} ${message.outcome ?? ""} ${errorType}: ${errorMessage}`
  }
  const parts = Array.isArray(message?.parts) ? message.parts : []
  const pieces = []
  for (const part of parts) {
    if (typeof part?.text === "string" && part.text.trim().length > 0) {
      pieces.push(`text(${part.text.trim().replace(/\s+/g, " ").slice(0, 240)})`)
    } else if (part?.tool) {
      const name = part.tool?.name ?? part.tool
      const state = part.state?.status ?? part.state?.title ?? ""
      pieces.push(`tool:${name}${state ? `[${state}]` : ""}`)
    } else if (part?.type) {
      pieces.push(`part:${part.type}`)
    }
  }
  return `${type}${pieces.length > 0 ? " | " + pieces.join(" ") : ""}`
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const required = ["pluginRoot", "vibeAcp", "opencode", "model", "childModel", "promptFile", "out"]
  for (const key of required) if (!args[key]) throw new Error(`--${key} is required`)
  const deadlineMs = args.deadlineMs ?? 600000

  const pluginRoot = WIN(path.resolve(args.pluginRoot))
  const opencodeExe = WIN(path.resolve(args.opencode))
  const vibeAcp = WIN(path.resolve(args.vibeAcp))
  const bridgeBinary = WIN(path.resolve(args.bridgeBinary ?? process.execPath))
  for (const [label, file] of [["opencode", opencodeExe], ["vibe-acp", vibeAcp], ["bridge binary", bridgeBinary]]) {
    if (!fs.existsSync(file)) throw new Error(`${label} not found: ${file}`)
  }
  const prompt = fs.readFileSync(path.resolve(args.promptFile), "utf8")

  const outRoot = path.resolve(args.out)
  const runDir = path.join(outRoot, `live-${ts()}`)
  for (const dir of ["home", "xdg/config", "xdg/data", "xdg/cache", "xdg/state", "work", "tmp"]) {
    fs.mkdirSync(path.join(runDir, dir), { recursive: true })
  }
  const whisper = (line) => {
    const stamped = `${now()} ${line}`
    console.log(stamped)
    fs.appendFileSync(path.join(runDir, "live.log"), stamped + "\n")
  }

  // The plugin, copied (never built in place). `--reuse-plugin` points at a previous
  // run's copy instead, so a retry does not pay the 226 MB copy again.
  const pluginDir = args.reusePlugin ? WIN(path.resolve(args.reusePlugin)) : path.join(runDir, "plugin")
  if (args.reusePlugin) {
    if (!fs.existsSync(path.join(pluginDir, "src", "plugin.ts"))) throw new Error(`--reuse-plugin has no src/plugin.ts: ${pluginDir}`)
    whisper(`reusing plugin copy ${pluginDir}`)
  } else {
    fs.cpSync(path.join(pluginRoot, "src"), path.join(pluginDir, "src"), { recursive: true })
    fs.copyFileSync(path.join(pluginRoot, "package.json"), path.join(pluginDir, "package.json"))
    fs.cpSync(path.join(pluginRoot, "node_modules"), path.join(pluginDir, "node_modules"), { recursive: true })
  }

  const xdg = path.join(runDir, "xdg")
  const configFile = path.join(xdg, "config", "opencode", "opencode.json")
  writeJson(configFile, {
    plugins: [{ package: WIN(pluginDir), options: { binary: vibeAcp, hostTools: ["subagent"], bridgeBinary } }],
    agents: { general: { model: args.childModel } },
    permissions: [{ action: "subagent", resource: "general", effect: "allow" }],
  })

  const password = `live-${ts()}-${Math.floor(Math.random() * 1e6)}`
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (/(API_KEY|TOKEN|SECRET|PASSWORD)$/i.test(key)) continue
    env[key] = value
  }
  Object.assign(env, {
    HOME: WIN(path.join(runDir, "home")),
    USERPROFILE: WIN(path.join(runDir, "home")),
    XDG_CONFIG_HOME: WIN(path.join(xdg, "config")),
    XDG_DATA_HOME: WIN(path.join(xdg, "data")),
    XDG_CACHE_HOME: WIN(path.join(xdg, "cache")),
    XDG_STATE_HOME: WIN(path.join(xdg, "state")),
    TMP: WIN(path.join(runDir, "tmp")),
    TEMP: WIN(path.join(runDir, "tmp")),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_PASSWORD: password,
    VIBE_HOME: "C:/Users/User/.vibe",
    VIBE_AGENT_DEBUG: "1",
  })

  const port = await pickPort(args.port ?? 4790)
  whisper(`run ${runDir}`)
  whisper(`plugin ${pluginDir}`)
  whisper(`parent model ${args.model} / child model ${args.childModel} / port ${port}`)

  const serveLog = path.join(runDir, "opencode-serve.log")
  fs.writeFileSync(serveLog, "")
  const server = spawn(opencodeExe, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: path.join(runDir, "work"),
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  })
  server.stdout.on("data", (chunk) => fs.appendFileSync(serveLog, chunk))
  server.stderr.on("data", (chunk) => fs.appendFileSync(serveLog, chunk))
  const kill = () => {
    try {
      if (process.platform === "win32") {
        spawn("taskkill", ["/PID", String(server.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
      } else {
        server.kill("SIGTERM")
      }
    } catch {
      /* already gone */
    }
  }
  process.on("exit", kill)

  const api = makeApi(port, password)
  const deadline = Date.now() + deadlineMs
  try {
    let healthy = false
    for (let attempt = 0; attempt < 240 && !healthy && Date.now() < deadline; attempt += 1) {
      if (server.exitCode !== null) break
      const health = await api("GET", "/session", undefined, 5000)
      if (health.status === 200) healthy = true
      else await sleep(500)
    }
    if (!healthy) throw new Error(`server never answered (see ${serveLog})`)
    whisper("server healthy")

    let parentId
    let attempt = 0
    while (!parentId && attempt < 30 && Date.now() < deadline) {
      attempt += 1
      const created = await api("POST", "/session", {})
      parentId = created.json?.data?.id ?? created.json?.id
      if (!parentId) {
        whisper(`session create attempt ${attempt}: status ${created.status} body ${JSON.stringify(created.json).slice(0, 200)}`)
        await sleep(2000)
      }
    }
    if (!parentId) throw new Error(`could not create a session after ${attempt} attempts (see ${serveLog})`)
    whisper(`parent session ${parentId}`)

    const [providerID, ...rest] = String(args.model).split("/")
    const id = rest.join("/")
    const modelSet = await api("POST", `/session/${parentId}/model`, { model: { providerID, id } })
    whisper(`model set: ${JSON.stringify(modelSet.json).slice(0, 200)}`)

    // Wait for the plugin's catalogue to land before saying anything: activation publishes
    // its first provider.updated immediately, and the async discovery reloads the provider
    // when the models arrive (typically ~18 s later on this profile). Posting earlier only
    // gets provider.no-route, and a retry would duplicate the user message.
    const opencodeLog = path.join(runDir, "xdg", "data", "opencode", "log", "opencode.log")
    const providerUpdates = () => {
      if (!fs.existsSync(opencodeLog)) return 0
      return (fs.readFileSync(opencodeLog, "utf8").match(/event\.type=provider\.updated/g) ?? []).length
    }
    const waitBegan = Date.now()
    while (providerUpdates() < 2 && Date.now() - waitBegan < 120000 && Date.now() < deadline) {
      await sleep(1000)
    }
    whisper(`catalogue ready after ${Math.round((Date.now() - waitBegan) / 1000)} s (provider.updated ${providerUpdates()})`)

    whisper("posting the prompt")
    await api("POST", `/session/${parentId}/prompt`, { text: prompt }, Math.max(60000, deadlineMs - 20000))
    whisper("prompt accepted")

    // The plugin discovers its catalogue asynchronously after activation, so the first
    // prompt can land before any route exists. That failure runs no model and costs no
    // inference, so the prompt is simply re-posted until the provider can resolve it.
    const noRoute = (messages) =>
      messages.some(
        (message) =>
          (message?.type ?? message?.role) === "idle" && String(message?.error?.type ?? "") === "provider.no-route",
      )

    // Stream everything the server can see until the deadline or until the parent has
    // answered and nothing is running. Message ids are the cursor: the same id is never
    // printed twice.
    const seen = new Set()
    const transcript = path.join(runDir, "transcript.jsonl")
    fs.writeFileSync(transcript, "")
    let idle = 0
    let serveRead = 0
    let attempts = 1
    let reposts = 0
    let lastRepostAt = 0
    const postPrompt = async () => {
      const sent = await api("POST", `/session/${parentId}/prompt`, { text: prompt }, Math.max(60000, deadlineMs - 20000))
      attempts += 1
      whisper(`prompt accepted: status ${sent.status} (post ${attempts})`)
    }
    while (Date.now() < deadline) {
      // The plugin's own diagnostics are the only place the park and wake show up:
      // print every new [vibe-agent] line as it appears.
      const serveText = fs.existsSync(serveLog) ? fs.readFileSync(serveLog, "utf8") : ""
      if (serveText.length > serveRead) {
        for (const raw of serveText.slice(serveRead).split("\n")) {
          if (raw.includes("[vibe-agent]")) whisper(`plugin ${raw.trim()}`)
        }
        serveRead = serveText.length
      }
      const sessions = (await api("GET", "/session")).json?.data ?? []
      for (const session of sessions) {
        const sessionId = session?.id
        if (!sessionId) continue
        const messages = (await api("GET", `/session/${sessionId}/message`)).json?.data ?? []
        for (const message of messages) {
          const key = `${sessionId}:${message?.info?.id ?? message?.id ?? JSON.stringify(message).slice(0, 80)}`
          if (seen.has(key)) continue
          seen.add(key)
          const tag = sessionId === parentId ? "parent" : `child(${session?.title ?? sessionId.slice(0, 8)})`
          const line = `${tag} ${summarise(message)}`
          fs.appendFileSync(transcript, JSON.stringify({ at: now(), session: tag, message }) + "\n")
          whisper(line)
        }
      }
      const parentMessages = (await api("GET", `/session/${parentId}/message`)).json?.data ?? []
      if (noRoute(parentMessages) && reposts < 24 && Date.now() - lastRepostAt > 5000) {
        reposts += 1
        lastRepostAt = Date.now()
        whisper(`no route yet; re-posting the prompt (repost ${reposts})`)
        await postPrompt()
        continue
      }
      const answered = parentMessages.some((message) => (message?.type ?? message?.role) === "assistant")
      const busy = sessions.some((session) => session?.state === "running" || session?.status === "running")
      if (answered && !busy) {
        idle += 1
        if (idle >= 3) break
      } else {
        idle = 0
      }
      await sleep(2000)
    }
    whisper(`done; transcript ${transcript}; serve log ${serveLog}`)
  } finally {
    kill()
    await sleep(1500)
  }
}

main().catch((error) => {
  console.error(`live-session failed: ${String(error?.stack ?? error)}`)
  process.exitCode = 1
})
