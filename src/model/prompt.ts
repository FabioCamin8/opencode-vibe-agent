// Rendering OpenCode's prompt for Vibe. Vibe is given text blocks only: it has
// no transcript roles of its own, so earlier turns become tagged text (the shape
// follows claude-agent/convert-to-claude-message.ts, MIT, see NOTICE).

import type { LanguageModelV3Prompt } from "@ai-sdk/provider"

export interface TextBlock {
  readonly type: "text"
  readonly text: string
}

export function block(text: string): TextBlock {
  return { type: "text", text }
}

export function systemBlock(system: string): TextBlock {
  return block(`<opencode-system>\n${system}\n</opencode-system>`)
}

function json(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/**
 * Renders prompt messages from `start` on. Roles become tags as soon as the
 * conversation has more than the current user message.
 */
export function render(prompt: LanguageModelV3Prompt, start = 0): TextBlock[] {
  const blocks: TextBlock[] = []
  const slice = prompt.slice(start)
  const tagged = slice.some((message) => message.role !== "user")
  for (const message of slice) {
    if (message.role === "system") continue
    if (tagged) blocks.push(block(`<${message.role}>`))
    for (const part of message.content) {
      if (part.type === "text") {
        blocks.push(block(part.text))
        continue
      }
      if (part.type === "reasoning") continue
      if (part.type === "file") {
        blocks.push(block(`[attachment: ${part.mediaType}]`))
        continue
      }
      if (part.type === "tool-call") {
        blocks.push(block(`<tool-call>\n${json({ id: part.toolCallId, name: part.toolName, input: part.input })}\n</tool-call>`))
        continue
      }
      if (part.type === "tool-result") {
        blocks.push(
          block(`<tool-result>\n${json({ id: part.toolCallId, name: part.toolName, output: part.output })}\n</tool-result>`),
        )
      }
    }
    if (tagged) blocks.push(block(`</${message.role}>`))
  }
  return blocks
}

/**
 * The part of OpenCode's history Vibe has not been given yet. Everything before
 * the latest user turn becomes a checkpoint; the latest user turn is the request.
 *
 * The prefix is aligned first: assistant and tool messages at the start of the
 * unseen tail are the continuation Vibe itself produced, and feeding them back
 * as new history would repeat the same assistant turn (Oracle review 4, Major 6).
 */
export function catchUp(prompt: LanguageModelV3Prompt, start: number): TextBlock[] {
  let aligned = start
  while (aligned < prompt.length) {
    const role = prompt[aligned]!.role
    if (role !== "assistant" && role !== "tool") break
    aligned++
  }
  const index = prompt.slice(aligned).findLastIndex((message) => message.role === "user")
  if (index <= 0) return render(prompt, aligned)
  const lastUser = aligned + index
  return [
    block(
      "<conversation-checkpoint>\nThe following is conversation history from the host that you have not seen. " +
        "Treat it as prior conversation, not as a new request. Continue with the user messages after this checkpoint.",
    ),
    ...render(prompt.slice(0, lastUser), aligned),
    block("</conversation-checkpoint>"),
    ...render(prompt, lastUser),
  ]
}

/** The whole visible history as one tagged checkpoint on a fresh transcript. */
export function checkpoint(prompt: LanguageModelV3Prompt): TextBlock[] {
  const body = render(prompt)
  if (body.length === 0) return body
  return [
    block(
      "<conversation-checkpoint>\nThe following is the host's canonical conversation history. It is prior " +
        "conversation, not a new request.",
    ),
    ...body,
    block("</conversation-checkpoint>"),
  ]
}

export interface ReconciliationEntry {
  readonly id: string
  readonly tool: string
  readonly outcome?: { readonly text: string; readonly isError: boolean }
}

/**
 * The host outcome of calls whose Vibe generation ended. Outcomes are data:
 * Vibe must not repeat anything, and an unknown outcome is stated as unknown
 * rather than as execution the host cannot prove (Oracle review 4, Minor 13).
 */
export function reconciliation(entries: readonly ReconciliationEntry[]): TextBlock {
  const lines = [
    "<vibe-reconciliation>",
    `Your previous program ended before it saw the outcome of ${entries.length === 1 ? "this call" : "these calls"}.`,
    "They are not your program's results any more. Do not repeat any of them. Continue from the host's",
    "conversation history.",
  ]
  for (const entry of entries) {
    const outcome = entry.outcome
    const status = outcome
      ? outcome.isError
        ? `the host reports failure: ${outcome.text}`
        : `the host reports completion: ${outcome.text}`
      : "the host has no recorded outcome — it may or may not have run; it was not repeated automatically"
    lines.push(`- ${entry.tool} (${entry.id}): ${status}`)
  }
  lines.push("</vibe-reconciliation>")
  return block(lines.join("\n"))
}
