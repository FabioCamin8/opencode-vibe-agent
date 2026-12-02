# Contributing

Thanks for taking a look. This is a small package with an unusually sharp boundary: it drives the official Mistral Vibe
runtime over ACP and hands every decision about permissions and model choice back to OpenCode. Changes that respect
that boundary are easy to review.

## Setup

```sh
bun install
```

Bun is the runtime this plugin is written for — it is what OpenCode loads plugins with, and the Windows containment path
uses `bun:ffi` directly. There is no build step: the package ships TypeScript sources and OpenCode transpiles them.

You do **not** need a Vibe account, a Vibe subscription or a `vibe-acp` binary to develop or test. The suite drives a
scripted fake runtime over a real, contained child process.

## Verification

```sh
bun run verify     # type check, then the test suite — the same gate CI runs
bun test           # the suite alone
bun run typecheck  # tsc --noEmit
```

The suite is deterministic and makes no model call. One test is skipped on Windows and one on POSIX; both platforms
are covered by CI. If you change behaviour that a test describes, change the test in the same commit and say why in the
commit message.

Test temp directories live under one root, `<os temp>/ova-tests/<pid>-<4 hex>`, which the `bunfig.toml` preload
(`test/lib/temp-root.ts`) creates and points `os.tmpdir()` and the temp variables at before any test module loads — so a
`mkdtempSync` in a test lands there with no per-test teardown, and so does a child spawned with the suite's own
environment (`env: { ...process.env }`; Bun passes its startup snapshot instead when `env` is omitted). A detached
janitor removes the root when the run ends, and the next run sweeps anything a killed run left behind, so the suite
litters nothing even when it is interrupted. Run `bun test` from the repository root: the preload resolves from there.

Please do not add tests that need a live Vibe session, real inference or network access. Live evidence is recorded in
commit messages and issue reports, not in the suite.

## Layout

| Path | What lives there |
| --- | --- |
| `src/plugin.ts` | the OpenCode plugin entry: provider registration, discovery, hooks, disposal |
| `src/acp/` | the ACP client, the per-session child and Vibe session, permission relay |
| `src/model/` | the `LanguageModelV3` adapter, stream conversion, prompt rendering, context limits |
| `src/runtime/` | locating `vibe-acp`, spawning and containing it, the generation router |
| `src/catalog.ts`, `src/config.ts` | model discovery and the shared identifiers |
| `test/fake/` | the scripted ACP agent, the harness and the child fixtures |
| `scripts/` | release tooling; nothing here runs at install time or in the published package |

## The design contract

[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) is the contract the code is written against. Source and test comments
cite it as `ARCHITECTURE §x.y`; if you change a rule, change the section and keep its number.

Two rules carry most of the design and are not negotiable by refactoring:

- **Fail closed on credentials, billing and containment.** A budget view that cannot be read is not evidence that
  pay-as-you-go is off, and a child that cannot be contained is never started.
- **Nothing is presented as enforced that is not enforced.** Operations Vibe performs without asking never reach
  OpenCode's permission rules. Where a guarantee does not exist, the README says so.

## Conventions

- Match the surrounding style: two-space indent, no semicolons, `import type` for type-only imports, no dependencies
  added for something the standard library or an existing dependency already does.
- Comments explain what the code does and why the constraint exists. They do not narrate the change or the review.
- Keep the provider's surface small. There is no second permission engine, no agent harness, no dormant flags.
- Windows is a first-class platform here, not an afterthought: test changes to process handling on both platforms if
  you can, and let CI catch it if you cannot.

## Releasing

Releases are manual and staged, never automatic:

1. Bump `version` in `package.json` and add a `CHANGELOG.md` entry.
2. Commit, then tag the commit `v<version>` (annotated) and push the tag.
3. Dispatch the **Publish to npm** workflow with that tag. It verifies the tag against the package version, runs
   `bun run verify`, packs the tarball **once**, reviews its contents, smokes that exact artifact on Linux and Windows,
   and — only with `publish` set to true and the repository variable `NPM_PUBLISH_ENABLED` set to `true` — submits it to
   npm Staged Packages.
4. A maintainer reviews the staged package on npmjs.com and approves it with 2FA. That step is the only one that
   publishes anything publicly.

Never publish the tarball by hand, and never run `npm publish` for this package: staging plus a maintainer approval is
the supported path.

To check the artifact locally:

```sh
bun run pack:release-package      # writes package-artifacts/<name>-<version>.tgz and records its sha256
bun run verify:release-artifact   # proves the recorded tarball is unchanged
bun run verify:package-contents   # reviews the tarball's own file list
bun run smoke:packed-package      # installs the tarball in an empty directory and loads it
```

## License

Contributions are accepted under the MIT license in [LICENSE](LICENSE); [NOTICE](NOTICE) records the upstream
attribution that must be preserved.
