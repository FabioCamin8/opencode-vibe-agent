<!-- DRAFT for owner review. Not posted. Target: anomalyco/opencode#65867 (Mistral Vibe over ACP), with a link from #66354. -->

**Findings from a working Vibe-over-ACP integration, and a question on direction**

We are building an experimental external plugin that runs the official `vibe-acp` (3.1.4) as an OpenCode V2 provider through the public plugin API. We verified these points:

- **Vibe always runs its own tools in ACP mode.** It never calls the client `fs/*` or `terminal/*` methods, even when they are advertised. This holds in 3.1.4 and in 3.1.5, where pi-vibe-acp reports the same.
- **Host tools are limited to programs.** Tools offered to Vibe over MCP can only be called from its `run_typescript` programs, under a fixed cumulative budget of 60 s (mistralai/mistral-vibe#1692). Routing all tools through OpenCode therefore needs park-and-resume and recovery machinery for calls that outlive that budget.
- **The simpler shape works.** Vibe runs its native tools as provider-executed calls, and OpenCode decides each `session/request_permission` through `ctx.permission.assert`. That is close to #65489. With Vibe set to ask for every native action, OpenCode's rules also cover actions Vibe would otherwise allow without asking.
- **One gap is Windows-specific.** A cancelled native command can outlive `vibe-acp`, so we contain the child process tree in a Job Object.

Our v0.1.0 targets OMO-style delegation to Vibe workers rather than full tool parity.

Which direction would you prefer for upstream?

1. A native Vibe provider, like the Claude Agent provider.
2. A general ACP agent provider (#66354), with Vibe as one configuration.
3. Keeping this as an external plugin, plus a small public plugin API addition if any is needed. One example is a provider-level stop or cancel signal per session.

We will not open a PR before a design is agreed, per CONTRIBUTING. We can share the permission mapping table and the Windows findings in whatever form is most useful.
