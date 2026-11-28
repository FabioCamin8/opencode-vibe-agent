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
