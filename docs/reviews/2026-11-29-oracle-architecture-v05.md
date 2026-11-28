# Oracle architecture review: SPEC v0.5 (90617b1)

Reviewer: GPT-6.2 Sol, reasoning effort medium. Read-only source review. **Verdict: go with changes.**
Folded into SPEC v0.5 revision 1.

## Findings
1. **Blocker.** §4.5 promised read-only roles the relay cannot enforce: in `ask` mode in-workdir reads/search,
   skills, todo, allowlisted shell, process output/list/stop and scratchpad reads are silent; user config widens it;
   `accept-edits` edits silently; `smart-approve` settles asks with a utility model; `auto-approve` bypasses approval.
   → Removed the read-only claim; D4.
2. **Major.** Relay is implementable narrowly: correlate `request_permission` (toolCallId only) with the `tool_call`
   (`rawInput`, `_meta.tool_name`); `_meta.required_permissions` is on grant options; use invocation values, never
   session patterns; `process.start` is a shell entry point; refuse a known action with a missing resource.
3. **Major.** OpenCode enforces the action and resources it receives, not its native tool checks (shell parsing,
   webfetch redirects); empty resources evaluate to allow; carry the effective agent.
4. **Major.** A secondary Vibe session is still an agent session; `small_model` maps only to the title agent;
   compaction can fall back to the primary model; `doGenerate` throws. → No utility session; documented non-Vibe
   title/compaction; clear error for non-primary requests.
5. **Major.** Forwarding only the last user message drops OMO role instructions and later inputs. → Role instructions
   at session start; all newly admitted inputs in order; test the parent receives the child result.
6. **Major.** `session/load` works; leases are storage ownership only; suppress replay; serialise prompts; report busy
   leases; terminate the job only on unsettled cancel or remaining members; never resubmit unknown outcomes.
7. **Major.** Billing: require `paygEnabled === false` exactly; Vibe may load its own `.env`, so stripping
   `MISTRAL_API_KEY` does not guarantee keyring selection; recheck after a route change; disclose `smart-approve`.

Minor: model/thinking writes are user defaults (apply idle, skip unchanged, confirm effective values); usage baseline
across load and cancel; abort does not emit the UI reply event (verify live); name both persistence stores.

## Delete or simplify
Reviewer recommended deleting the transcript reseed; the orchestrator kept the existing render as the single
documented lineage fallback (owner-approved divergence fallback, ~100 LOC already present) with a visible notice.
Deleted: secondary utility session, one-shot request map, generated homes, tool filtering, trust handling, admission
machinery. Kept: Windows Job Object with conditional retirement.

## D1–D3
D1 `ask`; D2 ordinary Vibe home; D3 document plus optional user-owned Vibe settings.
