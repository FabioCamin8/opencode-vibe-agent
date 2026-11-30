// Context windows from Vibe's own catalogue (ARCHITECTURE §3.7).
//
// ACP publishes no window, so this file is the only place a real one comes from.
// Every rule here is about refusing to guess: an absent model, an unknown shape, a
// non-integer size and an alias claimed by two different windows all stay unknown,
// and OpenCode's default stands.

import { describe, expect, test } from "bun:test"
import { parseLimits, readLimits } from "../src/model/limits.ts"

function cache(models: unknown[]): string {
  return JSON.stringify({ abc123: { stored_at_timestamp: 1_795_953_523, payload: { models } } })
}

const MODELS = [
  { id: "mistral-large-4-0", aliases: ["mistral-large-4"], max_context_length: 1_048_576 },
  { id: "mistral-medium-latest", aliases: ["mistral-medium"], max_context_length: 262_144 },
  { id: "zai-glm-5-3-flash", aliases: [], max_context_length: 1_048_576 },
  { id: "zai-glm-5-3-flash-vibe-free", aliases: ["zai-glm-5-3"], max_context_length: 262_144 },
]

describe("the model's own image capability", () => {
  const CAPS = [
    { id: "sees-images", capabilities: { vision: true } },
    { id: "text-only", capabilities: { vision: false } },
    { id: "silent" },
    { id: "odd", capabilities: { vision: "yes" } },
    { id: "aliased", aliases: ["friendly-name"], capabilities: { vision: false } },
    { id: "window-only", max_context_length: 1_024 },
    { id: "vision-only", capabilities: { vision: true } },
  ]

  test("a model's own entry answers for it, both ways round", () => {
    const limits = parseLimits(cache(CAPS))
    expect(limits.vision("sees-images")).toBe(true)
    // The runtime advertises one answer for all its models, so a model that says no
    // is the case this exists for: `zai-glm-5-3` is exactly that.
    expect(limits.vision("text-only")).toBe(false)
  })

  test("silence is unknown, not a restriction", () => {
    const limits = parseLimits(cache(CAPS))
    expect(limits.vision("silent")).toBeUndefined()
    expect(limits.vision("not-in-the-catalogue")).toBeUndefined()
    // A value that is not a boolean is not a claim either.
    expect(limits.vision("odd")).toBeUndefined()
  })

  test("an alias answers only when exactly one entry claims it", () => {
    const limits = parseLimits(cache(CAPS))
    expect(limits.vision("friendly-name")).toBe(false)
    const contested = parseLimits(
      cache([
        { id: "a", aliases: ["shared"], capabilities: { vision: true } },
        { id: "b", aliases: ["shared"], capabilities: { vision: false } },
      ]),
    )
    expect(contested.vision("shared")).toBeUndefined()
  })

  test("two entries disagreeing about one id make it unknown", () => {
    const limits = parseLimits(
      cache([
        { id: "twice", capabilities: { vision: true } },
        { id: "twice", capabilities: { vision: false } },
      ]),
    )
    expect(limits.vision("twice")).toBeUndefined()
  })

  test("the window and the capability are independent facts", () => {
    const limits = parseLimits(cache(CAPS))
    // A window without a capability still gives the window.
    expect(limits.context("window-only")).toBe(1_024)
    expect(limits.vision("window-only")).toBeUndefined()
    // A capability without a window still gives the capability.
    expect(limits.vision("vision-only")).toBe(true)
    expect(limits.context("vision-only")).toBeUndefined()
  })
})

describe("the model catalogue", () => {
  test("a model's own id gives its window", () => {
    const limits = parseLimits(cache(MODELS))
    expect(limits.context("mistral-large-4-0")).toBe(1_048_576)
    expect(limits.context("mistral-medium-latest")).toBe(262_144)
  })

  test("an id that is also another entry's alias keeps its own window", () => {
    // `zai-glm-5-3-flash` is the metered model's id and the free variant's alias:
    // the exact id wins, so the larger window is not silently replaced.
    const limits = parseLimits(
      cache([...MODELS, { id: "metered", aliases: ["zai-glm-5-3-flash"], max_context_length: 524_288 }]),
    )
    expect(limits.context("zai-glm-5-3-flash")).toBe(1_048_576)
  })

  test("an alias is used only when one window claims it", () => {
    const limits = parseLimits(
      cache([
        { id: "a", aliases: ["shared"], max_context_length: 1_048_576 },
        { id: "b", aliases: ["shared"], max_context_length: 262_144 },
      ]),
    )
    expect(limits.context("shared")).toBeUndefined()
  })

  test("an exact id two entries disagree about is unknown, not the last one", () => {
    // The rule is the documented one: an exact id claimed twice with conflicting
    // windows is not established, and it must not borrow the alias's answer either.
    const limits = parseLimits(
      cache([
        { id: "twin", aliases: [], max_context_length: 1_048_576 },
        { id: "twin", aliases: ["twin-alias"], max_context_length: 262_144 },
        { id: "other", aliases: ["twin"], max_context_length: 524_288 },
      ]),
    )
    expect(limits.context("twin")).toBeUndefined()
    // The alias of a model whose own entry was rejected is still its own claim.
    expect(limits.context("twin-alias")).toBe(262_144)
  })

  test("an exact id claimed twice with the same window is not a conflict", () => {
    const limits = parseLimits(
      cache([
        { id: "twin", max_context_length: 1_048_576 },
        { id: "twin", max_context_length: 1_048_576 },
      ]),
    )
    expect(limits.context("twin")).toBe(1_048_576)
  })

  test("a model the catalogue does not list stays unknown", () => {
    const limits = parseLimits(cache(MODELS))
    expect(limits.context("some-new-model")).toBeUndefined()
  })

  test("an unusable size is not a window", () => {
    const limits = parseLimits(
      cache([
        { id: "float", max_context_length: 1_048_576.5 },
        { id: "zero", max_context_length: 0 },
        { id: "negative", max_context_length: -1 },
        { id: "string", max_context_length: "1048576" },
        { id: "missing" },
      ]),
    )
    for (const id of ["float", "zero", "negative", "string", "missing"]) expect(limits.context(id)).toBeUndefined()
  })

  test("a document with no catalogue in it yields no limits", () => {
    for (const text of ["", "not json", "[]", "null", "{}", JSON.stringify({ k: { payload: {} } })]) {
      expect(parseLimits(text).context("mistral-large-4-0")).toBeUndefined()
    }
  })

  test("a missing or unreadable file yields no limits, never a failure", () => {
    const missing = readLimits({ home: "/nonexistent-vibe-home" })
    expect(missing.context("mistral-large-4-0")).toBeUndefined()
    const unreadable = readLimits({
      home: "/anywhere",
      read: () => {
        throw new Error("EACCES")
      },
    })
    expect(unreadable.context("mistral-large-4-0")).toBeUndefined()
  })

  test("it reads the catalogue in the Vibe home it is given", () => {
    const seen: string[] = []
    const limits = readLimits({
      env: { VIBE_HOME: "/custom/vibe" } as NodeJS.ProcessEnv,
      read: (path) => {
        seen.push(path)
        return cache(MODELS)
      },
    })
    expect(limits.context("mistral-medium-latest")).toBe(262_144)
    // `VIBE_HOME` is Vibe's own override, so it is honoured over `~/.vibe`.
    expect(seen[0]!.replace(/\\/g, "/")).toBe("/custom/vibe/model_catalog_cache.json")
  })
})
