// Sync decision, adapted from claude-agent/sync/decide.ts (MIT, see NOTICE).
//
// v0.3 has no Vibe transcripts to fork or resume mid-reply: `changed` and
// `fresh` both rebuild from OpenCode history, and `session/load` is only used at
// a proven clean boundary (SPEC §7.6, §8).

import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import type { Entry } from "./record.ts"
import { groups } from "./fingerprint.ts"

export type Decision =
  | { readonly kind: "fresh"; readonly start: 0 }
  | { readonly kind: "changed"; readonly start: 0 }
  | { readonly kind: "continue"; readonly start: number }
  | { readonly kind: "catch-up"; readonly start: number }

export function decide(prompt: LanguageModelV3Prompt, record?: Entry): Decision {
  const saved = record?.groups ?? []
  const current = groups(prompt)
  if (saved.length === 0) return { kind: "fresh", start: 0 }

  let matched = 0
  while (matched < saved.length && matched < current.length) {
    if (saved[matched] !== current[matched]!.hash) break
    matched++
  }
  if (matched === 0) return { kind: "fresh", start: 0 }
  // A diverged prefix cannot be continued: rebuild from OpenCode history.
  if (matched < saved.length) return { kind: "changed", start: 0 }

  const start = current[matched]?.start ?? prompt.length
  const missed = current.slice(matched)
  const kind = missed.some((group) => group.role !== "user") ? "catch-up" : "continue"
  return { kind, start }
}
