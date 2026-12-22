---
created: 2026-04-27
updated: 2026-06-20
---
# Empty JSON Config Parse Failures

`fs.readFile(...).catch(() => "{}")` only handles read failures. If a JSON config file exists but is empty or malformed, `readFile` resolves and `JSON.parse(raw)` still throws.

This caused Communication saves to fail with `Unexpected end of JSON input` when `~/.openclaw/operator.json` existed as a zero-byte file.

## Rule

For user-editable JSON config, wrap both file reading and parsing in one guard, or centralise through a helper that treats missing, empty, whitespace-only, and malformed files as `{}` when that is the safe recovery behaviour. Let the next successful save overwrite the file with valid JSON.

## Gateway Config Recovery

For gateway `openclaw.json`, recovery is stronger than treating malformed JSON as `{}`. Use the sanctioned atomic writer with a backup ring and recover-before-read scan. Empty or malformed gateway config can crash-loop the process, so restoring a known-good backup is safer than writing defaults over unknown operator state.

## History

- 2026-04-27: `setup-operator-channel` gained a safe `readOperatorConfig()` helper for `operator.getConfig` and `operator.setConfig`.
- 2026-06-20: Added gateway config backup-ring/recover-before-read distinction.
