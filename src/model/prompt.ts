// The prompt Vibe receives: a delimited transcript of OpenCode's visible history
// (SPEC §3.1, §9.7).
//
// There is no warm Vibe session, no `session/load` and no fork, so every turn is
// given the whole visible conversation as text: the system content first, then
// the user, assistant and tool messages as tagged blocks. Nothing is ever sent
// as a tool RPC; an earlier tool result is text like any other.
//
// The rendering is deterministic, which is what the crash-safe admission marker
// compares: the marked text must be a prefix of the next transcript, and the next
// request's last user message must be a different one.

import type { LanguageModelV3Prompt } from "@ai-sdk/provider"

const SYSTEM_OPEN = "<opencode-system>"
const SYSTEM_CLOSE = "</opencode-system>"
const TRANSCRIPT_OPEN = "<opencode-transcript>"
const TRANSCRIPT_CLOSE = "</opencode-transcript>"

export interface Rendered {
  /** The whole prompt, as the deterministic transcript Vibe is given. */
  readonly text: string
  /** The last user message's text, for admission identity. */
  readonly request: string
  /**
   * The transcript up to its closing tag. A later turn of the same conversation
   * starts with exactly this, which is what the admission marker compares: the
   * closing tag never appears in the middle of a longer transcript.
   */
  readonly base: string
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
      // Attachments are not forwarded: Vibe receives text only (SPEC §6).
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

/**
 * Renders the whole visible prompt. Roles become tags even for a single message,
 * so the shape of a one-message request is the shape of every later turn.
 */
export function transcript(prompt: LanguageModelV3Prompt): Rendered {
  const system: string[] = []
  const body: string[] = []
  let request = ""
  for (const message of prompt) {
    if (message.role === "system") {
      system.push(SYSTEM_OPEN, message.content, SYSTEM_CLOSE, "")
      continue
    }
    const lines = textOf(message.content)
    if (lines.length === 0) continue
    body.push(`<${message.role}>`, ...lines, `</${message.role}>`)
    if (message.role === "user") request = lines.join("\n")
  }
  const base = [...system, TRANSCRIPT_OPEN, ...body].join("\n")
  return { text: `${base}\n${TRANSCRIPT_CLOSE}`, request, base }
}

/** The ACP `session/prompt` content for one rendered transcript. */
export function content(rendered: Rendered): Array<{ readonly type: "text"; readonly text: string }> {
  return [{ type: "text", text: rendered.text }]
}

/** The request Vibe receives for a utility turn: short, and never a transcript. */
export function utility(rendered: Rendered): Array<{ readonly type: "text"; readonly text: string }> {
  return [{ type: "text", text: rendered.request }]
}
