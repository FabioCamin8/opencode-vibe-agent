// Live gate L0: read-only identity and account probe against the installed Vibe.
// initialize + session/new + _identity/read + _account/read. No prompt, no
// set_config_option, so no inference and no default written. Prints only the
// fields SPEC §5 checks; identifiers and key previews are never printed.
//
// Usage: bun poc/live/probe.ts

import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { AcpClient } from "../../src/acp/client.ts"
import { childEnv } from "../../src/runtime/process.ts"
import { locate } from "../../src/runtime/locate.ts"

const vibeHome = process.env.VIBE_HOME ?? join(homedir(), ".vibe")
const config = join(vibeHome, "config.toml")
const hash = () => (existsSync(config) ? createHash("sha256").update(readFileSync(config)).digest("hex") : "absent")

const binary = locate()
if (!binary) throw new Error("vibe-acp not found")
const before = hash()
const cwd = mkdtempSync(join(tmpdir(), "vibe-agent-probe-"))
const client = AcpClient.start({
  binary,
  cwd,
  env: childEnv(process.env),
  onUpdate: () => {},
  onPermission: async () => "cancelled",
})
const out: Record<string, unknown> = { binary: binary.replace(homedir(), "~") }
try {
  await client.initialize()
  const session = await client.newSession(cwd)
  out.models = session.configOptions?.find((o) => o.id === "model")?.options?.length
  const identity = await client.readIdentity(session.sessionId)
  const account = (await client.readAccount(session.sessionId)) as Record<string, any>
  out.identityKeys = Object.keys(identity)
  const shape = (v: any): any => v === null ? null : Array.isArray(v) ? v.map(shape) : typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, /^(kind|type|role|plan|isPersonal|personal|is_personal|tier|status)$/i.test(k) ? x : shape(x)])) : typeof v
  out.identityShape = { workspace: shape(identity.workspace), organization: shape(identity.organization) }
  out.identityTenancy = {
    organization: identity.organization != null || identity.organizationId != null,
    workspace: identity.workspace != null || identity.workspaceId != null,
  }
  out.status = account.status
  out.planKind = account.plan?.kind
  out.planTitle = account.plan?.title
  out.apiKeyScope = account.apiKey ? (account.apiKey.scope ?? "missing") : "absent"
  out.budget = account.budget
    ? { paygEnabled: account.budget.paygEnabled, usagePercentage: account.budget.usagePercentage }
    : "absent"
} catch (error) {
  out.error = String((error as Error).message ?? error)
} finally {
  out.teardown = await client.close()
  rmSync(cwd, { recursive: true, force: true })
}
out.configUnchanged = before === hash()
console.log(JSON.stringify(out, null, 2))
