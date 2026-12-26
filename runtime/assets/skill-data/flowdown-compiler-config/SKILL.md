---
name: flowdown-compiler-config
description: Operator-tunable configuration patterns for Flowdown Node artifacts. defaultConfig + bindings.json + bindings.smoke.json + bindings.schema.json contract, what goes in config vs stays in code, what stays as secrets (NOT in config), files the compiler emits, plus the two state-store namespaces (rt.state per-run vs SQLite under FLOWDOWN_APP_DATA_DIR for cross-run). Load on every compile.
color: indigo
emoji: "⚙️"
disable-model-invocation: true
metadata:
  player-one:
    emoji: "⚙️"
---

# Flowdown Compiler — Configurability and state

## Anything that can be a config, IS a config

Operators must be able to change runtime behaviour without a code
change. Hard-coded business values (timeouts, recipient
names, prompt wording, urgency level, API URLs, thresholds) in the
artifact body are a smell — they should all live in `defaultConfig`
and be editable via `/manage/flows → Configs`.

The runtime resolves the path automatically (see `flowdown-tools`):

  - `<flow-source-dir>/bindings.json` (production)
  - `<flow-source-dir>/bindings.smoke.json` (smoke / test, auto-
    selected under `FLOWDOWN_ACCEPTANCE_SMOKE=1` or
    `FLOWDOWN_TEST_MODE=1`)

…and exposes the absolute path via `FLOWDOWN_FLOW_CONFIG_PATH`. The
template's `loadConfig()` helper reads that file and merges it over
`defaultConfig`. A run of an accepted build reads that build's own copy
of the file, so an operator's edit takes effect only once a new build is
accepted.

## What goes in `defaultConfig`

Everything except secrets. The rule of thumb: if it's a value the
operator might ever want to change, it's config.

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
- Runtime-owned paths such as `FLOWDOWN_APP_DATA_DIR`. Credential paths are
  never configuration.

## Per-call entry-point args do NOT go in `defaultConfig`

If the source FLOW.md has `## Entry Point`, those arguments
(`meetingTitle`, `invitees`, `dateRange`, etc.) are PER-CALL inputs,
not operator-tunable config. They flow through the runtime as
`PLAYER_ONE_FLOW_INPUT_JSON` and are read via `rt.input` — validated
against `manifest.entryPoint.inputSchema` by `flow_runs_start` and
again by the artifact via `validateEntryPointInput`. Both run the
same rule, so a value survives both or neither.

What that rule enforces, which is what a schema you emit will
actually be held to: `required`, `type`, `additionalProperties`,
`enum`, `minimum`/`maximum`, `minLength`/`maxLength`, `minItems`,
`uniqueItems`, `items.type`, and `default` for absent fields.
**`format` and nested object schemas are accepted and NOT enforced** —
emit them as documentation if you like, but do not rely on them to
keep a bad value out.

Decide which surface each value belongs on:

- **`defaultConfig` / `bindings.json`** — values the operator picks
  ONCE for the flow and rarely changes (which Gmail account to read,
  what schedule, what threshold, default urgency). Read at run time
  via `loadFlowConfig(defaultConfig)`. Surfaces in `/manage/flows
  → Configs`.
- **`entryPoint.inputSchema`** — values the caller supplies on EACH
  invocation (the specific meeting title, the specific invitees, the
  specific date range). Read via `rt.input`. Surfaces in
  `flow_describe` so consuming agents know what to pass.

A single field is one or the other, never both. If you find yourself
wanting both a default in `bindings.json` AND an override in the
entry-point input, the field belongs in the entry-point (with a
`default <value>` modifier in the source bullet) — `bindings.json`
is for cross-call defaults the operator owns, not per-call defaults
the caller might override.

## Secrets do NOT go in `defaultConfig` or `bindings.json`

`bindings.json` is editable in the UI by anyone with workspace access. It must not contain keys, passwords, tokens, secret paths or vault session descriptors. The manifest declares an opaque broker binding; artifact code names that binding with `rt.credentials.use`. See `flowdown-compiler-credentials`.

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
`PLAYER_ONE_FLOW_INPUT_JSON.config`. Validate the merged config before doing
work.

Two state stores, different scopes:

- **`rt.state.*`** — per-run K/V. Lives for the run's lifetime, gone
  after `rt.result`. This is where the artifact's exit-and-resume
  cursor lives (`__rt.step`, `__rt.attempt`, plus any per-run business
  data the resume handler needs to read).
- **SQLite under `FLOWDOWN_APP_DATA_DIR`** — app-owned cross-run state
  (queue cursors, processed source ids, retry history, idempotency
  keys for actions that span runs). the `batch-report` reference flow uses this for
  the queue-cursor pattern. Don't write to Arc's own database.
