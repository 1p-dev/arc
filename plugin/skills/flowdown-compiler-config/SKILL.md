---
name: flowdown-compiler-config
description: Operator-tunable configuration patterns for Flowdown Node artifacts. defaultConfig + bindings.json + bindings.smoke.json + bindings.schema.json contract, what goes in config vs stays in code, what stays as secrets (NOT in config), files the compiler emits, plus the two state-store namespaces (rt.state per-run vs SQLite under FLOWDOWN_APP_DATA_DIR for cross-run). Load on every compile.
color: indigo
emoji: "⚙️"
disable-model-invocation: true
metadata:
  openclaw:
    emoji: "⚙️"
---

# Flowdown Compiler — Configurability and state

## Anything that can be a config, IS a config

Operators must be able to change runtime behaviour without going back
through compile. Hard-coded business values (timeouts, recipient
names, prompt wording, urgency level, API URLs, thresholds) in the
artifact body are a smell — they should all live in `defaultConfig`
and be editable post-compile via `/manage/flows → Configs`.

The runtime resolves the path automatically (see `flowdown-tools`):

  - `<flow-source-dir>/bindings.json` (production)
  - `<flow-source-dir>/bindings.smoke.json` (smoke / test, auto-
    selected under `FLOWDOWN_ACCEPTANCE_SMOKE=1` or
    `FLOWDOWN_TEST_MODE=1`)

…and exposes the absolute path via `FLOWDOWN_FLOW_CONFIG_PATH`. The
template's `loadConfig()` helper reads that file and merges it over
`defaultConfig`. Operator edits take effect on the next run, no
recompile.

## What goes in `defaultConfig`

Everything except secrets. The rule of thumb: if it's a value the
operator might ever want to change without rebuilding, it's config.

- All timeouts (idle, hard, agent, webhook, batch interval)
- All URLs (API base, callback formats, third-party endpoints)
- All numeric thresholds (confidence cutoff, batch size, retry count,
  max items per run, message length cap)
- All recipient identifiers (account names, agent names, mediator
  name, channel name, named contact ids)
- All prose the operator/customer sees (goal, greeting, prompt,
  notification message, status messages, signoffs, signature
  blocks, error-path explanations)
- All category / enum lists (classifier categories, urgency levels
  for routing, action codes)
- All flag values (auto-reply toggles, escalation thresholds,
  draft-only-for-external-senders, useAgent toggles)
- All path-style identifiers (sub-flow names, providerName,
  eventType filter values, smoke fixtures)

## What stays in code (not config)

- Schema STRUCTURE — `oneOf`, `required`, `type: "object"`. The
  compiler's contract with the mediator. Enum VALUES inside a schema
  may still be config-driven if the operator can reasonably extend
  them.
- Control flow — `if/else`, `switch`, the resume dispatch.
- State-machine step names (`__rt.step` values) — internal
  bookkeeping the runtime sees on resume.
- File paths derived from env vars (`FLOWDOWN_APP_DATA_DIR`,
  `<NAME>_CREDENTIALS_PATH`).

## Secrets do NOT go in `defaultConfig` or `bindings.json`

`bindings.json` is editable in the UI by anyone with workspace
access. API keys, passwords, OAuth tokens, webhook signing secrets
all stay in `<workspace>/config/credentials/<service>.json` (see
the `flowdown-compiler-credentials` skill). Config can refer to a
service by name (`stripeCredentialsEnvVar: "STRIPE_CREDENTIALS_PATH"`
or just leave the env var name hardcoded in the artifact) but never
inlines the secret itself.

## Files the compiler emits

For every flow, the compiler writes:

- `artifact.mjs` — the program
- `manifest.json` — with `smokeTape` / `smokeRuns`
- `bindings.json` — production defaults (operator-tunable; the UI
  loads/saves this file)
- `bindings.smoke.json` — smoke-friendly overrides (short timeouts,
  `mediatorSessionKey` pinned to a known test session, fake
  recipient addresses, SMOKE-safe URLs)
- `bindings.schema.json` — JSON Schema describing every config key
  with its type, range, one-of options, default, and `description`
  (the UI editor uses this to validate operator edits and render
  typed form fields)
- `compilation-notes.md` — what was decided this time so the next
  compile reuses it

If `bindings.json` already exists from a prior compile, reconcile:
preserve operator-edited values that are still meaningful in the new
defaultConfig schema; drop keys that no longer exist (warn the
build chat); add new keys with their new defaults.

## Configuration & durable state

Mini-apps accept JSON config without recompiling. Merge order: artifact
defaults, `FLOWDOWN_FLOW_CONFIG_JSON`, `FLOWDOWN_FLOW_CONFIG_PATH`,
`EASY_FLOW_INPUT_JSON.config`. Validate the merged config before doing
work.

Two state stores, different scopes:

- **`rt.state.*`** — per-run K/V. Lives for the run's lifetime, gone
  after `rt.result`. This is where the artifact's exit-and-resume
  cursor lives (`__rt.step`, `__rt.attempt`, plus any per-run business
  data the resume handler needs to read).
- **SQLite under `FLOWDOWN_APP_DATA_DIR`** — app-owned cross-run state
  (queue cursors, processed source ids, retry history, idempotency
  keys for actions that span runs). `batch-pipeline.mjs` uses this for
  the queue-cursor pattern. Don't write to Easy's own database.
