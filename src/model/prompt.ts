// What Vibe receives: role instructions and the inputs not yet delivered
// (ARCHITECTURE §3.2, §3.4).
//
// Vibe keeps its own history, so a turn normally sends only the user inputs
// admitted since the last delivered one. The first prompt of a Vibe session
// carries the OpenCode system/role instructions as well, and the one fallback —
// a request that no longer extends the delivered messages — renders the whole
// visible conversation as plain text instead (the seed below).
//
// Nothing is ever sent as a tool RPC; an earlier tool result is text like any
// other. The render is deterministic per message, which is what the lineage
// check hashes.

import type { LanguageModelV3Prompt } from "@ai-sdk/provider"

const SYSTEM_OPEN = "<opencode-system>"
const SYSTEM_CLOSE = "</opencode-system>"
const TRANSCRIPT_OPEN = "<opencode-transcript>"
const TRANSCRIPT_CLOSE = "</opencode-transcript>"

interface Rendered {
  /** The whole visible prompt as one text block: the seed of a new session. */
  readonly seed: string
  /** Every user message, rendered in order; a later turn sends the tail. */
  readonly users: ReadonlyArray<string>
}

function json(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null"
  } catch {
    return "unprintable"
  }
}

function textOf(content: unknown): string[] {
  const lines: string[] = []
  if (typeof content === "string") return content.length === 0 ? [] : [content]
  if (!Array.isArray(content)) return []
  for (const part of content as ReadonlyArray<{ readonly type?: string } & Record<string, unknown>>) {
    if (part.type === "text" && typeof part.text === "string") {
      lines.push(part.text)
      continue
    }
    if (part.type === "reasoning") continue
    if (part.type === "file") {
      // Attachments are not forwarded: Vibe receives text only (ARCHITECTURE §1).
      lines.push(`[attachment: ${String(part.mediaType ?? "unknown")}]`)
      continue
    }
    if (part.type === "tool-call") {
      const id = String(part.toolCallId ?? "")
      lines.push(`<tool-call id="${id}" name="${String(part.toolName ?? "")}">`, json(part.input), "</tool-call>")
      continue
    }
    if (part.type === "tool-result") {
      const id = String(part.toolCallId ?? "")
      lines.push(`<tool-result id="${id}" name="${String(part.toolName ?? "")}">`, json(part.output), "</tool-result>")
      continue
    }
    if (part.type === "tool-approval-response") {
      lines.push(`<tool-approval id="${String(part.approvalId ?? "")}" approved="${part.approved === true}">`, "</tool-approval>")
    }
  }
  return lines
}

function block(role: string, lines: ReadonlyArray<string>): string {
  return [`<${role}>`, ...lines, `</${role}>`].join("\n")
}

/**
 * Renders the whole visible prompt. Roles become tags even for a single message,
 * so the shape of a one-message request is the shape of every later turn.
 */
export function transcript(prompt: LanguageModelV3Prompt): Rendered {
  const blocks: string[] = []
  const users: string[] = []
  for (const message of prompt) {
    if (message.role === "system") {
      const text = typeof message.content === "string" ? message.content : textOf(message.content).join("\n")
      blocks.push([SYSTEM_OPEN, text, SYSTEM_CLOSE].join("\n"))
      continue
    }
    const lines = textOf(message.content)
    if (lines.length === 0) continue
    blocks.push(block(message.role, lines))
    if (message.role === "user") users.push(block("user", lines))
  }
  return { seed: [TRANSCRIPT_OPEN, ...blocks, TRANSCRIPT_CLOSE].join("\n"), users }
}

/** A later turn: every newly admitted user input, in order, as one text block. */
export function followUp(users: ReadonlyArray<string>): string {
  return users.join("\n")
}

/**
 * Whether a replayed message is the tail of a seed that carries `lastUser` (§3.1).
 * The seed closes with its last block and the transcript tag, so a replay that ends
 * with both is that seed's own final message.
 */
export function seedEndsWith(replay: string, lastUser: string): boolean {
  return replay.endsWith(`${lastUser}\n${TRANSCRIPT_CLOSE}`)
}

/**
 * The visible notice a restarted session begins with (ARCHITECTURE §3.4). It is a real
 * text part, so the user sees why the next request is not cache-warm.
 */
export const NOTICE =
  "<opencode-notice>\n" +
  "The Vibe session was restarted because the conversation no longer extends the messages already " +
  "delivered to it, so the visible history was re-sent as plain text. The next request is not cached.\n" +
  "</opencode-notice>"

/** The ACP `session/prompt` content for one text. */
export function content(text: string): Array<{ readonly type: "text"; readonly text: string }> {
  return [{ type: "text", text }]
}
