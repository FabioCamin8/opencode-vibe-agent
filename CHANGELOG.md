# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] — 2026-11-29

First public release.

### Added

- The `vibe-agent` OpenCode V2 provider, serving Mistral Vibe through the official `vibe-acp` runtime over the Agent
  Client Protocol on stdio. Vibe keeps its own agent loop, tools, skills, MCP servers, sessions, compaction and caching;
  the plugin supplies the process lifecycle, the persistent ACP session and the protocol translation.
- Attached images: an image in the composer is forwarded to Vibe as an ACP image block, and the model advertises image
  input only when the installed runtime advertises it. A runtime without that capability keeps the text placeholder, so
  behaviour is unchanged where it cannot work.
- Model and reasoning-effort discovery from the installed runtime, published as OpenCode models and variants. Nothing is
  hardcoded; context windows are read from Vibe's own model catalogue.
- Approval relay: every `session/request_permission` is correlated with its tool call and asserted against OpenCode's
  own permission policy, mapped to OpenCode's native actions (`edit`, `shell`, `read`, `grep`, `webfetch`, `websearch`,
  `external_directory`), with four per-model modes (`ask`, `accept-edits`, `smart-approve`, `auto-approve`).
- Credential gate: Vibe's `identity/read` and `account/read` extensions are checked before the first prompt and after any
  effective model change — local non-managed deployment, `ready` status, `chat` plan, Vibe's own credential, and
  pay-as-you-go literally disabled. Anything missing or malformed fails closed.
- Persistent sessions with `session/load` across host reloads, cancellations and child crashes, and one isolated
  `vibe-acp` child per OpenCode session so parallel agents run concurrently.
- Delivery accounting: a request is recorded before the prompt leaves and replaced by Vibe's own delivered counts on its
  first notification. Only acceptance is recorded, and an ambiguous recovery is refused rather than replayed.
- Generation routing: a language model cached by the host across a plugin reload resolves the live runtime through a
  per-request header instead of failing with "the plugin is shutting down".
- Usage accounting for OpenCode's context meter and automatic compaction, with the final call's prompt derived from
  Vibe's own `usage_update.used` measurement.
- Windows process containment through a Job Object with kill-on-close; on POSIX the process group is the owner. There is
  no second containment path: a child that cannot be contained is never started.
- `VIBE_AGENT_DEBUG=1` lifecycle logging to stderr.

### Known limitations

- Interrupted turns are not resumed automatically; a later message continues the same Vibe session when delivery can be
  established, and nothing is replayed when it cannot.
- Title, compaction and generate requests are refused; `agents.title.model` and `agents.compaction.model` must name a
  non-Vibe model.
- The organisation-managed Team plan is refused, and so is an account with pay-as-you-go enabled.
- Operations Vibe performs without asking never reach OpenCode's permission rules, including shell commands on Vibe's
  own allowlist and reads inside the working directory. There are no enforced read-only Vibe roles.
- A cancelled turn finishes as `error` rather than as an interrupted turn.
- The provider serves primary requests only, and OpenCode's provider interface carries one `tokens` object, so
  accumulated input cannot be reported beside context occupancy.

[0.1.0]: https://github.com/PVLPM/opencode-vibe-agent/releases/tag/v0.1.0
