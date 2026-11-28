// OpenCode owns every effect (SPEC §4, §9.4, §9.5).
//
// Vibe may act only through `read_file`, `write_file` and `edit`, and each of
// those asks. This module decides what an ask *means*:
//
//   1. the request is correlated to the tool call announced just before it (the
//      ACP session id plus the call id), and the announced input is decoded from
//      the pinned Vibe wire shape and is the target;
//   2. the target is canonicalised against the bound session location, and a link
//      or reparse point at it is refused rather than followed;
//   3. the target becomes an OpenCode resource in the host's own form — a
//      session-relative, slash-normalised path when it is internal, and an absolute
//      path plus an `external_directory` directory glob when it is not. Internal is
//      native OpenCode's boundary: inside the session directory *or* inside the
//      project root the host reports for it, so a nested cwd does not make its
//      siblings external;
//   4. anything unmapped, ambiguous or mismatched is refused.
//
// The assertion itself runs through the public Effect plugin entry as a
// turn-owned fiber, so a fence or an abort interrupts the pending approval and
// the host's finalizer removes it from the UI. Nothing here supplies `save`,
// selects a permanent or path-scope option, or answers `allow_always`.

import { lstatSync, realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path"
import { Cause, Effect, Exit, Fiber } from "effect"
import type { PermissionRequest } from "./client.ts"

/**
 * The tool calls announced in the stream, by ACP call id. Only the announcement
 * carries an input; the permission request carries the id and, usually, nothing
 * else (Vibe sends `toolCallId` alone).
 */
export interface AnnouncedCall {
  readonly id: string
  readonly tool: string | undefined
  readonly rawInput: unknown
}

/** The requester fields of an OpenCode permission assertion. */
export interface AssertRequest {
  readonly sessionID: string
  readonly agent?: string
  readonly action: string
  readonly resources: ReadonlyArray<string>
  readonly metadata?: Record<string, unknown>
}

/** One permission check, before the requester is added. */
export interface Check {
  readonly action: string
  readonly resources: ReadonlyArray<string>
}

/** The public Effect assertion (`ctx.permission.assert`). */
export type Assert = (input: AssertRequest) => Effect.Effect<void, unknown>

export interface MapInput {
  readonly request: PermissionRequest
  readonly acpSessionId: string
  readonly calls: ReadonlyMap<string, AnnouncedCall>
  /** The bound session directory: the child's cwd and the resource base. */
  readonly location: string
  /**
   * The host's project root (worktree) for that location. Native OpenCode treats a
   * path inside the cwd *or* inside the project root as internal
   * (`packages/core/src/file-access.ts:218-225`), so a file that is a sibling of a
   * nested cwd is internal and needs no `external_directory` check. Absent, the
   * location is the whole boundary — the stricter direction, never the wider one.
   */
  readonly root?: string
}

export type Mapping =
  | { readonly kind: "assert"; readonly tool: string; readonly target: string; readonly checks: ReadonlyArray<Check> }
  | { readonly kind: "refuse"; readonly reason: string }

/** The action each permitted tool maps to; anything else is unmapped. */
const ACTIONS: Readonly<Record<string, string>> = {
  read_file: "read",
  write_file: "edit",
  edit: "edit",
}

/**
 * The fields of each tool's input, exactly as Vibe 3.1.4 serialises them
 * (`.upstream/mistral-vibe/vibe/app_server/_effect_models.py`: `FileReadEffectInput`,
 * `FileWriteEffectInput`, `FileEditEffectInput`, through `ProtocolModel`'s
 * `alias_generator=to_camel` and `serialize_by_alias=True`). The observed wire
 * payloads are in `poc/logs/n2-acp.log`: `{"filePath":…,"offset":null,"limit":2000}`,
 * `{"filePath":…,"content":…}` and
 * `{"filePath":…,"oldString":…,"newString":…,"replaceAll":false}`.
 */
const WIRE: Readonly<Record<string, readonly string[]>> = {
  read_file: ["filePath", "offset", "limit"],
  write_file: ["filePath", "content"],
  edit: ["filePath", "oldString", "newString", "replaceAll"],
}

type Decoded = { readonly file: string } | { readonly refused: string }

const absent = (value: unknown): boolean => value === undefined || value === null

/** `true` for an absent value or a boolean, which is the only shape Vibe sends. */
const boolOrAbsent = (value: unknown): boolean => absent(value) || typeof value === "boolean"

/** `true` for an absent, null or integer value (`offset` and `limit`). */
const integerOrNull = (value: unknown): boolean => absent(value) || (typeof value === "number" && Number.isInteger(value))

/**
 * The file target of one announced call, decoded from the pinned wire shape. A
 * tool outside the catalogue, a key the pinned models do not have (including the
 * batch `changes` form, which the `edit` builtin never sends), or a field of the
 * wrong type is refused rather than guessed at: an input this plugin cannot read
 * exactly is an input whose target it cannot judge.
 */
function decode(tool: string, input: unknown): Decoded {
  const fields = WIRE[tool]
  if (fields === undefined) return { refused: `${tool} is not a file tool` }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { refused: `${tool} announced no structured input` }
  }
  const record = input as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!fields.includes(key)) return { refused: `${tool} announced an unknown field ${key}` }
  }
  const value = record.filePath
  if (typeof value !== "string" || value.length === 0) return { refused: `${tool} announced no filePath` }
  if (tool === "read_file" && !(integerOrNull(record.offset) && integerOrNull(record.limit))) {
    return { refused: `${tool} announced an offset or limit that is not an integer` }
  }
  if (tool === "write_file" && typeof record.content !== "string") {
    return { refused: `${tool} announced no text content` }
  }
  if (
    tool === "edit" &&
    !(typeof record.oldString === "string" && typeof record.newString === "string" && boolOrAbsent(record.replaceAll))
  ) {
    return { refused: `${tool} announced no oldString/newString pair` }
  }
  return { file: value }
}

const slash = (value: string) => value.replaceAll("\\", "/")

function refuse(reason: string): Mapping {
  return { kind: "refuse", reason }
}

function samePath(left: string, right: string): boolean {
  const a = resolve(left)
  const b = resolve(right)
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b
}

function canonical(path: string): string | undefined {
  try {
    return realpathSync.native(path)
  } catch {
    try {
      return realpathSync(path)
    } catch {
      return undefined
    }
  }
}

function insideOf(root: string, path: string): boolean {
  if (samePath(root, path)) return false
  const prefix = process.platform === "win32" ? `${root.toLowerCase()}${sep}` : `${root}${sep}`
  return (process.platform === "win32" ? path.toLowerCase() : path).startsWith(prefix)
}

/**
 * The project boundary a path is judged against, or the location when the host
 * reports no usable root. A volume root is never a boundary: native OpenCode skips
 * it too (`worktree !== path.parse(worktree).root`), because everything is inside it.
 */
function boundary(location: string, root: string | undefined): string {
  if (root !== undefined && isAbsolute(root)) {
    const project = canonical(root) ?? resolve(root)
    if (project !== parse(project).root) return project
  }
  return canonical(location) ?? resolve(location)
}

export interface Target {
  readonly absolute: string
  readonly inside: boolean
}

/** What `lstat` says about one path component, without following it. */
type Leaf = "absent" | "link" | "present" | "unreadable"

/**
 * `lstat`, not `exists`: a dangling link, a Windows junction or a reparse point
 * exists as a directory entry while its target does not. Treating that as "the
 * file does not exist yet" would decide policy for the name and not for where a
 * write would land, so the entry is classified first.
 */
function leaf(path: string): Leaf {
  let stats
  try {
    stats = lstatSync(path)
  } catch (error) {
    return (error as { code?: string }).code === "ENOENT" ? "absent" : "unreadable"
  }
  if (stats.isSymbolicLink()) return "link"
  // Windows junctions are reparse points; current Node reports them as symbolic
  // links, older ones expose only `isJunction`.
  const junction = (stats as { isJunction?: () => boolean }).isJunction
  return typeof junction === "function" && junction.call(stats) ? "link" : "present"
}

/**
 * The real path of a file, or of its parent when the file does not exist yet (a
 * `write_file` target). A link or reparse point at the target, a target that
 * cannot be read, a parent that is missing or unresolvable, or a location that is
 * not canonical gives `undefined`, and the request is refused: policy is decided
 * for the file that would be read or written, and an unresolved link is not that
 * file. A real directory component above the target is still resolved to its real
 * path, so a redirected parent is judged where it points.
 */
export function canonicalTarget(location: string, file: string): Target | undefined {
  if (!isAbsolute(location)) return undefined
  const root = canonical(location)
  if (!root) return undefined
  const absolute = resolve(location, file)
  const kind = leaf(absolute)
  if (kind === "link" || kind === "unreadable") return undefined
  if (kind === "present") {
    const real = canonical(absolute)
    return real ? { absolute: real, inside: insideOf(root, real) } : undefined
  }
  const parent = dirname(absolute)
  const parentKind = leaf(parent)
  if (parentKind === "link" || parentKind === "unreadable") return undefined
  const resolved = canonical(parent)
  if (!resolved) return undefined
  const real = join(resolved, basename(absolute))
  return { absolute: real, inside: insideOf(root, real) }
}

/**
 * The OpenCode checks for one canonical target: workspace-relative and
 * slash-normalised inside the workspace; absolute plus an `external_directory`
 * glob on the containing directory outside it (mirroring
 * `packages/core/src/file-access.ts`, which also checks the external directory
 * first).
 */
export function checks(target: Target, location: string, action: string): Check[] {
  if (target.inside) {
    const root = canonical(location) ?? resolve(location)
    return [{ action, resources: [slash(relative(root, target.absolute))] }]
  }
  const directory = slash(dirname(target.absolute))
  return [
    { action: "external_directory", resources: [slash(join(directory, "*"))] },
    { action, resources: [slash(target.absolute)] },
  ]
}

function json(value: unknown): string {
  try {
    return JSON.stringify(value ?? null) ?? "null"
  } catch {
    return "unprintable"
  }
}

/**
 * Maps one ACP permission request to OpenCode checks, or refuses it. The refusal
 * list is the fail-closed boundary: another session, an unknown or already used
 * call, no announced tool, a tool outside the catalogue, a request whose recorded
 * input disagrees with the announcement, or a target that is not canonical.
 */
export function map(input: MapInput): Mapping {
  if (input.request.sessionId !== input.acpSessionId) return refuse("the request names another ACP session")
  const id = input.request.toolCall.toolCallId
  if (typeof id !== "string" || id.length === 0) return refuse("the request has no tool call id")
  const announced = input.calls.get(id)
  if (!announced) return refuse(`no announced tool call ${id} precedes this request`)
  const tool = announced.tool
  if (tool === undefined || tool.length === 0) return refuse(`the announced call ${id} names no tool`)
  const recorded = input.request.toolCall._meta?.tool_name
  if (typeof recorded === "string" && recorded.length > 0 && recorded !== tool) {
    return refuse(`the request names ${recorded} but the announced call ${id} names ${tool}`)
  }
  if (input.request.toolCall.rawInput !== undefined && json(input.request.toolCall.rawInput) !== json(announced.rawInput)) {
    return refuse(`the request's input for ${id} differs from the announced input`)
  }
  const action = ACTIONS[tool]
  if (action === undefined) return refuse(`${tool} has no OpenCode action`)
  const decoded = decode(tool, announced.rawInput)
  if ("refused" in decoded) return refuse(decoded.refused)
  const target = canonicalTarget(input.location, decoded.file)
  if (!target) {
    return refuse(
      `${decoded.file} is not a canonical file under the bound session location ` +
        "(a link, a missing parent or a non-canonical location is refused)",
    )
  }
  // Internal means inside the session directory *or* inside the host's project root,
  // as native OpenCode classifies it; the resource stays relative to the session
  // directory, which is the base the host wrote the path in.
  const project = boundary(input.location, input.root)
  const inside = target.inside || insideOf(project, target.absolute)
  return {
    kind: "assert",
    tool,
    target: target.absolute,
    checks: checks({ absolute: target.absolute, inside }, input.location, action),
  }
}

/** What one assertion, or a chain of them, decided. */
export type Outcome = "allowed" | "denied" | "rejected" | "interrupted"

/**
 * Runs the checks in order as *one* turn-owned fiber, so the whole chain — the
 * `external_directory` assertion and the file assertion — is interrupted together
 * by the fence and its finalizers run exactly once, whichever way the fiber ends.
 * A typed failure is a denied request (a rule, or a rejection with feedback); a
 * defect is OpenCode's plain rejection, which ends the step; an interrupt means
 * the turn was fenced while the assertion was pending.
 *
 * The fiber is registered in the turn's own set before it is awaited and removed
 * from it when this call returns — only the completing fiber leaves the set, so an
 * overlapping assertion stays reachable by the fence.
 */
export async function decide(
  assert: Assert,
  requests: ReadonlyArray<AssertRequest>,
  fibers: Set<Fiber.Fiber<void, unknown>>,
): Promise<Outcome> {
  const chain = Effect.gen(function* () {
    for (const request of requests) yield* assert(request)
  })
  const fiber = Effect.runFork(chain)
  fibers.add(fiber)
  try {
    const exit = await Effect.runPromise(Fiber.await(fiber))
    if (Exit.isSuccess(exit)) return "allowed"
    if (Cause.hasInterrupts(exit.cause)) return "interrupted"
    if (Cause.hasDies(exit.cause)) return "rejected"
    return "denied"
  } finally {
    fibers.delete(fiber)
  }
}

/**
 * The ACP answer for one outcome: the unique `allow_once` option, the unique
 * `reject_once` option, or a cancel when neither exists. No other option is ever
 * selected, so a permanent, session-scoped or path-scoped grant cannot be issued.
 */
export function answer(
  options: PermissionRequest["options"],
  outcome: Outcome,
): { readonly optionId: string } | "cancelled" {
  const wanted = outcome === "allowed" ? "allow_once" : outcome === "interrupted" ? undefined : "reject_once"
  if (wanted === undefined) return "cancelled"
  const matching = options.filter((option) => option.optionId === wanted)
  const only = matching.length === 1 ? matching[0] : undefined
  return only?.optionId ? { optionId: only.optionId } : "cancelled"
}
