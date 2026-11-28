# Paladin security review — 2026-11-28

Scope: plugin at `75b4f6f`, Vibe source tag `v3.1.4`, OpenCode source tag `v2.4.2`, SPEC v0.3 §§5, 7, 11, 17 and research J. This was a static review. G5, G6 and G7 remain unverified here. No runtime, model, or test suite was launched.

> 🧠 **From Hindsight memory (Key decisions and rationale)** — OpenCode owns execution and permissions. The plugin is the adapter to the official Vibe runtime. The findings below are based on the checked-out source.

## Findings

### High — H1. Reused home can load an environment layer after sanitization (T/E)

`src/runtime/home.ts:30,129–145,169–177`; `.upstream/mistral-vibe/vibe/acp/entrypoint.py:115–126`; `vibe/core/paths/_vibe_home.py:16–20`; `vibe/core/config/vibe_schema.py:192–213`; `vibe/core/config/layers/environment.py` (all Vibe paths under `.upstream/mistral-vibe/`).

A prior run or a process able to write the reusable home can leave a dotenv file there. Preparation accepts it, and Vibe loads it before constructing its config layers. This reintroduces configuration the parent scrubbed and can widen the tool catalogue or change permissions before the ACP callback is involved. A hostile workspace with write access only to checkout files still needs a separate path into this home. Require a private, verified home and refuse a dotenv entry of any filesystem type before spawning. Prefer a fresh runtime directory where possible and import only explicitly supported session state. Add a regression check for the effective config of a contaminated reused home.

### High — H2. Home preparation follows filesystem links and trusts relative roots (T/I/E)

`src/runtime/home.ts:32–50,129–145,161–162`; `src/acp/sessions.ts:136–147,282–295,734–745`; upstream `vibe/utils/vibe_home.py:10–13`.

The session ID is hashed, which blocks separator traversal through the ID. A writable or misconfigured data root, a junction in the home ancestry, or a linked config/prompt target can still redirect writes. A home redirected to the user's Vibe directory exposes it to plugin writes and Vibe reads, and the trust-store removal can affect the redirected destination. Relative data roots also let the parent prepare one location while the child, launched from a different cwd, resolves another. The lexical `isUserVibeHome` helper is unused by launch and cannot detect aliases. Require an absolute trusted data root, verify ownership and permissions, reject symlinks and Windows reparse points in the owned path and launch-sensitive entries, and securely create and replace files inside that directory. Apply the same containment checks to deletion. Use platform-specific protections against path replacement where another principal can write the parent.

### High — H3. Executable and interpreter trust is ambient (S/T/E)

`src/runtime/locate.ts:20–35,73–84,102–114`; `src/runtime/process.ts:29–39`; `src/runtime/home.ts:169–177`.

A host launched with a workspace-writable or relative PATH entry, a replaced executable in a discovered directory, or unsafe interpreter/loader settings can launch code outside the intended Vibe policy. The resolver accepts existing files without enforcing absolute paths or installation provenance, and the child keeps non-Vibe environment settings. The array of arguments and `shell: false` protect command quoting, including paths with spaces, but cannot authenticate the executable or interpreter configuration. Treat an explicit absolute binary as a trusted operator choice. Require canonical absolute paths and trusted install roots for automatic selection. Pass a documented platform-specific environment allowlist that preserves supported keyring integration without copying ambient credentials or interpreter/loader overrides.

### High — H4. Conflicting effective Vibe policy has no runtime refusal (T/E)

`src/runtime/home.ts:85–109`; `src/acp/sessions.ts:314–346`; upstream `vibe/app_server/_runtime.py:3248–3294`; `docs/SPEC.md:100–113,273`.

The plugin writes a restrictive config, but startup never verifies that the official runtime applied it. SPEC identifies administrator-enforced rules above local config. If effective settings enable a native tool and allow it directly, the ACP client has no opportunity to reject the action. Treat G5 as a release gate and require trustworthy effective-policy evidence before sending a prompt where supported. If Vibe 3.1.4 cannot expose sufficient evidence, document that unsupported deployment configuration and refuse it when identifiable. Use a supported upstream enforcement mechanism before claiming protection against conflicting policy.

### Medium — M1. Permission response is insufficiently bound to the incoming request (S/E)

`src/acp/client.ts:108–122`; `src/acp/sessions.ts:288–296,675–683`.

Authorization uses the entry's current tool list. It neither matches the request's ACP session ID to its owning client and generation nor checks that the generation is live. Also, option-ID matching precedes semantic kind matching, so an inconsistent peer can receive selection of an option whose kind is broader than the client's decision. The reviewed official runtime was not shown to emit an inconsistent option. Reject all ACP permission requests if bridge tools are already auto-approved. If a fallback is retained, require matching client, generation, ACP session, live state, exact bridge route and exact once-only option kind. Cancel ambiguous requests.

### Medium — M2. Bridge work and retained state have no plugin-level saturation limits (D)

`src/bridge/server.ts:108–179`; `src/bridge/invocations.ts:113–118,177–213,236–244,308–331`; MCP SDK `node_modules/@modelcontextprotocol/sdk/dist/esm/server/webStandardStreamableHttp.js:486–515`.

A token holder can send large arguments, many concurrent calls, or a JSON-RPC batch. Bun's request cap provides a ceiling, but the plugin has no smaller byte or per-generation admission budget. Each call can retain input, promises and outcome state. The SDK accepts batch messages and the outer HTTP disconnect handler tracks only one call, so one disconnect may leave sibling lifecycle accounting incomplete. Restrict request size and concurrent pending work, reject batches unless loss tracking covers every call, and prune terminal invocation and generation bookkeeping once no longer needed for reconciliation. Use bounded diagnostic queues as well (`src/log.ts:18–27`).

### Medium — M3. Process and listener cleanup can lose ownership (D/T)

`src/runtime/process.ts:29–39,50–87,94–97`; `src/acp/sessions.ts:282–296,314–352,740–757`; `src/catalog.ts:32–45,67–70`.

The primary listener is allocated before the guarded initialization block. A rejection from client construction can leave it allocated. A child stuck during handshake has no startup deadline at these call sites. On Windows, cleanup invokes a bare `taskkill` synchronously and ignores its outcome. On POSIX the fallback signals only the parent. The registry can forget an unconfirmed termination, and a parent exit can leave descendants untracked. Keep listener, temp directory and child acquisition inside guarded cleanup, bound handshake and termination, track unsuccessful cleanup, and use a trusted Windows process-tree mechanism or POSIX process group with verified termination.

### Medium — M4. Sensitive diagnostics and duplicate tool data can persist (I/R)

`src/acp/client.ts:75–76,108–120`; `src/log.ts:18–27`; `src/acp/sessions.ts:440–444,557–560`; `src/bridge/invocations.ts:308–329`; `src/sync/record.ts:29–30,55–56`.

With diagnostic logging enabled, child stderr is copied verbatim. The child can include sensitive values, context, or credentials in diagnostic text. No observed source path deliberately logs the generated bridge bearer, but stderr and raw error strings have no redaction guarantee. The invocation journal also copies raw tool arguments and retained outcomes into plugin storage, so secrets supplied to tools or returned by them can be duplicated outside canonical OpenCode history. Prefer structured diagnostic fields with redaction and byte limits, create private logs, and persist identifiers and state plus only the minimum recovery data. Verify any field required for recovery before removing it.

### Low — L1. Loopback origin and authorization parsing need defense in depth (S/D)

`src/bridge/server.ts:87–91,108–121,160–179`; `src/acp/sessions.ts:282–283`.

The listener binds IPv4 loopback only. Independent random UUIDs give route and bearer values about 122 random bits each. Wrong routes and tokens fail before body parsing, and table admission rechecks generation state. There is no Host or Origin validation. A rebound hostname can reach the listener, but the reviewed code provides no browser path to supply the correct bearer, so this review found no independent browser authorization bypass. Require the expected loopback authority and reject unexpected browser origins. Parse exactly one bearer credential and use a constant-time comparison after fixed-length validation. Do not use CORS as authentication.

## Boundary checks

- **Bash migration.** Vibe mutates the generated empty bash allowlist, appending a legacy default and potentially merging read-only defaults (`vibe/core/config/_migration.py:139–140,176–212`). The configured global tool filter removes native shell tools from the effective catalogue (`src/runtime/home.ts:85–100`, upstream `vibe/core/tools/manager.py:159–184`). The Rust adapter denies absent sources (`vibe/app_server/_runtime.py:2060–2066,2421–2425,3277–3294`). Even when bash is present, 3.1.4 explicitly excludes its Rust builtin from the `never`-plus-allowlist exception (`vibe/app_server/_unified_permissions.py:130–145`). The shell resolver can independently return `ALWAYS` for cleared calls (`vibe/core/tools/builtins/bash.py:1094–1134`), and the filesystem helper returns allowlist grants (`vibe/core/tools/utils.py:92–106`). Neither demonstrates a bash bypass in the pinned ACP path under the expected config. Filesystem allowlist exceptions are another reason to verify the effective catalogue and permissions together.
- **Project overrides.** ACP initializes user and project sources, but project config and project prompt/skills discovery are trust-gated (`vibe/acp/entrypoint.py:115–116`, `vibe/core/config/layers/project.py:71`, `vibe/core/config/harness_files/_harness_manager.py:112–145,190–215,297–315`). The plugin removes the local trust store before launch and does not request trust. A clean protected home therefore blocks ordinary hostile checkout files. H1 and H2 describe ways the clean-home premise can fail. The inherited `VIBE_*` key scrub is case-insensitive and then sets a single plugin-owned `VIBE_HOME`.
- **Host dispatch.** MCP publishes a per-generation map with collision fallback, rejects unknown names, and never uses MCP headers, tool-call metadata or arguments to select an OpenCode session (`src/bridge/server.ts:34–53,101–115,139–157`). Arguments remain data in host tool-call parts (`src/acp/sessions.ts:440–446`). OpenCode's runner forwards them through its prepared execution path (`.upstream/opencode/packages/core/src/session/runner/llm.ts:309–312`). No bridge-side bypass of OpenCode's permission path was identified. The wire map is case-sensitive. For compatibility, test the Vibe display namespace with case variants and punctuation before relying on distinct labels, and allocate opaque identifiers if Vibe folds them together. ACP advertises no filesystem, terminal, or elicitation capability (`src/acp/client.ts:147–154`).
- **Network and credentials.** The reviewed `src/` has no publisher, uploader, direct provider HTTP client, or non-loopback listener. Its outbound effects are delegated to Vibe or OpenCode tools. Upstream Vibe's MCP helper builds an HTTP client with supplied headers and upstream HTTP code implements ambient proxy routing (`vibe/core/tools/mcp/tools.py:66–74,117–137`, `vibe/utils/http.py:128–151`). Verify loopback bypass for the actual client under supported proxy settings before claiming that the bridge bearer stays on the local hop. The plugin does not read keyring entries or credential files directly. H1 and H3 qualify the claim that credentials reach the child only through Vibe's own keyring flow.
- **Release.** No Critical finding. Resolve or fail closed on the High findings before treating R1 as satisfied. G5 should establish actual native denial, including allowlist behavior, project isolation and effective configuration. G7 should verify retired routes and descendant cleanup. The owner decision for the explicitly scoped Vibe-internal operations in R8 remains separate from native-tool denial.

