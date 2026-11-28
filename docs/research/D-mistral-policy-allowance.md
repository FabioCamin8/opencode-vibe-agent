# Mistral Vibe policy and allowance facts (research D)

Retrieval date: 2026-11-28. Tools: TinyFish CLI `search` / `fetch content get` (TinyFish 0.37.0). All quotes verbatim from the fetched sources.

## 1. The December 1, 2026 policy change

### Official announcement (r/MistralAI, Mistral Team flair, ~2026-11-23)

Via https://www.reddit.com/r/MistralAI/comments/1y3nr3a/vibe_update_vibe_allowance_changes/ — fetched 2026-11-28 with TinyFish fetch:

> "Paid Mistral plans include dedicated Vibe usage plus API usage allowance. Starting with your next billing cycle (December 1, 2026), usage made through non-Mistral products, such as third-party coding tools or harnesses, will count toward your monthly API allowance instead of your Vibe allowance."
>
> "To be clear about what is **not** changing:
> - Your total API allowance is unchanged: all paid plans keep the same monthly API usage.
> - Your dedicated Vibe usage in Mistral products and harnesses is unaffected."
>
> "The use of Mistral harnesses via ACP with third-party tools is accepted."

The same email text was also confirmed in a user-forwarded notice: [OFFICIAL-POLICY] (announcement) / [THIRD-PARTY-CLAIM] (forwarded email, WyliGr/HermesAgent-Mistral-Vibe issue #1, https://github.com/WyliGr/HermesAgent-Mistral-Vibe/issues/1, opened 2026-11-24).

### ACP / third-party harness status

- [OFFICIAL-POLICY] "The use of Mistral harnesses via ACP with third-party tools is accepted." (r/MistralAI announcement, 2026-11-23)
- [OFFICIAL-DOCS] https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides — Vibe implements ACP and is published in the ACP registry; setup for JetBrains/Zed-style clients. Warning there: do NOT use the deprecated "Mistral Code Enterprise" JetBrains plugin; the supported path is Vibe via ACP.
- [OFFICIAL-DOCS] https://docs.mistral.ai/vibe/code/choose-cli-vscode-web-sessions — CLI, VS Code extension, and Vibe Code Web share one engine/configuration.
- [UNCLEAR] Whether Mistral detects/deprioritizes non-Mistral harnesses technically: users on r/MistralAI and in magpie issue #7727 report that from 2026-12-01 requests tagged as coming from non-Mistral products bill against the monthly API allowance rather than the Vibe allowance. Mistral has not published detection details.
- [THIRD-PARTY-CLAIM] yetone (magpie author, https://github.com/yetone/magpie/issues/7727): the fix is to route plan traffic through Mistral's own harness over ACP ("Serve the plan through Mistral's own harness over ACP instead, the path Mistral says it accepts"), and not to fake `metadata.call_source` — magpie explicitly declines to spoof it.

## 2. Third-party integrations and automation

- [OFFICIAL-DOCS] ACP clients (JetBrains AI Assistant ≥ 2025.3.2, Zed via `agent_servers`, etc.) are a documented, supported surface. Sign-in via "Sign in through Mistral AI Studio" or a self-managed API key; keys live in the OS keyring or `~/.vibe/.env`.
- [OFFICIAL-DOCS] Scripted/CI use is documented for the CLI itself ("Scripted or unattended runs with `vibe --prompt` for CI and automation").
- [UNCLEAR] No published Mistral statement distinguishes "editor ACP client" from "headless inference backend". The paid-plan distinction Mistral actually enforces is billing (API allowance vs Vibe allowance), not access.

## 3. Allowance metering and how to read it

- [OFFICIAL-DOCS] Plans bundle dedicated Vibe usage plus a monthly free API allowance; both reset monthly.
- [MAINTAINER-STATEMENT / USER-REPORT] Billing attribution is observable via `GET /v1/billing/budget` (returns separate `vibe_budget` and `api_budget` utilization, each with its own reset date) and via `console.mistral.ai/api/vibe/whoami` (returns `plan_type`). See https://github.com/mistralai/mistral-vibe/issues/1589, which includes concrete captures: `vibe_budget: 91.38% used of 150 USD, payg_enabled false, resets 2026-12-01` alongside `api_budget: 100.0% used of 15 USD`, and a second user on a 300/30 split reproducing the same shape.
- [MAINTAINER-STATEMENT] Known bug pattern (issue #1589, Education plans, Nov 2026): a pre-flight check on `/v1/chat/completions` returns `402` code `2303` (API budget exhausted) even when `vibe_budget` has capacity left. Error-code glossary distinguishes `2303` (API budget) from `2304` (Vibe budget).
- [THIRD-PARTY-CLAIM] Community reports (r/MistralAI, https://reddit.com/r/MistralAI/comments/1wyjwvv/) that the Pro plan's bundled API credit dropped from $25.5/mo to $15/mo (and the $300 Vibe allowance was reduced) are consistent with the pricing pages but are user-reported, not confirmed by Mistral.

## 4. Rate limits, sharing, fair use

- [UNCLEAR] No public per-minute rate-limit table for Vibe-plan traffic was found; limits are plan-dependent ("Usage and rate limits depend on your plan, included monthly usage, and pay-as-you-go settings" — use-vibe-in-other-ides).
- [UNCLEAR] Sharing/reselling: no explicit Mistral statement found. The Dec 1 change functions economically as an anti-reseller measure (third-party harness usage stops drawing on the Vibe allowance), but no explicit prohibition of ACP bridging was found — ACP bridging is the accepted path.

## Assessment

**Clearly authorized:** running `vibe-acp` (or the CLI/extension) as an ACP agent inside any ACP-compatible client; scripted `vibe --prompt` automation; the user's own Vibe allowance inside Mistral harnesses.

**Ambiguous:** a third-party harness that hosts Vibe over ACP but supplies its own MCP tools — accepted per the announcement, but billing shifts to the API allowance from 2026-12-01, and no public rule defines "non-Mistral product" precisely.

**Prohibited / discouraged:** spoofing `metadata.call_source` or otherwise disguising third-party traffic as Mistral-harness traffic; Free-plan users can no longer draw any monthly API allowance at all.

**Questions for Mistral:** (1) exact detection/attributions rules for `call_source`; (2) whether headless ACP bridges remain accepted after 2026-12-01; (3) documented per-plan rate limits for Vibe-plan traffic; (4) whether `2304` should be returned (instead of `2303`) when only `vibe_budget` is exhausted.
