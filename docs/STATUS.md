# Project status (handoff record)

Mission: native Mistral Vibe provider plugin for OpenCode V2 via official Vibe ACP runtime.

## Environment (observed 2026-11-28)
- OpenCode v2.4.2 (`~/.bun/bin/opencode`), config `~/.config/opencode/opencode.json` (V2 schema: `plugins`, `permissions`, `providers`).
- Oh My OpenCode Slim 2.2.18 (`~/.cache/opencode/packages/oh-my-opencode-slim`), active preset `claude-openai-mistral` in `~/.config/opencode/oh-my-opencode-slim.json`.
- Mistral Vibe 3.1.4: `C:\Users\User\.t3\tools\mistral-vibe\3.1.4\windows-x86_64\vibe-acp.exe` (installed by T3 ACP registry; `vibe` not on PATH). Config `~/.vibe/config.toml`.
- Existing `mistral/` provider in OpenCode = Mistral API (separate allowance), not Vibe.
- Node 22.23.2, Bun 1.3.14.

## Phase
1. Research — in progress (docs/research/).

## Research delegates (launched 2026-11-28, Vibe zai-glm-5-3-flash per ORCHESTRATION.md rows 3/4)
- A: OpenCode V2 provider API + native claude-agent -> docs/research/A-opencode-v2-provider-api.md
- B: Vibe ACP runtime 3.1.4 -> docs/research/B-vibe-acp-runtime.md
- C: Pi bridge / Claude ACP bridge / T3 Vibe -> docs/research/C-existing-integrations.md
- D: Mistral policy & allowance -> docs/research/D-mistral-policy-allowance.md
- E: OMO Slim 2.2.18 + Windows lifecycle -> docs/research/E-omo-slim-and-windows.md
Upstream clones go to `.upstream/` (gitignored, untrusted).

## Next action
Synthesize A–E into docs/SPEC.md + docs/PLAN.md, then architecture review (Codex gpt-6.2-sol medium + Claude Opus 5.5 medium), then PoC.

## Policy facts (orchestrator-verified 2026-11-28 via TinyFish fetch of the r/MistralAI "Official / Mistral Team" post, published 2026-11-23)
- From billing cycle starting **2026-12-01**, usage via non-Mistral products/harnesses counts toward the API allowance, not the Vibe allowance.
- Same post: "The use of Mistral harnesses via ACP with third-party tools is accepted." -> our design (official vibe-acp hosted by OpenCode over ACP) matches the accepted path literally.
- Consequences for this project:
  1. Never send the Vibe key directly to api.mistral.ai; never spoof `metadata.call_source` or ACP clientInfo. Identify honestly as our plugin.
  2. Allowance tests run before 2026-12-01 do NOT prove post-change behavior. Allowance verification (vibe_budget vs api_budget via official billing view) must be repeated on/after 2026-12-01.
  3. Open policy question for owner/Mistral: does "Mistral harness via ACP" still cover a configuration where Vibe's native tools are disabled and all tools come from the host via MCP? (Research B must determine what vibe-acp reports upstream, e.g. whether ACP clientInfo is forwarded.)
- [VERIFIED-SOURCE @ mistral-vibe v3.1.4 e76235b] Vibe itself stamps every LLM request with telemetry metadata built from a LaunchContext (`vibe/core/telemetry/build_metadata.py:54-94`): `agent_entrypoint` ("acp" for ACP, `vibe/acp/agent.py:~705`), `client_name`/`client_version` taken from the ACP `initialize` clientInfo (`vibe/acp/agent.py:686-705`, fallback name "vibe_acp_client"). So Mistral can see that a request came via ACP and from which client. Decision: we send honest clientInfo (our plugin's name/version) and never alter it to mimic an official client.

## Delegate incidents
- C attempt 1: model emitted garbage reasoning and ended with no output (transient model failure). Relaunched unchanged.
- C attempt 2: failed with "Rate limit exceeded for mistral (model: zai-glm-5-3-flash)" after cloning all three repos (.upstream/pi-mistral-bridge, opencode-claude-code-acpbridge, t3code). 4-5 concurrent Vibe children were running. Plan: relaunch C once another Vibe child finishes (retry after a 429 is allowed; same model, no substitution).
- Owner statement (2026-11-28): the account's API allowance is already exhausted; T3 Code's Vibe ACP sessions therefore draw on the Vibe allowance today. So the C-attempt-2 "Rate limit exceeded" is a Vibe-side rate limit (likely RPM/concurrency), not allowance exhaustion.
- Verification design consequence: with api_budget at 100%, any request through our plugin that succeeds on/after 2026-12-01 must be billed to vibe_budget (otherwise it would fail with 402/2303). Confirm via the official billing view (vibe_budget utilization delta) with minimal requests.
