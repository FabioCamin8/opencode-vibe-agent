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
| `~/.vibe/config.toml` — the effective config: `$VIBE_HOME/config.toml` when `VIBE_HOME` is set, else this path (the plugin writes no configuration; a session's `model`/`thinking` selection can still change its defaults — see below) | 8901359ee94cd0d4512aafafed456d22cfcd8380a68d08dd9a2f86544e4f2ff4 |

Active OMO preset at baseline: `claude-openai-mistral`.

## Change log
(none yet)

## What this plugin changes on its own (read this before the first live run)

Two facts about the plugin itself, not about the changes below:

- **Discovery and config selection write Vibe's own defaults.** Model discovery is one throwaway `vibe-acp` session in an
  empty directory, and applying a per-turn `model` or `thinking` writes to the session Vibe then treats as its saved
  default: both end up in the user's Vibe home (`~/.vibe`, or `VIBE_HOME`) — `config.toml`'s model/thinking defaults,
  plus Vibe's own migration notes, session logs and caches. The plugin writes no Vibe configuration of its own and never
  templates a home, but it cannot make a `set_config_option` call invisible to the CLI either. The approval `mode` is per
  session and does not persist.
- **A live gate needs a backup of the effective Vibe config as well.** Back up the file Vibe actually reads:
  `$VIBE_HOME/config.toml` when `VIBE_HOME` is set, otherwise `~/.vibe/config.toml`. Copy it into the baseline directory
  as `vibe-config.toml` before any live run, so a session's model or thinking selection can be rolled back exactly like
  the OpenCode files — and restore it to that same effective path, not to `~/.vibe`, if the two differ.

## Full rollback
```powershell
$B = "$HOME\.config\opencode\backup-opencode-mistral-vibe-20261128-baseline"
Copy-Item "$B\opencode.json","$B\oh-my-opencode-slim.json","$B\tui.json","$B\package.json" "$HOME\.config\opencode\" -Force
# The Vibe config Vibe actually reads: $VIBE_HOME\config.toml when VIBE_HOME is set, else ~\.vibe\config.toml.
# Verify the hash; restore from "$B\vibe-config.toml" if a session's model or thinking selection changed a
# default you care about.
$V = if ($env:VIBE_HOME) { Join-Path $env:VIBE_HOME "config.toml" } else { "$HOME\.vibe\config.toml" }
if (Test-Path "$B\vibe-config.toml") { Copy-Item "$B\vibe-config.toml" $V -Force }
```
