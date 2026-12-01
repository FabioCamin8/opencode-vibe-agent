# Vendored: anti-slop Oxlint plugin

Public origin: https://github.com/dmmulroy/anti-slop, distributed by the published
`install-anti-slop` skill as its bundled `assets/anti-slop` tree.

- Source revision: **unknown**. The skill bundle carries no commit, tag or version
  metadata, so no upstream revision is claimed here. Do not guess one.
- Retrieved: 2026-12-01 from the bundled `assets/anti-slop` directory of the
  `install-anti-slop` skill, by that skill's installer.
- Installed path: `tools/oxlint/anti-slop/`.
- License: MIT, Copyright (c) 2026 Dillon Mulroy. The skill bundle ships no license
  text for the plugin itself, so `LICENSE` beside this file was retrieved on
  2026-12-01 from https://raw.githubusercontent.com/dmmulroy/anti-slop/main/LICENSE.
  `vendor/eslint-stylistic/LICENSE` covers the vendored padding-line rule and arrived
  with the bundle.

## Pristine manifest

The 38 copied files are byte-identical to the skill bundle; `diff -rq` against
`assets/anti-slop` reports no differences, and the only additions are this file and
`LICENSE`. Hash them from `tools/oxlint/anti-slop`, excluding those two by path:

    find . -type f ! -path './LICENSE' ! -path './UPSTREAM.md' | sort | while read -r f; do
      printf '%s  %s\n' "$(sed 's/\r$//' "$f" | sha256sum | cut -d' ' -f1)" "$f"
    done | sha256sum

Exclude by path, not by name: `! -name LICENSE` would also drop the bundled
`vendor/eslint-stylistic/LICENSE`. The `sed` normalizes line endings before hashing,
because the skill bundle and a Windows working tree store CRLF while git stores LF, and
the recorded value has to hold on every checkout. Expected SHA-256 over 38 files, as
installed on 2026-12-01:

    24f771967ed0c6595fcac4adb93086b4996ccb06a570146f059e720bbf807acf

## Deviations and build integration

- No file-body deviations. The plugin is TypeScript source and Oxlint 1.96 loads
  `./tools/oxlint/anti-slop/index.ts` directly through the `jsPlugins` alias in
  `.oxlintrc.json`; there is no compile step and no generated cache.
- The opt-in `effect/` rules **are** registered here as `anti-slop-effect`, because this
  package declares `effect` as a direct dependency.
- `anti-slop/require-readable-spacing` is **not** enabled. Enabling it reports 1,540
  findings on the current tree, nearly all of them blank-line placement in code that is
  otherwise settled; that is a formatting decision for the maintainer, not a cleanup
  this repository has taken on.
- Severity is set per rule from the measured findings on the tree at install time: the
  rules the code already satisfies are `error`, the rules with a recorded backlog are
  `warn`. `.oxlintrc.json` is the source of truth; `AGENTS.md` explains the split.
