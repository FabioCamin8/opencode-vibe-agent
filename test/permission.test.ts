// The permission mapping and answer choice (SPEC §4, §9.4, §9.5).
//
// Every case here is about what OpenCode is asked, not about what Vibe is told:
// the wire input each tool announces, the resource forms, the refusals, and the
// option that is selected.
//
// The fixtures are copied from a real Vibe 3.1.4 session (`poc/logs/n2-acp.log`):
// a `tool_call` announcement carrying the camelCase `rawInput`, its
// `tool_call_update`, and the id-only `session/request_permission` that follows.

import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, parse, relative } from "node:path"
import { Effect, Fiber } from "effect"
import {
  answer,
  canonicalTarget,
  checks,
  decide,
  map,
  type AnnouncedCall,
  type Assert,
  type AssertRequest,
} from "../src/acp/permission.ts"
import type { PermissionRequest } from "../src/acp/client.ts"

const slash = (value: string) => value.replaceAll("\\", "/")

/** The ACP session and call ids of the recorded session. */
const SESSION = "53f0610f-2184-9261-7448-3dbc0654931b"
const CALL = "effect-db32118a-caa7-5f3d-9144-28b9dfa47ffe"

/** The options Vibe offers for a file outside the workdir (`n2-acp.log:23`). */
const OUTSIDE_OPTIONS = [
  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
  { optionId: "allow_session_exact", name: "Allow this file only for this session", kind: "allow_always" },
  { optionId: "allow_permanent_exact", name: "Always allow this file", kind: "allow_always" },
  { optionId: "reject_once", name: "Deny", kind: "reject_once" },
]

/** The options Vibe offers for a file inside the workdir (`n2-acp.log:29`). */
const INSIDE_OPTIONS = [
  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
  { optionId: "allow_always", name: "Allow for remainder of this session", kind: "allow_always" },
  { optionId: "allow_always_permanent", name: "Always allow", kind: "allow_always" },
  { optionId: "reject_once", name: "Deny", kind: "reject_once" },
]

interface Wire {
  /** The `session/update` announcement, with the input OpenCode must judge. */
  readonly call: Record<string, unknown> & { rawInput?: unknown }
  /** Its terminal `tool_call_update`. */
  readonly update: Record<string, unknown>
  /** The id-only `session/request_permission`. */
  readonly request: PermissionRequest
}

/** A `read_file` on one path, as Vibe announced it (`n2-acp.log:22`, `:40`). */
function wireRead(file: string): Wire {
  return {
    call: {
      sessionUpdate: "tool_call",
      toolCallId: CALL,
      title: `Reading ${file}`,
      kind: "read",
      status: "in_progress",
      locations: [{ path: file, _meta: { type: "file" } }],
      rawInput: { filePath: slash(file), offset: null, limit: 2000 },
      _meta: { tool_name: "read_file", effect_kind: "file_read" },
    },
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: CALL,
      kind: "read",
      status: "completed",
      content: [{ content: { text: `Read 1 line from ${file}`, type: "text" }, type: "content" }],
      rawOutput: {
        filePath: file,
        content: "outside-content\n",
        numLines: 1,
        startLine: 1,
        requestedOffset: null,
        requestedLimit: 2000,
        totalLines: null,
        wasTruncated: false,
      },
      _meta: { tool_name: "read_file", effect_kind: "file_read" },
    },
    request: { sessionId: SESSION, toolCall: { toolCallId: CALL }, options: OUTSIDE_OPTIONS },
  }
}

/** A `write_file` (`n2-acp.log:28`). */
function wireWrite(file: string, content = "alpha\n"): Wire {
  return {
    call: {
      sessionUpdate: "tool_call",
      toolCallId: CALL,
      title: `Writing ${file}`,
      kind: "edit",
      status: "in_progress",
      content: [{ path: file, newText: content, type: "diff" }],
      locations: [{ path: file }],
      rawInput: { filePath: slash(file), content },
      _meta: { tool_name: "write_file", effect_kind: "file_write" },
    },
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: CALL,
      kind: "edit",
      status: "completed",
      content: [{ path: file, newText: content, type: "diff" }],
      rawOutput: { filePath: file, content, fileExisted: false, previousContent: null },
      _meta: { tool_name: "write_file", effect_kind: "file_write" },
    },
    request: { sessionId: SESSION, toolCall: { toolCallId: CALL }, options: INSIDE_OPTIONS },
  }
}

/** An `edit` (`n2-acp.log:34`). */
function wireEdit(file: string, before = "alpha\n", after = "beta\n"): Wire {
  return {
    call: {
      sessionUpdate: "tool_call",
      toolCallId: CALL,
      title: `Editing ${file}`,
      kind: "edit",
      status: "in_progress",
      content: [{ path: file, oldText: before, newText: after, type: "diff" }],
      locations: [{ path: file }],
      rawInput: { filePath: slash(file), oldString: before, newString: after, replaceAll: false },
      _meta: { tool_name: "edit", effect_kind: "file_edit" },
    },
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: CALL,
      kind: "edit",
      status: "completed",
      content: [{ path: file, oldText: before, newText: after, type: "diff" }],
      rawOutput: { filePath: file, oldString: before, newString: after, occurrences: 1 },
      _meta: { tool_name: "edit", effect_kind: "file_edit" },
    },
    request: { sessionId: SESSION, toolCall: { toolCallId: CALL }, options: INSIDE_OPTIONS },
  }
}

/**
 * The announcement map a turn builds from the stream: the call id, the tool name
 * from `_meta.tool_name`, and the announced `rawInput`.
 */
function announced(...wires: Wire[]): Map<string, AnnouncedCall> {
  const calls = new Map<string, AnnouncedCall>()
  for (const { call } of wires) {
    const id = String(call.toolCallId)
    const meta = call._meta as { tool_name?: string } | undefined
    const tool = typeof call.name === "string" ? call.name : meta?.tool_name
    if (calls.has(id) || tool === undefined || call.rawInput === undefined) continue
    calls.set(id, { id, tool, rawInput: call.rawInput })
  }
  return calls
}

/** Symlinks need a privilege on Windows; skip the case where it is refused. */
function canSymlink(): boolean {
  const root = mkdtempSync(join(tmpdir(), "vibe-symlink-"))
  writeFileSync(join(root, "target"), "x")
  try {
    symlinkSync(join(root, "target"), join(root, "link"))
    return true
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

describe("the wire input", () => {
  test("a read_file maps to a read of the canonical file", () => {
    const { location } = workspace()
    mkdirSync(join(location, "src"))
    writeFileSync(join(location, "src", "a.ts"), "x")
    const wire = wireRead(join(location, "src", "a.ts"))
    const mapping = map({
      request: wire.request,
      acpSessionId: SESSION,
      calls: announced(wire),
      location,
    })
    if (mapping.kind !== "assert") throw new Error(`expected assert, got ${mapping.kind}`)
    expect(mapping.tool).toBe("read_file")
    expect(mapping.checks).toEqual([{ action: "read", resources: ["src/a.ts"] }])
    // A relative deny such as `src/**` settles this resource; an absolute path
    // would not (Oracle B3).
    expect(mapping.checks[0]!.resources[0]!.startsWith(location)).toBe(false)
  })

  test("a write_file maps to an edit, canonicalised through its parent", () => {
    const { location } = workspace()
    mkdirSync(join(location, "docs"))
    const wire = wireWrite(join(location, "docs", "new.md"))
    const mapping = map({ request: wire.request, acpSessionId: SESSION, calls: announced(wire), location })
    if (mapping.kind !== "assert") throw new Error(`expected assert, got ${mapping.kind}`)
    expect(mapping.tool).toBe("write_file")
    expect(mapping.checks).toEqual([{ action: "edit", resources: ["docs/new.md"] }])
  })

  test("an edit outside the workspace needs its directory glob and its own action", () => {
    const { location, outside } = workspace()
    writeFileSync(join(outside, "b.txt"), "x")
    const wire = wireEdit(join(outside, "b.txt"))
    const mapping = map({ request: wire.request, acpSessionId: SESSION, calls: announced(wire), location })
    if (mapping.kind !== "assert") throw new Error(`expected assert, got ${mapping.kind}`)
    expect(mapping.tool).toBe("edit")
    expect(mapping.checks).toEqual([
      { action: "external_directory", resources: [slash(join(outside, "*"))] },
      { action: "edit", resources: [slash(join(outside, "b.txt"))] },
    ])
  })

  test("the announcement and its update carry the same input, and the update is not a second target", () => {
    const { location } = workspace()
    writeFileSync(join(location, "a.txt"), "x")
    const wire = wireRead(join(location, "a.txt"))
    // A turn announces the `tool_call` and then the `tool_call_update`; only the
    // first carries the input, and both name the same call.
    const calls = announced(wire, { ...wire, call: wire.update as Record<string, unknown> & { rawInput?: unknown } })
    expect(calls.size).toBe(1)
    const mapping = map({ request: wire.request, acpSessionId: SESSION, calls, location })
    if (mapping.kind !== "assert") throw new Error(`expected assert, got ${mapping.kind}`)
    expect(mapping.checks).toEqual([{ action: "read", resources: ["a.txt"] }])
  })

  test("the checks never carry a save or a second resource entry", () => {
    const { location } = workspace()
    writeFileSync(join(location, "a.txt"), "x")
    const wire = wireRead(join(location, "a.txt"))
    const mapping = map({ request: wire.request, acpSessionId: SESSION, calls: announced(wire), location })
    if (mapping.kind !== "assert") throw new Error("expected assert")
    for (const check of mapping.checks) {
      expect(Object.keys(check).sort()).toEqual(["action", "resources"])
      expect(check.resources.length).toBe(1)
    }
  })
})

describe("an unknown wire shape", () => {
  const { location } = workspace()
  writeFileSync(join(location, "a.txt"), "x")
  const file = join(location, "a.txt")

  /** Maps one announced `rawInput` for one tool, and returns the refusal. */
  const refused = (tool: string, rawInput: unknown) => {
    const call = { id: CALL, tool, rawInput }
    const mapping = map({
      request: { sessionId: SESSION, toolCall: { toolCallId: CALL }, options: INSIDE_OPTIONS },
      acpSessionId: SESSION,
      calls: new Map([[CALL, call]]),
      location,
    })
    return mapping.kind === "refuse" ? mapping.reason : undefined
  }

  test("the snake_case name Vibe never sends is refused", () => {
    expect(refused("read_file", { file_path: file })).toContain("unknown field file_path")
    expect(refused("write_file", { file_path: file, content: "x" })).toContain("unknown field file_path")
  })

  test("a batch edit is refused rather than guessed at", () => {
    expect(refused("edit", { filePath: file, changes: [{ oldString: "a", newString: "b" }] })).toContain(
      "unknown field changes",
    )
  })

  test("a field of the wrong type is refused", () => {
    expect(refused("read_file", { filePath: file, offset: "0", limit: 2000 })).toContain("not an integer")
    expect(refused("read_file", { filePath: file, limit: 1.5 })).toContain("not an integer")
    expect(refused("write_file", { filePath: file })).toContain("no text content")
    expect(refused("write_file", { filePath: file, content: 3 })).toContain("no text content")
    expect(refused("edit", { filePath: file, oldString: "a", newString: 2 })).toContain("no oldString/newString")
    expect(refused("edit", { filePath: file, oldString: "a", newString: "b", replaceAll: "yes" })).toContain(
      "no oldString/newString",
    )
  })

  test("an input without a target, or that is not an object at all, is refused", () => {
    expect(refused("read_file", { filePath: 42 })).toContain("no filePath")
    expect(refused("read_file", { filePath: "" })).toContain("no filePath")
    expect(refused("read_file", "a.txt")).toContain("no structured input")
    expect(refused("read_file", [])).toContain("no structured input")
    expect(refused("read_file", null)).toContain("no structured input")
  })

  test("the absent read options are accepted, and a present one must be integral", () => {
    expect(refused("read_file", { filePath: file, offset: null, limit: 2000 })).toBeUndefined()
    expect(refused("read_file", { filePath: file })).toBeUndefined()
    expect(refused("write_file", { filePath: file, content: "" })).toBeUndefined()
    expect(refused("edit", { filePath: file, oldString: "a", newString: "b" })).toBeUndefined()
  })
})

describe("refusals", () => {
  const { location } = workspace()
  writeFileSync(join(location, "a.txt"), "x")
  const inside = join(location, "a.txt")
  const wire = wireRead(inside)

  const refused = (input: { calls: Map<string, AnnouncedCall>; request?: PermissionRequest; location?: string }) => {
    const mapping = map({
      request: input.request ?? wire.request,
      acpSessionId: SESSION,
      calls: input.calls,
      location: input.location ?? location,
    })
    return mapping.kind === "refuse" ? mapping.reason : undefined
  }

  test("a request with nothing announced before it", () => {
    expect(refused({ calls: new Map() })).toContain("no announced tool call")
  })

  test("another ACP session", () => {
    expect(
      refused({
        calls: announced(wire),
        request: { ...wire.request, sessionId: "53f0610f-0000-0000-0000-000000000000" },
      }),
    ).toContain("another ACP session")
  })

  test("a tool outside the catalogue", () => {
    // Shell is pinned to `never`, so its announcement is not even decoded.
    const call = { id: CALL, tool: "bash", rawInput: { command: "echo hi" } }
    const mapping = map({
      request: wire.request,
      acpSessionId: SESSION,
      calls: new Map([[CALL, call]]),
      location,
    })
    expect(mapping).toEqual({ kind: "refuse", reason: expect.stringContaining("no OpenCode action") })
  })

  test("a request that names another tool than the announcement", () => {
    expect(
      refused({
        calls: announced(wire),
        request: { ...wire.request, toolCall: { toolCallId: CALL, _meta: { tool_name: "write_file" } } },
      }),
    ).toContain("names write_file")
  })

  test("a request whose input differs from the announcement", () => {
    expect(
      refused({
        calls: announced(wire),
        request: {
          ...wire.request,
          toolCall: { toolCallId: CALL, rawInput: { filePath: slash(join(location, "other.txt")) } },
        },
      }),
    ).toContain("differs from the announced input")
  })

  test("a relative filePath resolves against the location", () => {
    expect(refused({ calls: announced(wireRead("a.txt")) })).toBeUndefined()
    expect(refused({ calls: announced(wireRead(relative(location, inside))) })).toBeUndefined()
  })

  test("a target whose parent does not exist is refused", () => {
    expect(refused({ calls: announced(wireRead(join(location, "missing", "a.txt"))) })).toContain(
      "not a canonical file",
    )
  })
})

describe("links and reparse points", () => {
  test.skipIf(!canSymlink())("a symlink at the target is refused, not followed", () => {
    const { location, outside } = workspace()
    const secret = join(outside, "secret.txt")
    writeFileSync(secret, "x")
    const link = join(location, "innocent.txt")
    symlinkSync(secret, link)
    // The entry exists, but the file OpenCode would be asked about is the link's
    // target: the request is refused rather than matched against either name.
    expect(canonicalTarget(location, link)).toBeUndefined()
    const wire = wireRead(link)
    const mapping = map({ request: wire.request, acpSessionId: SESSION, calls: announced(wire), location })
    expect(mapping.kind).toBe("refuse")
    if (mapping.kind === "refuse") expect(mapping.reason).toContain("not a canonical file")
  })

  test.skipIf(!canSymlink())("a dangling symlink is refused instead of falling back to the parent", () => {
    const { location, outside } = workspace()
    const dangling = join(location, "new.txt")
    symlinkSync(join(outside, "does-not-exist.txt"), dangling)
    expect(canonicalTarget(location, dangling)).toBeUndefined()
    expect(canonicalTarget(location, join(outside, "does-not-exist.txt"))?.absolute).toBeDefined()
  })

  test.skipIf(process.platform !== "win32")("a junction is a reparse point and is refused", () => {
    const { location, outside } = workspace()
    const junction = join(location, "linked-dir")
    // Junctions need no privilege on Windows, unlike symbolic links.
    symlinkSync(outside, junction, "junction")
    expect(canonicalTarget(location, junction)).toBeUndefined()
    const wire = wireEdit(join(junction, "b.txt"))
    const mapping = map({ request: wire.request, acpSessionId: SESSION, calls: announced(wire), location })
    expect(mapping.kind).toBe("refuse")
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
    const outcome = await decide(allow, requests, new Set())
    expect(outcome).toBe("allowed")
    expect(seen[0]).toEqual(requests[0]!)
  })

  test("a typed failure is a denial and answers reject_once", async () => {
    const requests: AssertRequest[] = [{ sessionID: "s1", action: "read", resources: ["a.txt"] }]
    expect(await decide(deny, requests, new Set())).toBe("denied")
    expect(answer(INSIDE_OPTIONS, "denied")).toEqual({ optionId: "reject_once" })
  })

  test("a defect is a plain rejection, which ends the step", async () => {
    const requests: AssertRequest[] = [{ sessionID: "s1", action: "read", resources: ["a.txt"] }]
    expect(await decide(reject, requests, new Set())).toBe("rejected")
    expect(answer(INSIDE_OPTIONS, "rejected")).toEqual({ optionId: "reject_once" })
  })

  test("the whole chain is one fiber, and a fence interrupts it once", async () => {
    const fibers = new Set<Fiber.Fiber<void, unknown>>()
    let finalizers = 0
    const hanging: Assert = () =>
      Effect.never.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            finalizers += 1
          }),
        ),
      )
    const pending = decide(
      hanging,
      [
        { sessionID: "s1", action: "external_directory", resources: ["/elsewhere/*"] },
        { sessionID: "s1", action: "edit", resources: ["/elsewhere/a.txt"] },
      ],
      fibers,
    )
    while (fibers.size === 0) await new Promise((resolve) => setTimeout(resolve, 5))
    // One fiber for both checks: the external-directory assertion and the file
    // assertion are interrupted together, not one after the other.
    expect(fibers.size).toBe(1)
    await Effect.runPromise(Fiber.interrupt([...fibers][0]!))
    expect(await pending).toBe("interrupted")
    // Only the completing fiber deregisters itself, and it has.
    expect(fibers.size).toBe(0)
    expect(finalizers).toBe(1)
    expect(answer(OUTSIDE_OPTIONS, "interrupted")).toBe("cancelled")
  })

  test("no permanent, session or path-scope option is ever selected", () => {
    expect(answer(OUTSIDE_OPTIONS, "allowed")).toEqual({ optionId: "allow_once" })
    expect(answer(OUTSIDE_OPTIONS, "denied")).toEqual({ optionId: "reject_once" })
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

describe("the internal boundary", () => {
  /** A project with a nested cwd and a sibling directory under its root. */
  function project() {
    const root = mkdtempSync(join(tmpdir(), "vibe-boundary-"))
    const nested = join(root, "app")
    const sibling = join(root, "other")
    mkdirSync(nested, { recursive: true })
    mkdirSync(sibling, { recursive: true })
    writeFileSync(join(sibling, "b.txt"), "x")
    return { root, nested, sibling }
  }

  test("a sibling of a nested cwd under the project root is internal, relative to the cwd", () => {
    // Native OpenCode: a path inside the cwd *or* inside the project root is
    // internal (`packages/core/src/file-access.ts:218-225`); the resource stays
    // relative to the directory the path was written in.
    const { root, nested, sibling } = project()
    const wire = wireRead(join(sibling, "b.txt"))
    const mapping = map({ request: wire.request, acpSessionId: SESSION, calls: announced(wire), location: nested, root })
    if (mapping.kind !== "assert") throw new Error(`expected assert, got ${mapping.kind}`)
    expect(mapping.checks).toEqual([{ action: "read", resources: ["../other/b.txt"] }])
  })

  test("without the root the same sibling is external, never wider", () => {
    // The documented difference from native: no project root means the location is
    // the whole boundary, so the file asks for its directory.
    const { nested, sibling } = project()
    const wire = wireRead(join(sibling, "b.txt"))
    const mapping = map({ request: wire.request, acpSessionId: SESSION, calls: announced(wire), location: nested })
    if (mapping.kind !== "assert") throw new Error(`expected assert, got ${mapping.kind}`)
    expect(mapping.checks.map((check) => check.action)).toEqual(["external_directory", "read"])
  })

  test("a file outside both the cwd and the project root is still external", () => {
    const { root, nested } = project()
    const outside = mkdtempSync(join(tmpdir(), "vibe-outside-"))
    writeFileSync(join(outside, "c.txt"), "x")
    const wire = wireRead(join(outside, "c.txt"))
    const mapping = map({ request: wire.request, acpSessionId: SESSION, calls: announced(wire), location: nested, root })
    if (mapping.kind !== "assert") throw new Error(`expected assert, got ${mapping.kind}`)
    expect(mapping.checks).toEqual([
      { action: "external_directory", resources: [slash(join(outside, "*"))] },
      { action: "read", resources: [slash(join(outside, "c.txt"))] },
    ])
  })

  test("a volume root is never a boundary", () => {
    // Everything is inside a volume root, so native OpenCode skips it too. A root
    // that resolves to one falls back to the session directory.
    const { root, nested, sibling } = project()
    const volume = parse(root).root
    const wire = wireRead(join(sibling, "b.txt"))
    const mapping = map({
      request: wire.request,
      acpSessionId: SESSION,
      calls: announced(wire),
      location: nested,
      root: volume,
    })
    if (mapping.kind !== "assert") throw new Error(`expected assert, got ${mapping.kind}`)
    expect(mapping.checks[0]?.action).toBe("external_directory")
  })
})
