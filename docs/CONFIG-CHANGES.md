# Local configuration change log and rollback

Owner authorization (2026-11-28): temporary changes to local OpenCode and OMO Slim configuration for
development, integration testing and dogfooding; dedicated OMO Slim Vibe test preset; preset switching;
plugin install/reinstall; OpenCode restarts (never interrupting the primary T3 orchestrator); live tests on
the owner's authenticated Vibe subscription within compliance rules. After acceptance: restore the original
active preset/config, keep the Vibe preset as a non-default example, verify the original workflow.

## Baseline (captured 2026-11-28, before any change)
Backup dir: `C:\Users\User\.config\opencode\backup-opencode-mistral-vibe-20261128-baseline\` (outside repo; not committed).

| File | SHA-256 at baseline |
|---|---|
| `~/.config/opencode/opencode.json` | 171aeef402e1c64de47136629444d41d5011a972a0a538e8569dd7e58b8dc776 |
| `~/.config/opencode/oh-my-opencode-slim.json` | 71dee982fdd50f30e5c4e7c5b19dbdbeeaf02323b6bcdcc8bad41a8420c17f76 |
| `~/.config/opencode/tui.json` | 006e49f272684276a1e73253fac139e19d8a3f40ead1938ce308d60063704bd2 |
| `~/.config/opencode/package.json` | 4b956509e1c76d114311a0f09458c33378b2a5910377859db0373c7f18820396 |
| `~/.vibe/config.toml` (must stay unchanged; plugin must never write it) | 8901359ee94cd0d4512aafafed456d22cfcd8380a68d08dd9a2f86544e4f2ff4 |

Active OMO preset at baseline: `claude-openai-mistral`.

## Change log
(none yet)

## Full rollback
```powershell
$B = "$HOME\.config\opencode\backup-opencode-mistral-vibe-20261128-baseline"
Copy-Item "$B\opencode.json","$B\oh-my-opencode-slim.json","$B\tui.json","$B\package.json" "$HOME\.config\opencode\" -Force
# ~/.vibe/config.toml should not need restoring; verify hash, restore from "$B\vibe-config.toml" only if it differs.
```
