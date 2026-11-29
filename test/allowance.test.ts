// Credentials and billing (ARCHITECTURE §5; A3).
//
// Two layers: `decideAllowance`/`requireIdentity` as data, and the session layer,
// which must fail closed *before* any prompt. Nothing here reads or stores a
// credential — the fake reports what Vibe's own `account/read` would.

import { describe, expect, test } from "bun:test"
import { decideAllowance, requireIdentity, Refused } from "../src/acp/sessions.ts"
import { conversation, harness, settleTurn, userPrompt } from "./lib/harness.ts"

/** The budget every admitted fixture carries: literally `paygEnabled: false`. */
const NO_PAYG = { usagePercentage: 12.5, resetAt: "2026-12-01T00:00:00Z", paygEnabled: false }
const CHAT = { status: "ready", plan: { kind: "chat", name: "PRO", title: "Pro" }, apiKey: null, budget: NO_PAYG }

describe("the identity answer", () => {
  test("a local account with an id passes", () => {
    expect(() => requireIdentity({ id: "user-1", workspace: null, organization: null })).not.toThrow()
    expect(() => requireIdentity({ id: "user-1" })).not.toThrow()
  })

  test("a personal account's own workspace and organisation pass (live probe L0 shape)", () => {
    const personal = { id: "u", workspace: { id: "w", name: "n" }, organization: { id: "o", name: "n" } }
    expect(() => requireIdentity(personal)).not.toThrow()
  })

  test("an answer without an identity is refused", () => {
    expect(() => requireIdentity({})).toThrow(/carries no identity/)
    expect(() => requireIdentity({ id: "" })).toThrow(/carries no identity/)
  })
})

describe("the allowance", () => {
  test("a ready chat account with a Vibe key and PAYG off passes", () => {
    expect(() => decideAllowance(CHAT)).not.toThrow()
    expect(() =>
      decideAllowance({ ...CHAT, apiKey: { scope: "vibe" } }),
    ).not.toThrow()
    // An absent `apiKey` is Vibe's own user token, which reads the same plan.
    expect(() => decideAllowance({ ...CHAT, apiKey: undefined })).not.toThrow()
  })

  test("a status other than ready is refused", () => {
    expect(() => decideAllowance({ ...CHAT, status: "unavailable" })).toThrow(/account status/)
    expect(() => decideAllowance({ ...CHAT, status: undefined })).toThrow(/account status/)
  })

  test("a plan other than chat is refused", () => {
    expect(() => decideAllowance({ ...CHAT, plan: { kind: "api" } })).toThrow(/plan kind/)
    expect(() => decideAllowance({ ...CHAT, plan: { kind: "mistral_code" } })).toThrow(/plan kind/)
    expect(() => decideAllowance({ ...CHAT, plan: undefined })).toThrow(/plan kind/)
  })

  test("the organisation-managed Team plan is refused", () => {
    expect(() => decideAllowance({ ...CHAT, plan: { kind: "chat", name: "TEAM", title: "Team" } })).toThrow(
      /managed deployment/,
    )
  })

  test("a credential that is not a Vibe key is refused", () => {
    expect(() => decideAllowance({ ...CHAT, apiKey: { scope: "workspace" } })).toThrow(/scope/)
    expect(() => decideAllowance({ ...CHAT, apiKey: {} })).toThrow(/scope/)
  })

  test("PAYG on, unknown or absent is refused", () => {
    expect(() => decideAllowance({ ...CHAT, budget: { ...NO_PAYG, paygEnabled: true } })).toThrow(/pay-as-you-go is enabled/)
    expect(() => decideAllowance({ ...CHAT, budget: { ...NO_PAYG, paygEnabled: undefined } })).toThrow(
      /no pay-as-you-go setting/,
    )
    expect(() => decideAllowance({ ...CHAT, budget: undefined })).toThrow(/could not confirm/)
    expect(() => decideAllowance({ ...CHAT, budget: null })).toThrow(/could not confirm/)
    // Only the literal `false` is evidence, so a string is not.
    expect(() => decideAllowance({ ...CHAT, budget: { ...NO_PAYG, paygEnabled: "false" } })).toThrow()
  })
})

describe("A3 the gate runs before any prompt", () => {
  const refused = [
    ["an absent budget", { ...CHAT, budget: undefined }, /could not confirm/],
    ["a malformed budget", { ...CHAT, budget: { paygEnabled: "no" } }, /pay-as-you-go/],
    ["PAYG enabled", { ...CHAT, budget: { ...NO_PAYG, paygEnabled: true } }, /pay-as-you-go is enabled/],
    ["an API plan", { ...CHAT, plan: { kind: "api" } }, /plan kind/],
    ["an unavailable account", { ...CHAT, status: "unavailable" }, /account status/],
    ["a namespace key", { ...CHAT, apiKey: { scope: "workspace" } }, /scope/],
  ] as const

  for (const [name, account, message] of refused) {
    test(`${name} never reaches a prompt`, async () => {
      const h = harness({ account, turns: [[{ text: "must not run" }]] })
      const result = await h.settle({ prompt: userPrompt("go") })
      expect(result.error).toBeInstanceOf(Refused)
      expect(String((result.error as Error).message)).toMatch(message)
      // The gate is what stopped it: the session opened, nothing was prompted.
      expect(h.prompts()).toHaveLength(0)
      await h.dispose()
    })
  }

  test("a managed deployment never reaches a prompt", async () => {
    const h = harness({ account: { ...CHAT, plan: { kind: "chat", name: "TEAM", title: "Team" } }, turns: [[{ text: "no" }]] })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(String((result.error as Error).message)).toMatch(/managed deployment/)
    expect(h.prompts()).toHaveLength(0)
    await h.dispose()
  })

  test("an identity read that fails is a refusal, not a default", async () => {
    const h = harness({ failIdentity: true, turns: [[{ text: "no" }]] })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(String((result.error as Error).message)).toMatch(/credential check failed/)
    expect(h.prompts()).toHaveLength(0)
    await h.dispose()
  })

  test("an account read that fails is a refusal, not a default", async () => {
    const h = harness({ failAccount: true, turns: [[{ text: "no" }]] })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(String((result.error as Error).message)).toMatch(/credential check failed/)
    expect(h.prompts()).toHaveLength(0)
    await h.dispose()
  })

  test("a model switch pushed during the account read refuses the turn and drops the attestation", async () => {
    const h = harness({
      models: [
        { id: "test-model", name: "Test", thinking: ["low"] },
        { id: "other", name: "Other", thinking: ["low"] },
      ],
      switchOnAccount: "other",
      turns: [[{ text: "must not run" }]],
    })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(result.error).toBeDefined()
    expect(String((result.error as Error).message)).toMatch(/model/)
    // The account answer described a model other than the one that would run.
    expect(h.prompts()).toHaveLength(0)
    await h.dispose()
  })

  test("the gate is read once per session and again after a model change", async () => {
    const h = harness({
      models: [
        { id: "test-model", name: "Test", thinking: ["low"] },
        { id: "other", name: "Other", thinking: ["low"] },
      ],
      turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]],
    })
    const reads = (): number => h.entries("recv").filter((entry) => entry.method === "_account/read").length
    await settleTurn(h.sessions, { prompt: userPrompt("one") })
    expect(reads()).toBe(1)
    // A later turn on the same model reuses the answer it already checked.
    await settleTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(reads()).toBe(1)
    // An effective model change re-reads it.
    await settleTurn(h.sessions, { prompt: conversation("one", "two", "three"), model: "other" })
    expect(reads()).toBe(2)
    await h.dispose()
  })
})
