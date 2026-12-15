# Reference flow: batch-report

The v5 **BATCH-PIPELINE** example. Where
[`approval-request`](../approval-request/) shows the human-in-the-loop
shape (ask, suspend, resume), this shows the no-human-in-the-loop shape:
on a trigger, run a batch of items through a `Pipeline` and notify the
operator with a summary. Read `approval-request` first — this reuses the
same conventions (separation, config, logging, scenarios + unit tests).

## What it does

Each morning a cron trigger fires. The artifact resolves the day's support
tickets (handed in inline on a manual run, or fetched via the tickets API),
runs every ticket through a `Pipeline` of steps — validate, classify with an
LLM, tally — then sends the operator a digest: how many were processed, the
per-category breakdown, the high-priority count, and any per-item failures.
One bad ticket is recorded and the batch carries on (`continueOnError`).

## The files (and what each one teaches)

| File | Teaches |
|---|---|
| `artifact.mjs` | Orchestration only: the trigger handler, resolving the batch, building the `Pipeline`, running it, and notifying the operator. No human-reply resume — the trigger IS the run. |
| `business-logic.mjs` | **Pure** domain rules (validate a ticket, normalise a classification, tally categories, build the digest text). No `rt`, no IO. The part most likely to be wrong, isolated so it's trivially testable. |
| `tickets-api.mjs` | The **one** place that does external IO. Uses an approved `rt.credentials` binding, guards the real call behind test mode (returns a neutral fixture), and returns a typed result. |
| `business-logic.test.mjs` | Unit tests for the pure rules — fast, no mocks. |
| `scenarios.test.mjs` | The behavioural contract `flow_build` runs as a gate. Drives the real artifact for a happy batch, a mid-pipeline failure, and an empty batch. |
| `manifest.json` | The build manifest: a cron `triggerSubscriptions`, `smokeRuns`, bindings. |
| `bindings.json` / `.smoke.json` / `.schema.json` | Operator-tunable config (production / smoke / typed schema). |

## The patterns to copy

1. **The Pipeline is the spine.** N items × M steps, in order, with an
   accumulated `{ total, ok, failed, results, errors }` summary. The steps
   are small and composable; each calls a pure rule or one primitive.
2. **`continueOnError`.** A failing item is recorded in `errors` and the
   batch continues. The digest surfaces failures rather than aborting the
   whole run because of one bad row.
3. **Per-item LLM classification.** One `AgentConversation` reused across
   items, each item a distinct step (`classify:<id>`) so its call is
   isolated and individually testable / feedable.
4. **Separation.** Orchestration / pure rules / external IO are three
   files. The artifact stays a thin trigger handler.
5. **Idempotency.** The digest is sent behind a `useState` ledger keyed on
   the batch ref, so a duplicate wake can't double-notify.
6. **Config-driven.** Every prompt, URL, timeout, the reasoning agent id,
   and `continueOnError` live in `defaultConfig` / `bindings.json`.
7. **Dense logging.** Every stage — woke, started, resolved, pipeline
   running/done, notifying, sent — logs with structured data.
8. **Test mode.** The primitives dry-run automatically; `isTestMode()` in
   `tickets-api.mjs` guards only the direct `fetch`.

## Running the tests

The artifact imports `flowdown-runtime` as a bare specifier (the compile
worker symlinks it into the flow's `node_modules`; this repo keeps a
`examples/node_modules/flowdown-runtime` junction so bare specifiers
resolve when you run `node` from inside this directory).

```
node business-logic.test.mjs
node scenarios.test.mjs
```

## Variant: monitoring an external feed

A "monitor a market/price/status feed" flow is this same shape with two
tweaks, no new primitives:

- **Trigger** is a recurring cron/timer (poll), or a webhook if the feed
  pushes (prefer push — see the architect shape questions).
- **Cross-run state**: use `useState` to remember the last-seen snapshot,
  diff the new poll against it, and act only on what changed. The ledger
  guards against re-alerting on the same change across runs.

So: cron → fetch feed → diff against `useState` snapshot → (Pipeline over
the changed items) → notify. Copy this flow and add the snapshot-diff.
