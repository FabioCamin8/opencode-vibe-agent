// The managed-policy gate (SPEC §9.9) and the allowance gate (SPEC §9.8, B3).
//
// `identity/read` and `account/read` are called before the first prompt. An
// organisation, a workspace, a status Vibe reports as not ready, a plan that is
// not the subscription chat plan, an API key as the active credential, or a
// failure of either call refuses the turn: the default is never "managed policy
// probably does not apply" and never "the API allowance is close enough".

import { describe, expect, test } from "bun:test"
import { STORAGE_ADMISSION } from "../src/config.ts"
import { TurnRefused } from "../src/acp/turn.ts"
import { harness, userPrompt } from "./lib/harness.ts"

const PROMPT = userPrompt("do the thing")

/** The account a subscription account reports: chat plan, no API key. */
const CHAT = { status: "ready", plan: { kind: "chat", name: "PRO", title: "Pro" }, apiKey: null }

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

  test("a chat plan with an API key as the active credential is refused", async () => {
    const message = await refusal({
      account: { status: "ready", plan: CHAT.plan, apiKey: { preview: "****abcd", scope: "vibe" } },
    })
    expect(message).toContain("API key")
    expect(message).toContain("official sign-in")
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
