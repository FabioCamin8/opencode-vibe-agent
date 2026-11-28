// The permission mapping and answer choice (SPEC §4, §9.4, §9.5).
//
// Every case here is about what OpenCode is asked, not about what Vibe is told:
// the resource forms, the refusals, and the option that is selected.

import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { Effect, Fiber } from "effect"
import {
  answer,
  canonicalTarget,
  checks,
  decide,
  map,
  type AnnouncedCall,
  type AssertRequest,
} from "../src/acp/permission.ts"
import type { PermissionRequest } from "../src/acp/client.ts"

const slash = (value: string) => value.replaceAll("\\", "/")

/** Symlinks need a privilege on Windows; skip the case where it is refused. */
function canSymlink(): boolean {
  const root = mkdtempSync(join(tmpdir(), "vibe-symlink-"))
  writeFileSync(join(root, "target"), "x")
  try {
    symlinkSync(join(root, "target"), join(root, "link"))
    return existsSync(join(root, "link"))
  } catch {
    return false
  }
}

function workspace(): { location: string; outside: string } {
  const root = mkdtempSync(join(tmpdir(), "vibe-permission-"))
  const location = join(root, "work")
  const outside = join(root, "outside")
  mkdirSync(location, { recursive: true })
  mkdirSync(outside, { recursive: true })
  return { location, outside }
}

function request(id: string, overrides: Partial<PermissionRequest["toolCall"]> = {}, sessionId = "acp-1"): PermissionRequest {
  return {
    sessionId,
    toolCall: { toolCallId: id, ...overrides },
    options: [
      { optionId: "allow_once", kind: "allow_once" },
      { optionId: "allow_always", kind: "allow_always" },
      { optionId: "allow_always_permanent", kind: "allow_always" },
      { optionId: "reject_once", kind: "reject_once" },
    ],
  }
}

function announced(id: string, tool: string, input: unknown): Map<string, AnnouncedCall> {
  return new Map([[id, { id, tool, rawInput: input }]])
}

describe("the file resource forms", () => {
  test("an inside file is a workspace-relative, slash-normalised resource", () => {
    const { location } = workspace()
    mkdirSync(join(location, "src"))
    writeFileSync(join(location, "src", "a.ts"), "x")
    const file = join(location, "src", "a.ts")
    const mapping = map({
      request: request("c1"),
      acpSessionId: "acp-1",
      calls: announced("c1", "read_file", { file_path: file }),
      location,
    })
    expect(mapping.kind).toBe("assert")
    if (mapping.kind !== "assert") return
    expect(mapping.checks).toEqual([{ action: "read", resources: ["src/a.ts"] }])
    // A relative deny such as `src/**` settles this resource; an absolute path
    // would not (Oracle B3).
    expect(mapping.checks[0]!.resources[0]!.startsWith(location)).toBe(false)
  })

  test("a new file is canonicalised through its parent", () => {
    const { location } = workspace()
    mkdirSync(join(location, "docs"))
    const mapping = map({
      request: request("c1"),
      acpSessionId: "acp-1",
      calls: announced("c1", "write_file", { file_path: join(location, "docs", "new.md") }),
      location,
    })
    if (mapping.kind !== "assert") throw new Error(`expected assert, got ${mapping.kind}`)
    expect(mapping.checks).toEqual([{ action: "edit", resources: ["docs/new.md"] }])
  })

  test("an outside file needs its directory glob and its own action", () => {
    const { location, outside } = workspace()
    writeFileSync(join(outside, "b.txt"), "x")
    const file = join(outside, "b.txt")
    const mapping = map({
      request: request("c1"),
      acpSessionId: "acp-1",
      calls: announced("c1", "edit", { file_path: file }),
      location,
    })
    if (mapping.kind !== "assert") throw new Error(`expected assert, got ${mapping.kind}`)
    expect(mapping.checks).toEqual([
      { action: "external_directory", resources: [slash(join(outside, "*"))] },
      { action: "edit", resources: [slash(file)] },
    ])
  })

  test.skipIf(!canSymlink())("a symlink to the outside is judged as its target", () => {
    const { location, outside } = workspace()
    const secret = join(outside, "secret.txt")
    writeFileSync(secret, "x")
    const link = join(location, "innocent.txt")
    symlinkSync(secret, link)
    if (!existsSync(link)) return
    const target = canonicalTarget(location, link)
    expect(target?.inside).toBe(false)
    expect(target?.absolute).toBe(secret)
    const mapping = map({
      request: request("c1"),
      acpSessionId: "acp-1",
      calls: announced("c1", "read_file", { file_path: link }),
      location,
    })
    if (mapping.kind !== "assert") throw new Error(`expected assert, got ${mapping.kind}`)
    expect(mapping.checks[0]).toEqual({ action: "external_directory", resources: [slash(join(outside, "*"))] })
  })

  test("the checks never carry a save or a second resource entry", () => {
    const { location } = workspace()
    writeFileSync(join(location, "a.txt"), "x")
    const mapping = map({
      request: request("c1"),
      acpSessionId: "acp-1",
      calls: announced("c1", "read_file", { file_path: join(location, "a.txt") }),
      location,
    })
    if (mapping.kind !== "assert") throw new Error("expected assert")
    for (const check of mapping.checks) {
      expect(Object.keys(check).sort()).toEqual(["action", "resources"])
      expect(check.resources.length).toBe(1)
    }
  })
})

describe("refusals", () => {
  const { location } = workspace()
  writeFileSync(join(location, "a.txt"), "x")
  const inside = join(location, "a.txt")

  const refused = (input: { calls: Map<string, AnnouncedCall>; request?: PermissionRequest; location?: string }) => {
    const mapping = map({
      request: input.request ?? request("c1"),
      acpSessionId: "acp-1",
      calls: input.calls,
      location: input.location ?? location,
    })
    return mapping.kind === "refuse" ? mapping.reason : undefined
  }

  test("a request with nothing announced before it", () => {
    expect(refused({ calls: new Map() })).toContain("no announced tool call")
  })

  test("another ACP session", () => {
    expect(refused({ calls: announced("c1", "read_file", { file_path: inside }), request: request("c1", {}, "acp-2") })).toContain(
      "another ACP session",
    )
  })

  test("a tool outside the catalogue", () => {
    expect(refused({ calls: announced("c1", "bash", { file_path: inside }) })).toContain("no OpenCode action")
  })

  test("a request that names another tool than the announcement", () => {
    expect(
      refused({
        calls: announced("c1", "read_file", { file_path: inside }),
        request: request("c1", { _meta: { tool_name: "write_file" } }),
      }),
    ).toContain("names write_file")
  })

  test("a request whose input differs from the announcement", () => {
    expect(
      refused({
        calls: announced("c1", "read_file", { file_path: inside }),
        request: request("c1", { rawInput: { file_path: join(location, "other.txt") } }),
      }),
    ).toContain("differs from the announced input")
  })

  test("an announcement without a file target", () => {
    expect(refused({ calls: announced("c1", "read_file", { file_path: 42 }) })).toContain("no file_path")
  })

  test("a target that is not canonical", () => {
    expect(refused({ calls: announced("c1", "read_file", { file_path: join(location, "missing", "a.txt") }) })).toContain(
      "not a canonical file",
    )
  })

  test("a relative file_path resolves against the location", () => {
    expect(refused({ calls: announced("c1", "read_file", { file_path: "a.txt" }) })).toBeUndefined()
    expect(refused({ calls: announced("c1", "read_file", { file_path: relative(location, inside) }) })).toBeUndefined()
  })
})

describe("the assertion and the answer", () => {
  const seen: AssertRequest[] = []
  const allow = (input: AssertRequest) =>
    Effect.sync(() => {
      seen.push(input)
    })
  const deny = () => Effect.fail(new Error("blocked by a rule"))
  const reject = () => Effect.die(new Error("the user rejected the request"))

  test("an allow answers allow_once and passes the bound context", async () => {
    const requests: AssertRequest[] = [
      { sessionID: "s1", agent: "build", action: "read", resources: ["a.txt"] },
    ]
    const outcome = await decide(allow, requests, () => {})
    expect(outcome).toBe("allowed")
    expect(seen[0]).toEqual(requests[0]!)
  })

  test("a typed failure is a denial and answers reject_once", async () => {
    const requests: AssertRequest[] = [{ sessionID: "s1", action: "read", resources: ["a.txt"] }]
    expect(await decide(deny, requests, () => {})).toBe("denied")
    expect(answer(request("c1").options, "denied")).toEqual({ optionId: "reject_once" })
  })

  test("a defect is a plain rejection, which ends the step", async () => {
    const requests: AssertRequest[] = [{ sessionID: "s1", action: "read", resources: ["a.txt"] }]
    expect(await decide(reject, requests, () => {})).toBe("rejected")
    expect(answer(request("c1").options, "rejected")).toEqual({ optionId: "reject_once" })
  })

  test("an interrupted assertion is a cancel, not an answer", async () => {
    const fibers: Array<Fiber.Fiber<void, unknown>> = []
    const pending = decide(() => Effect.never, [{ sessionID: "s1", action: "read", resources: ["a"] }], (fiber) =>
      fibers.push(fiber),
    )
    while (fibers.length === 0) await new Promise((resolve) => setTimeout(resolve, 5))
    await Effect.runPromise(Fiber.interrupt(fibers[0]!))
    expect(await pending).toBe("interrupted")
    expect(answer(request("c1").options, "interrupted")).toBe("cancelled")
  })

  test("no permanent, session or path-scope option is ever selected", () => {
    const options = [
      { optionId: "allow_session_exact", kind: "allow_always" },
      { optionId: "allow_permanent_exact", kind: "allow_always" },
      { optionId: "allow_once", kind: "allow_once" },
      { optionId: "reject_once", kind: "reject_once" },
    ]
    expect(answer(options, "allowed")).toEqual({ optionId: "allow_once" })
    expect(answer(options, "denied")).toEqual({ optionId: "reject_once" })
    // A request that offers no once-option is cancelled rather than widened.
    expect(answer([{ optionId: "allow_always", kind: "allow_always" }], "allowed")).toBe("cancelled")
    expect(answer([{ optionId: "reject_permanent", kind: "reject_once" }], "denied")).toBe("cancelled")
  })
})

describe("the canonical target", () => {
  test("the workspace itself is not a file target", () => {
    const { location } = workspace()
    expect(canonicalTarget(location, ".")?.inside).toBe(false)
    expect(checks({ absolute: location, inside: false }, location, "read")[0]?.action).toBe("external_directory")
  })

  test("a location that does not exist yields no target", () => {
    const { location } = workspace()
    expect(canonicalTarget(join(location, "gone"), join(location, "gone", "a.txt"))).toBeUndefined()
  })

  test("a nested directory is still inside", () => {
    const { location } = workspace()
    const nested = join(location, "a", "b")
    mkdirSync(nested, { recursive: true })
    const target = canonicalTarget(location, join(nested, "c.txt"))
    expect(target?.inside).toBe(true)
    expect(dirname(target!.absolute)).toBe(nested)
  })
})
