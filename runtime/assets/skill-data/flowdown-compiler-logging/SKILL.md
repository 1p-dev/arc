---
name: flowdown-compiler-logging
description: Logging contract for Flowdown Node artifacts. Required log points (trigger entry, config loaded, pre-flight, branch entry, before/after asks, side effects, degraded paths, final result), helper-script log relay routes, operator-tunable config.logLevel pattern. Load alongside flowdown-compiler-node on every compile - dense logging is mandatory.
color: indigo
emoji: "📝"
disable-model-invocation: true
metadata:
  player-one:
    emoji: "📝"
---

# Flowdown Compiler — Logging contract (artifacts must be observable)

Every artifact you emit MUST log densely. A successful happy-path run
that produces zero log lines between `artifact_started` and
`rt.result` is broken on its own merits — the operator can't diagnose
anything without re-running with extra prints. A run that produces a
single crash log line and nothing else is the same shape of failure:
the artifact wasn't observable. Sparse logging is a known failure
mode, not a stylistic preference.

## Required log points

The runtime gives you `rt.debug(msg, data)`, `rt.info(msg, data)`,
`rt.warn(msg, data)`, `rt.error(msg, data)`, plus `rt.status()` for
operator-visible step status, `rt.progress()` for batch progress, and
`rt.event()` for structured events. Every artifact MUST emit:

| Point | Level | What goes in `data` |
|---|---|---|
| Trigger entry | `info` | Kind of event, key fields (sender, channel, subject, webhook name, cron tick), run id is auto-attached |
| Config loaded | `debug` | Which override sources merged (defaults vs `bindings.json` vs run input.config) — useful when operator-edited bindings cause unexpected behaviour |
| Pre-flight checks (in-artifact) | `info` per check, `error` on fail | Each pre-flight gate the artifact does itself: contact exists, credential assignment and binding ready, threshold valid, sample event shape matches expected |
| Each `**IF**` branch entry | `debug` | Which branch fired and the condition value |
| Before every `rt.ask_*` / `rt.await` | `info` | Who's being asked (target kind + id), smoke key, schema name, timeout — so a hang is immediately diagnosable |
| Resume entry | `info` | Which `__rt.step` resumed, which event type matched, branch chosen |
| Before every external side effect | `info` | Service, action, idempotency key (Stripe charge, IMAP append, SMTP send, webhook POST, file write outside app-data-dir) |
| After every external side effect | `info` (success) or `error` (failure) | Result reference (charge id, message id, status code) |
| Degraded paths | `warn` | Timeouts, retries, low-confidence escalations, fallbacks fired |
| Hard failure | `error` | `{ caughtFrom, inputContext, attemptedTarget }` — enough to reconstruct the failure |
| Final `rt.result` | `info` | Outcome category + counts (items processed, branches taken, side-effects fired) |

## Helper-script logging

`**RUN HELPER**` helpers can't call `rt.log` directly (they're
separate processes). Two routes:

1. **Capture stderr/stdout into `rt.log`.** When the artifact spawns
   a helper, pipe its stderr line-by-line into `rt.info` (or `warn`
   if the line is tagged `[warn]` / `[error]`). Helpers `echo >&2
   "[info] step=fetch_candidates cutoff=$cutoff query=$query"` and
   the artifact relays.

2. **Structured JSON over stderr.** Helpers emit
   `echo >&2 '{"level":"info","message":"fetched 4 candidates","data":{"cutoff":"..."}}'`
   and the artifact parses each line and calls `rt.log(parsed.level,
   parsed.message, parsed.data)`.

Pick one per flow; document it in `compilation-notes.md`.

## Operator-tunable log level

Expose `defaultConfig.logLevel` (default `"info"`) so the operator
can crank up to `"debug"` for a noisy run without recompiling. The
runtime doesn't gate by level itself — your artifact reads
`config.logLevel` and skips `rt.debug` calls when level is `"info"`
or above. Pattern:

```js
const SHOULD_DEBUG = ["debug"].includes(config.logLevel);
if (SHOULD_DEBUG) await rt.debug("classified as support", { item, confidence });
```

For batch flows with high per-iteration log volume (the `batch-report` reference flow),
add a `logEvery` config knob: log first + last + every Nth item by
default, but log every iteration when level is `debug`. Always log
warns and errors regardless of level.
