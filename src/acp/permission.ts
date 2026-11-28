// OpenCode owns every effect (SPEC §4, §9.4, §9.5).
//
// Vibe may act only through `read_file`, `write_file` and `edit`, and each of
// those asks. This module decides what an ask *means*:
//
//   1. the request is correlated to the tool call announced just before it (the
//      ACP session id plus the call id), and the announced input is the target;
//   2. the target is canonicalised against the bound session location;
//   3. the target becomes an OpenCode resource in the host's own form — a
//      workspace-relative, slash-normalised path inside the workspace, and an
//      absolute path plus an `external_directory` directory glob outside it;
//   4. anything unmapped, ambiguous or mismatched is refused.
//
// The assertion itself runs through the public Effect plugin entry as a
// turn-owned fiber, so a fence or an abort interrupts the pending approval and
// the host's finalizer removes it from the UI. Nothing here supplies `save`,
// selects a permanent or path-scope option, or answers `allow_always`.

import { existsSync, realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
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
  readonly location: string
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

export interface Target {
  readonly absolute: string
  readonly inside: boolean
}

/**
 * The real path of a file, or of its parent when the file does not exist yet (a
 * `write_file` target). A parent that is missing, a path that cannot be resolved,
 * or a location that is not canonical gives `undefined`, and the request is
 * refused. A symlinked file is its target: policy is decided for the file that
 * would be read or written, never for the name alone.
 */
export function canonicalTarget(location: string, file: string): Target | undefined {
  if (!isAbsolute(location)) return undefined
  const root = canonical(location)
  if (!root) return undefined
  const absolute = resolve(location, file)
  if (existsSync(absolute)) {
    const real = canonical(absolute)
    return real ? { absolute: real, inside: insideOf(root, real) } : undefined
  }
  const parent = canonical(dirname(absolute))
  if (!parent) return undefined
  const real = join(parent, basename(absolute))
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

/** The target a permitted tool announced; anything else is not a file target. */
function fileOf(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined
  const value = (input as Record<string, unknown>).file_path
  return typeof value === "string" && value.length > 0 ? value : undefined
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
  const file = fileOf(announced.rawInput)
  if (file === undefined) return refuse(`${tool} announced no file_path`)
  const target = canonicalTarget(input.location, file)
  if (!target) return refuse(`${file} is not a canonical file under the bound session location`)
  return {
    kind: "assert",
    tool,
    target: target.absolute,
    checks: checks(target, input.location, action),
  }
}

/** What one assertion, or a chain of them, decided. */
export type Outcome = "allowed" | "denied" | "rejected" | "interrupted"

/**
 * Runs the checks in order, as fibers registered with the turn. A typed failure
 * is a denied request (a rule, or a rejection with feedback); a defect is
 * OpenCode's plain rejection, which ends the step; an interrupt means the turn
 * was fenced while the approval was pending.
 */
export async function decide(
  assert: Assert,
  requests: ReadonlyArray<AssertRequest>,
  register: (fiber: Fiber.Fiber<void, unknown>) => void,
): Promise<Outcome> {
  for (const request of requests) {
    const fiber = Effect.runFork(assert(request))
    register(fiber)
    const exit = await Effect.runPromise(Fiber.await(fiber))
    if (Exit.isSuccess(exit)) continue
    if (Cause.hasInterrupts(exit.cause)) return "interrupted"
    if (Cause.hasDies(exit.cause)) return "rejected"
    return "denied"
  }
  return "allowed"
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
