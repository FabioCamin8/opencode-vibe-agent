<!-- Published 2026-11-29 as https://github.com/mistralai/mistral-vibe/issues/1703
(owner-authorized). Reviewed against mistral-vibe 3.1.5 and ACP schema v1.35.0 before filing.
Original draft retained below. -->

# ACP: advertise and honour `session.systemPrompt`, so client instructions are not scanned as user slash commands

### Component

ACP (`vibe-acp`), session lifecycle

### Summary

ACP v2 gives clients a standard channel for system instructions: `NewSessionRequest.systemPrompt`, gated by a
`session.systemPrompt` capability in `InitializeResponse` ("Clients MUST only send this when the Agent advertises
`session.systemPrompt`", `@agentclientprotocol/sdk` `schema/v2/schema.json`, `SessionCapabilities.systemPrompt`).

Vibe 3.1.4 does not advertise or implement it. `InitializeResponse` offers `close`, `list` and `fork` only
(`vibe/acp/agent.py:521-532`), and no `system_prompt` key is read anywhere under `vibe/acp`.

A client that needs the agent to follow host instructions therefore has to put them in the prompt text. Vibe then
treats that text as the user's own words, including its slash-command preprocessing: every whitespace-preceded
`/name` in it is resolved as an explicit skill invocation
(`vibe/app_server/_skill_invocation.py:28-70`, `_SKILL_MENTION = re.compile(r"(?<!\S)/(\S+)")`, resolved and appended
at `vibe/app_server/_unified_harness_backend_adapter.py:15952-15981`). Instructions a client never meant as commands
run skills, and the skill bodies are appended to the message.

### Reproduction steps

Deterministic, no model calls needed to see the invocation:

1. Create two skills whose descriptions mention their own command, e.g.
   `description: "Rust guidelines. Invoke with /rust-skills."` and
   `description: "Review a change. Use for \"review this\", /ponytail-review."`.
2. `session/new`, then one `session/prompt` whose text contains those descriptions, as any host forwarding its skill
   catalogue would.
3. The journal's `turn/start` params show `userDisplayContent.content` with two
   `{"type":"vibe.skill_invocation"}` blocks — `ponytail-review` and `rust-skills` — and the session's rendered
   `skill_content` bodies are appended to the message, unrequested and unrelated to the task.

Nothing in the host's text addressed a skill; the tokens sit inside descriptions the host was merely listing. The same
happens for every skill whose description mentions its own command, so which skills fire depends on the host's catalogue
rather than on the user's request.

### Expected behavior

1. `InitializeResponse` advertises `session.systemPrompt` (`append` at minimum).
2. `session/new` and `session/load` accept `systemPrompt` and deliver it as system instructions.
3. Slash-command preprocessing runs over the user's own prompt only — never over client-supplied instructions, and
   never over text a client marks as instructions.

### Notes

A first step that does not need the capability: mark the region a client forwarded as instructions (for example the
`_meta` a client may attach to a content block) and skip mention resolution inside it. Clients cannot sanitise their
way around this without rewriting the host's instructions, which changes their meaning.
