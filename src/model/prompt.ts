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
  /** The images each user message carries, parallel to `users` (empty when none). */
  readonly userImages: ReadonlyArray<ReadonlyArray<ImageBlock>>
}

/**
 * One image Vibe can take, in ACP's own block shape: base64 payload plus the
 * media type. Only built for media Vibe advertised it accepts (ARCHITECTURE §3.2).
 */
export type ImageBlock = {
  readonly type: "image"
  readonly data: string
  readonly mimeType: string
} & Record<string, unknown>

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
      // A label for the attachment. When the runtime accepts the media type, the
      // payload travels beside this text as its own block (ARCHITECTURE §3.2); the
      // label stays either way, so the render — and the lineage hash over it — do
      // not depend on what the installed runtime happens to support.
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
 * The image blocks one message's file parts carry, in order.
 *
 * The text render keeps a placeholder for every attachment (§3.2), so a message
 * whose only part is an image still counts as a delivered user message. This is
 * the payload that travels beside that text when the runtime accepts images. A
 * URL is not fetched here: it stays a placeholder rather than a silent download.
 */
function imagesOf(content: unknown): ImageBlock[] {
  if (!Array.isArray(content)) return []
  const images: ImageBlock[] = []
  for (const part of content as ReadonlyArray<Record<string, unknown>>) {
    if (part.type !== "file") continue
    const mediaType = typeof part.mediaType === "string" ? part.mediaType : undefined
    if (mediaType === undefined || !mediaType.startsWith("image/")) continue
    const data = part.data
    if (typeof data === "string") {
      images.push({ type: "image", data, mimeType: mediaType })
      continue
    }
    if (data instanceof Uint8Array) {
      images.push({ type: "image", data: Buffer.from(data).toString("base64"), mimeType: mediaType })
    }
  }
  return images
}

/**
 * Renders the whole visible prompt. Roles become tags even for a single message,
 * so the shape of a one-message request is the shape of every later turn.
 */
export function transcript(prompt: LanguageModelV3Prompt): Rendered {
  const blocks: string[] = []
  const users: string[] = []
  const userImages: Array<ReadonlyArray<ImageBlock>> = []
  for (const message of prompt) {
    if (message.role === "system") {
      const text = typeof message.content === "string" ? message.content : textOf(message.content).join("\n")
      blocks.push([SYSTEM_OPEN, text, SYSTEM_CLOSE].join("\n"))
      continue
    }
    const lines = textOf(message.content)
    if (lines.length === 0) continue
    blocks.push(block(message.role, lines))
    if (message.role === "user") {
      users.push(block("user", lines))
      userImages.push(imagesOf(message.content))
    }
  }
  return { seed: [TRANSCRIPT_OPEN, ...blocks, TRANSCRIPT_CLOSE].join("\n"), users, userImages }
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

/**
 * The ACP `session/prompt` content for one turn: the rendered text, then the
 * images the runtime accepts, in one user message. ACP carries a prompt as an
 * array of blocks, so an image needs no marker, no path and no round trip.
 */
export function content(
  text: string,
  images: ReadonlyArray<ImageBlock> = [],
): Array<{ readonly type: "text"; readonly text: string } | ImageBlock> {
  return [{ type: "text", text }, ...images]
}
