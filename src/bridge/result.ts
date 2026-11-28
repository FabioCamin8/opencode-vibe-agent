// Conversion between OpenCode tool output and the two shapes the bridge needs:
// an MCP response and a durable outcome. Conversion rules adapted from
// claude-agent/tools/result.ts (MIT, see NOTICE).

import type { LanguageModelV3ToolResultOutput } from "@ai-sdk/provider"
import type { Outcome } from "./invocations.ts"

/** One tool-result part of OpenCode's next prompt, reduced to durable data. */
export function outcome(
  output: LanguageModelV3ToolResultOutput,
  failed = false,
): Outcome {
  switch (output.type) {
    case "text":
    case "error-text":
      return { text: output.value, isError: failed || output.type === "error-text" }
    case "json":
    case "error-json":
      return { text: JSON.stringify(output.value), isError: failed || output.type === "error-json" }
    case "execution-denied":
      return {
        text: output.reason ?? "Tool execution was denied by the user.",
        isError: true,
      }
    case "content": {
      const text: string[] = []
      for (const part of output.value) {
        if (part.type === "text") text.push(part.text)
        else if (part.type === "image-data" || part.type === "file-data") text.push(`[${part.mediaType}]`)
        else if (part.type === "image-url") text.push(`[image ${part.url}]`)
        else if (part.type === "file-url") text.push(`[file ${part.url}]`)
      }
      return { text: text.join("\n"), isError: failed }
    }
  }
}

/** Rendered into a rebuilt history: outcomes are data, never instructions. */
export function render(result: Outcome | undefined): string {
  if (!result) return "outcome unknown — not repeated automatically"
  return result.isError ? `failed: ${result.text}` : `completed: ${result.text}`
}
