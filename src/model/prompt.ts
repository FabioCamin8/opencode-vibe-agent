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
 */
export function catchUp(prompt: LanguageModelV3Prompt, start: number): TextBlock[] {
  const index = prompt.slice(start).findLastIndex((message) => message.role === "user")
  if (index <= 0) return render(prompt, start)
  const lastUser = start + index
  return [
    block(
      "<conversation-checkpoint>\nThe following is conversation history from the host that you have not seen. " +
        "Treat it as prior conversation, not as a new request. Continue with the user messages after this checkpoint.",
    ),
    ...render(prompt.slice(0, lastUser), start),
    block("</conversation-checkpoint>"),
    ...render(prompt, lastUser),
  ]
}

export interface ReconciliationEntry {
  readonly id: string
  readonly tool: string
  readonly outcome?: { readonly text: string; readonly isError: boolean }
}

/**
 * The host outcome of calls whose Vibe generation was quarantined. Outcomes are
 * data: Vibe must not repeat them (SPEC §7.6.4).
 */
export function reconciliation(entries: readonly ReconciliationEntry[]): TextBlock {
  const lines = [
    "<vibe-reconciliation>",
    "Your previous program ended before it saw these results. The host did run the calls below; they are not",
    "your program's results any more. Do not repeat them. Continue from the host's conversation history.",
  ]
  for (const entry of entries) {
    const outcome = entry.outcome
    const status = outcome ? (outcome.isError ? `failed: ${outcome.text}` : `completed: ${outcome.text}`) : "outcome unknown — not repeated automatically"
    lines.push(`- ${entry.tool} (${entry.id}): ${status}`)
  }
  lines.push("</vibe-reconciliation>")
  return block(lines.join("\n"))
}

/** The new user input of a prompt, used for throwaway `title`/`generate` calls. */
export function lastUserText(prompt: LanguageModelV3Prompt): string {
  for (let i = prompt.length - 1; i >= 0; i--) {
    const message = prompt[i]!
    if (message.role !== "user") continue
    const text: string[] = []
    for (const part of message.content) if (part.type === "text") text.push(part.text)
    if (text.length > 0) return text.join("\n")
  }
  return ""
}
