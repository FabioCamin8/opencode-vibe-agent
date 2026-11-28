// The managed-policy gate (SPEC §9.9) and the allowance gate (SPEC §9.8, B3).
//
// `identity/read` and `account/read` are called after the final model is selected
// and before the first prompt. An organisation, a workspace, a status Vibe reports
// as not ready for the *selected* model, a plan that is not the subscription chat
// plan, a credential that is not a Vibe-scoped key or a user token, pay-as-you-go
// on the account's budget, or a failure of either call refuses the turn: the
// default is never "managed policy probably does not apply", never "the account
// answer for the previous model is close enough", never "the API allowance is
// close enough" and never "paid overage probably stays unused".
//
// The credential fixtures follow the pinned runtime. A subscription login is a
// Vibe-scoped API key in the OS keyring (`vibe/setup/auth/api_key_persistence.py`
// → `set_api_key_in_keyring`), and `_account.py` maps `AccountPlanKind.CHAT` to
// the `vibe` scope, so `apiKey: { scope: "vibe" }` is the documented positive
// case, not a refusal. `apiKey: null` is a user token.
//
// Vibe builds `AccountView` from the session's active model, so these fixtures give
// the fake a per-model answer: a read ordered before the selection would see the
// model the session started on.

import { describe, expect, test } from "bun:test"
import { STORAGE_ADMISSION } from "../src/config.ts"
import { TurnRefused } from "../src/acp/turn.ts"
import { harness, userPrompt, type LogEntry } from "./lib/harness.ts"

const PROMPT = userPrompt("do the thing")

/** The account a subscription account reports: chat plan, no API key (user token). */
const CHAT = { status: "ready", plan: { kind: "chat", name: "PRO", title: "Pro" }, apiKey: null }

/**
 * What the official `vibe --setup` sign-in leaves behind: a Vibe-scoped API key.
 * `_KEY_SCOPES` maps the chat plan to "vibe"; `_api_key` fills the view only for a
 * `Bearer` api-key snapshot, so the preview and the scope are the whole view.
 */
const VIBE_KEY = {
  status: "ready",
  plan: { kind: "chat", name: "PRO", title: "Pro" },
  apiKey: { preview: "****abcd", scope: "vibe", accessScope: "personal_and_shared" },
}

/** What Vibe reports when the selected model is not on its Mistral backend. */
const NOT_MISTRAL = { status: "unavailable", plan: CHAT.plan, apiKey: null }

async function refusal(script: unknown): Promise<string> {
  const h = harness({ turns: [[{ text: "should never run" }]], ...(script as object) })
  const error = await h
    .drive({ prompt: PROMPT })
    .then(() => undefined)
    .catch((cause: unknown) => cause)
  expect(error).toBeInstanceOf(TurnRefused)
  const message = String((error as Error).message)
  // The gate is before the prompt, so Vibe never saw work and no in-flight
  // marker was written.
  expect(h.entries("recv").filter((entry) => entry.method === "session/prompt")).toEqual([])
  expect(h.storage.values.size).toBe(0)
  expect(h.storage.values.has(STORAGE_ADMISSION + "session-1")).toBe(false)
  await h.dispose()
  return message
}

/** The position of the first entry matching `probe`, or -1. */
function index(log: LogEntry[], probe: (entry: LogEntry) => boolean): number {
  return log.findIndex(probe)
}

describe("the managed-policy gate", () => {
  test("an organisation is a refusal", async () => {
    const message = await refusal({ identity: { id: "user-1", organization: { id: "org-1", name: "Acme" } } })
    expect(message).toContain("organization")
    expect(message).toContain("local, non-managed deployments only")
  })

  test("a workspace is a refusal", async () => {
    const message = await refusal({ identity: { id: "user-1", workspace: { id: "ws-1", name: "Team" } } })
    expect(message).toContain("workspace")
  })

  test("an account status other than ready is a refusal", async () => {
    const message = await refusal({ account: { status: "suspended", plan: CHAT.plan } })
    expect(message).toContain("suspended")
    expect(message).toContain("before any inference")
  })

  test("an identity call that fails is a refusal", async () => {
    const message = await refusal({ failIdentity: true })
    expect(message).toContain("managed-policy check failed")
  })

  test("an account call that fails is a refusal", async () => {
    const message = await refusal({ failAccount: true })
    expect(message).toContain("managed-policy check failed")
  })

  test("an identity answer without an identity is a refusal", async () => {
    const message = await refusal({ identity: { email: "user@example.invalid" } })
    expect(message).toContain("no identity")
  })
})

describe("the allowance gate (B3)", () => {
  test("a ready account on the chat plan is admitted", async () => {
    const h = harness({ turns: [[{ text: "done" }]], account: CHAT })
    const parts = await h.drive({ prompt: PROMPT })
    expect(parts.length).toBeGreaterThan(0)
    expect(h.entries("recv").filter((entry) => entry.method === "session/prompt").length).toBe(1)
    await h.dispose()
  })

  test("a ready account on the API plan is refused", async () => {
    const message = await refusal({
      account: { status: "ready", plan: { kind: "api", name: "WORKSPACE", title: "[API] Scale plan" }, apiKey: null },
    })
    expect(message).toContain("plan kind `api`")
    expect(message).toContain("`chat`")
    expect(message).toContain("vibe --setup")
  })

  test("a ready account on the Mistral Code plan is refused", async () => {
    // `_KEY_SCOPES` maps Mistral Code to the "codestral" *key* scope, and billing
    // is read only for a chat plan: it is an API key for another product line.
    const message = await refusal({
      account: { status: "ready", plan: { kind: "mistral_code", name: "E", title: "Mistral Code Enterprise" }, apiKey: null },
    })
    expect(message).toContain("plan kind `mistral_code`")
  })

  test("a ready account on the chat plan with a Vibe-scoped key is admitted", async () => {
    // The subscription login: `vibe --setup` stores a Vibe-scoped key, so a gate
    // that refused any API key would refuse the documented sign-in by construction.
    const h = harness({ turns: [[{ text: "done" }]], account: VIBE_KEY })
    const parts = await h.drive({ prompt: PROMPT })
    expect(parts.length).toBeGreaterThan(0)
    expect(h.entries("recv").filter((entry) => entry.method === "session/prompt").length).toBe(1)
    expect(h.storage.values.has(STORAGE_ADMISSION + "session-1")).toBe(false)
    await h.dispose()
  })

  test("a chat plan with a workspace-scoped key is refused", async () => {
    // `_KEY_SCOPES` maps the API plan to "workspace": such a key draws on the API
    // allowance, whatever plan kind a future runtime pairs it with.
    const message = await refusal({
      account: { status: "ready", plan: CHAT.plan, apiKey: { preview: "****wxyz", scope: "workspace" } },
    })
    expect(message).toContain("scope `workspace`")
    expect(message).toContain("another allowance")
  })

  test("a chat plan with a Mistral Code key is refused", async () => {
    const message = await refusal({
      account: { status: "ready", plan: CHAT.plan, apiKey: { preview: "****code", scope: "codestral" } },
    })
    expect(message).toContain("scope `codestral`")
  })

  test("a key view without a scope is refused, never admitted by default", async () => {
    const message = await refusal({
      account: { status: "ready", plan: CHAT.plan, apiKey: { preview: "****nope" } },
    })
    expect(message).toContain("scope missing")
  })

  test("pay-as-you-go on the account's budget is refused", async () => {
    // Usage past the allowance would be billed instead of paused; the worker never
    // falls back to paid usage (owner constraint).
    const message = await refusal({
      account: {
        status: "ready",
        plan: CHAT.plan,
        apiKey: null,
        budget: { usagePercentage: 42.5, resetAt: "2026-12-01T00:00:00Z", paygEnabled: true },
      },
    })
    expect(message).toContain("pay-as-you-go is enabled on this Mistral account")
    expect(message).toContain("can never spill into paid billing")
  })

  test("an absent budget is admitted, because Vibe still enforces the allowance", async () => {
    // `_budget_view` returns None when the billing read timed out (`_settled`), and
    // a missing budget is not evidence of PAYG.
    const h = harness({
      turns: [[{ text: "done" }]],
      account: { status: "ready", plan: CHAT.plan, apiKey: null, budget: null },
    })
    const parts = await h.drive({ prompt: PROMPT })
    expect(parts.length).toBeGreaterThan(0)
    await h.dispose()
  })

  test("a budget with pay-as-you-go off is admitted", async () => {
    const h = harness({
      turns: [[{ text: "done" }]],
      account: {
        status: "ready",
        plan: CHAT.plan,
        apiKey: null,
        budget: { usagePercentage: 10, resetAt: null, paygEnabled: false },
      },
    })
    const parts = await h.drive({ prompt: PROMPT })
    expect(parts.length).toBeGreaterThan(0)
    await h.dispose()
  })

  test("a missing plan is refused, never assumed", async () => {
    const message = await refusal({ account: { status: "ready", apiKey: null } })
    expect(message).toContain("plan kind as missing")
  })

  test("an unknown plan kind is refused", async () => {
    const message = await refusal({ account: { status: "ready", plan: { kind: "enterprise" }, apiKey: null } })
    expect(message).toContain("plan kind `enterprise`")
  })

  test("the refusal happens after the model is selected and before any prompt", async () => {
    const h = harness({
      turns: [[{ text: "never" }]],
      // The session starts on another model, so the plugin has to select ours.
      models: [
        { id: "other-model", name: "Other" },
        { id: "test-model", name: "Test", thinking: ["low"] },
      ],
      account: { status: "ready", plan: { kind: "api", name: "WORKSPACE" }, apiKey: null },
    })
    await expect(h.drive({ prompt: PROMPT, model: "test-model" })).rejects.toThrow(/plan kind `api`/)
    // The model was written first, so the gate is decided for the model that would
    // actually run; the prompt never followed.
    expect(h.entries("config").map((entry) => [String(entry.configId), String(entry.value)])).toContainEqual([
      "model",
      "test-model",
    ])
    expect(h.entries("recv").filter((entry) => entry.method === "session/prompt")).toEqual([])
    expect(h.storage.values.size).toBe(0)
    await h.dispose()
  })

  test("the account is read for the final model, after the selection and before the prompt", async () => {
    const h = harness({
      turns: [[{ text: "done" }]],
      models: [
        { id: "other-model", name: "Other" },
        { id: "test-model", name: "Test", thinking: ["low"] },
      ],
      // The model the session starts on reports a non-ready status; the selected
      // one is the subscription account. A read ordered before the selection would
      // see the first answer and refuse a turn that is allowed.
      accountByModel: { "other-model": { status: "suspended" }, "test-model": CHAT },
    })
    const out = await h.drive({ prompt: PROMPT, model: "test-model" })
    expect(out.length).toBeGreaterThan(0)
    const log = h.log()
    const selection = index(log, (entry) => entry.ev === "config" && entry.configId === "model")
    const read = index(log, (entry) => entry.ev === "recv" && entry.method === "account/read")
    const prompt = index(log, (entry) => entry.ev === "recv" && entry.method === "session/prompt")
    expect(selection).toBeGreaterThanOrEqual(0)
    expect(selection).toBeLessThan(read)
    expect(read).toBeLessThan(prompt)
    // The fake reports the model the read was answered for.
    expect(h.entries("recv").find((entry) => entry.method === "account/read")!.model).toBe("test-model")
    await h.dispose()
  })

  test("a refusal for the final model is not masked by the initial model's answer", async () => {
    const h = harness({
      turns: [[{ text: "never" }]],
      models: [
        { id: "other-model", name: "Other" },
        { id: "test-model", name: "Test", thinking: ["low"] },
      ],
      // The reverse of the stale case: the initial model is allowed, the selected
      // one is not. A read ordered before the selection would admit this turn.
      accountByModel: { "other-model": CHAT, "test-model": { status: "unauthorized" } },
    })
    await expect(h.drive({ prompt: PROMPT, model: "test-model" })).rejects.toThrow(/`unauthorized`/)
    expect(h.entries("recv").filter((entry) => entry.method === "session/prompt")).toEqual([])
    expect(h.storage.values.size).toBe(0)
    await h.dispose()
  })

  test("a final model that is not on Vibe's Mistral provider is refused", async () => {
    // Vibe answers `unavailable` for the account when the selected model's provider
    // backend is not Mistral (`_account.py:402`), whatever the plan says.
    const message = await refusal({
      models: [
        { id: "other-model", name: "Other" },
        { id: "test-model", name: "Test", thinking: ["low"] },
      ],
      accountByModel: { "other-model": CHAT, "test-model": NOT_MISTRAL },
    })
    expect(message).toContain("`unavailable`")
    expect(message).toContain("not its Mistral inference backend")
  })
})

describe("the admitted case", () => {
  test("both calls precede the prompt, and null fields are admitted", async () => {
    const h = harness({
      turns: [[{ text: "done" }]],
      identity: { id: "user-1", workspace: null, organization: null },
      account: CHAT,
    })
    const parts = await h.drive({ prompt: PROMPT })
    expect(parts.filter((part) => part.type === "text-delta").length).toBe(1)
    const methods = h
      .entries("recv")
      .map((entry) => String(entry.method))
      .filter((method) => method !== "initialize")
    expect(methods).toEqual(["session/new", "identity/read", "account/read", "session/prompt"])
    await h.dispose()
  })
})
