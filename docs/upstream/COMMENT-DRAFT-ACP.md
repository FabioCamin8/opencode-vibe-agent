<!-- DRAFT for owner review. Not posted. Target: anomalyco/opencode#65867 (Mistral Vibe over ACP), with a link to #66354. Revised after the Oracle worker review (m1). -->

**Observations from a Vibe-over-ACP experiment, and a question on direction**

We are experimenting with an external plugin that runs the official `vibe-acp` as an OpenCode V2 provider through the public plugin API. Observations on Vibe 3.1.4 (our own probes):

- **Vibe runs its tools in-process.** It ran its native tools inside its own process and made no `fs/*` or `terminal/*` callbacks, although our client advertised them.
- **Host tools are limited to programs.** Tools offered over MCP could only be called from Vibe's `run_typescript` programs, under a fixed 60 s cumulative budget (mistralai/mistral-vibe#1692). That makes "OpenCode executes every tool" hard to do reliably.
- **Cancellation can leave a process behind on Windows.** After `session/cancel`, a running native command outlived `vibe-acp`.

We are now trying a smaller design. Vibe keeps a minimal set of native tools as provider-executed calls, and each permission request is forwarded to `ctx.permission.assert`, similar in spirit to #65489. It is a proposal, not yet verified.

Two questions:

1. Would you prefer a general ACP agent provider (#66354), with Vibe as one configuration, over a Vibe-specific provider or an external plugin?
2. Could plugins get a request-owned, cancellable permission assertion, so a pending approval is withdrawn when the model stream is aborted?

Per CONTRIBUTING, we won't open a PR before a design is agreed.
