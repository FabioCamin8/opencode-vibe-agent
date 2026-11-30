# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Opt-in host-tool bridge: the `hostTools` plugin option (off by default; absent or empty is byte-identical to 0.1.1)
  exposes allowlisted OpenCode native tools — this build bridges only `subagent` — inside Vibe-hosted sessions through
  a private per-session MCP server. Parked calls are executed by the native tool inside the running turn, denials and
  refusals return as `isError` tool results, an unattended policy ask for a bridged tool is rejected as published with
  a diagnostic naming the OpenCode permission rule to allow, and the child's later result is delivered as a wake
  (one prompt per drained batch, committed notification ids persisted and never replayed). The `bridgeBinary` option
  selects the JavaScript runtime for the bridge (default: `node` on `PATH`); an explicit value must be an absolute
  path to an existing file and anything else fails activation.

### Fixed

- A completed bridged round no longer swallows later messages. The host replays the injected host call and its native
  result in every later request, and continuation matching scanned the whole prompt, so after one completed round the
  next user message matched the retired park and was answered `abandoned` without ever reaching Vibe, forever.
  Continuation matching now reads only the request's last `role: "tool"` message, wherever it sits — a steer promoted into
  the running turn is recorded as a user message after the just-written tool result, so the result need not be the
  request's last message — and takes the native result from that same message; a park still leaves the registry when its
  continuation resolves it or when it is abandoned, so a replayed historical result never matches a live park. A
  steer-carrying continuation resolves the park and sends the steer to Vibe within the same request instead of queueing
  behind the blocked turn, where the parked call's own 60 s MCP cap would abandon it after the tool had run. A second
  bridged call while one is still outstanding in the same turn is refused with an `isError` result instead of being
  injected after the first finish, a stream shape the host is not promised to consume; once the first park resolves, a
  later call in the same turn is parked and served normally.

## [0.1.1] — 2026-11-30

### Fixed

- A session whose turn a crash cut no longer stays wedged. Vibe reopens the session with the crashed turn still
  reported as running, and refused every later prompt with "A turn is already running"; the plugin now cancels that
  abandoned turn and sends the identical prompt once more, so the session continues where it was. Nothing of the
  refused prompt had been admitted, so no user message is duplicated. A turn the user fenced is never resent, and a
  second refusal is reported unchanged.
- README: the `turn.orphaned` diagnostic event, and what the recovery does and does not carry.

## [0.1.0] — 2026-11-29

First public release.

### Added

- The `vibe-agent` OpenCode V2 provider, serving Mistral Vibe through the official `vibe-acp` runtime over the Agent
  Client Protocol on stdio. Vibe keeps its own agent loop, tools, skills, MCP servers, sessions, compaction and caching;
  the plugin supplies the process lifecycle, the persistent ACP session and the protocol translation.
- Attached images: an image in the composer is forwarded to Vibe as an ACP image block. Image input is advertised per
  model, and only when the installed runtime takes image blocks *and* Vibe's catalogue does not report the model as
  text-only — the runtime answers once for every model it serves, so its answer alone is not enough. A runtime without
  the capability, or a model the catalogue calls text-only, is advertised as text and OpenCode substitutes its own
  "does not support image input" notice. A model the catalogue does not describe follows the runtime's answer, and that
  limitation is documented rather than guessed around. Attachments are forwarded only within what Vibe accepts — png,
  jpeg, gif, webp, 10 MiB decoded, eight per prompt — because its refusal for anything else uses the same code as an
  in-turn failure, which would leave the session uncertain over a prompt that never ran. Anything outside those bounds
  stays its `[attachment: <media type>]` label.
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
- Lineage keys over image payloads: a user message's lineage key includes a fingerprint per attached image, so the same
  text carrying a different image is recognised as a different message rather than mistaken for one already delivered.
  A message without images keys to its own rendered text, so existing session records keep matching.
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

[0.1.1]: https://github.com/PVLPM/opencode-vibe-agent/releases/tag/v0.1.1
[0.1.0]: https://github.com/PVLPM/opencode-vibe-agent/releases/tag/v0.1.0
