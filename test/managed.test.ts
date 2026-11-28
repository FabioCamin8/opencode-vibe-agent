// The managed-policy gate (SPEC §9.9).
//
// `identity/read` and `account/read` are called before the first prompt. An
// organisation, a workspace or a status Vibe reports as not ready refuses the
// turn, and so does a failure of either call: the default is never "managed
// policy probably does not apply".

import { describe, expect, test } from "bun:test"
import { STORAGE_ADMISSION } from "../src/config.ts"
import { TurnRefused } from "../src/acp/turn.ts"
import { harness, text, userPrompt } from "./lib/harness.ts"

const PROMPT = userPrompt("do the thing")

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

describe("the gate", () => {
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
    const message = await refusal({ account: { status: "suspended" } })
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

describe("the admitted case", () => {
  test("both calls precede the prompt, and null fields are admitted", async () => {
    const h = harness({
      turns: [[{ text: "done" }]],
      identity: { id: "user-1", workspace: null, organization: null },
      account: { status: "ready" },
    })
    const parts = await h.drive({ prompt: PROMPT })
    expect(text(parts)).toBe("done")
    const methods = h
      .entries("recv")
      .map((entry) => String(entry.method))
      .filter((method) => method !== "initialize")
    expect(methods).toEqual(["session/new", "identity/read", "account/read", "session/prompt"])
    await h.dispose()
  })
})
