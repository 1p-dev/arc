---
name: cron-scheduling
description: "Rules and guardrails for creating and configuring cron jobs. Read this before using the cron tool or advising users on scheduled tasks."
metadata:
  openclaw:
    emoji: "⏰"
    always: false
disable-model-invocation: true
---

# Cron Scheduling

Read this whenever you create, edit, or advise on a scheduled task. It covers the parts of the `oc_cron` tool that bite: delivery, session targets, model pins, and how a run's outcome is reported.

This is the **CRON tier** in `work-router`: one agent runs one self-contained prompt on a schedule, at low overhead, with no compile lifecycle. If the recurring work needs ordering, state across steps, approvals, branching, or multi-party steps -- or it runs often enough that building the logic once is cheaper than re-running an agent every time -- it is a flow, not a scheduled task. See `work-router` for the boundary.

**Call it a "scheduled task" when talking to users, never "cron".** "Cron" / "cron job" is fine in your own reasoning and throughout this skill, but it is internal jargon to an operator -- say "scheduled task" or "schedule".

## Delivery modes

| Mode | What happens | When to use |
|------|-------------|-------------|
| `none` | Agent runs, no output is sent anywhere | Health checks, state updates, main-session nudges |
| `announce` | Agent output is delivered to a messaging channel | Briefings, reports, digests -- anything the user should see |
| `webhook` | Agent output is POSTed to a URL | External integrations, pipelines |

## `announce` needs an explicit channel on multi-channel gateways

When `announce` cannot resolve a single destination -- the gateway has more than one outbound channel and `delivery.channel` is unset, or `channel: "last"` is used on a session with no previous channel -- the agent turn still runs, but the run is marked **`error`** with `errorKind: "delivery-target"`: it produced output with nowhere valid to send it. The error message reads like:

> "Channel is required when multiple channels are configured"

What to do:

1. Set `delivery.channel` explicitly for any `announce` job (e.g. `"discord"`, `"telegram"`, `"slack"`) unless the gateway has exactly one channel.
2. If the user does not say which channel, check what is configured (gateway status) or ask.
3. `"last"` is only safe when a single channel is configured or the bound session has a known previous channel.
4. If a missing target should be tolerated rather than fail the run, set `delivery.bestEffort: true`.

```json
{ "delivery": { "mode": "announce", "channel": "discord", "to": "general" } }
```

## Session targets

| Target | Typical payload | What it does |
|--------|-----------------|--------------|
| `isolated` | `agentTurn` | Fresh session each run, no conversation carry-over. Produces output to deliver (briefings, reports). **Default.** |
| `main` | `systemEvent` | Injects a nudge / state update into the main agent session; acts on the next heartbeat (or immediately, per `wakeMode`). |
| `main` | `agentTurn` | Agent responds in the main session. Can interrupt the user mid-conversation -- use sparingly. |
| `current` | `agentTurn` | Binds to the chat the task was created in (resolved to that session at creation time). |
| `session:<id>` | `agentTurn` | A persistent named session reused across runs, so context carries between runs (unlike `isolated`). |

- `systemEvent` only pairs with `main`. Do not combine it with `isolated`/`current`/`session:<id>`.
- For output you want delivered, use `isolated` + `agentTurn` + `announce`.

## Delivery + session target combinations

| Session target | Delivery mode | Result |
|---------------|--------------|--------|
| `isolated` | `announce` | Runs in isolation, result delivered to channel. Standard pattern. |
| `isolated` | `none` | Runs but output goes nowhere. Useful only if the agent writes to a workspace or external system. |
| `main` | `announce` | Runs in main session AND delivers to channel. Usually redundant. |
| `main` | `none` | Runs in main session. Output visible only in chat. |

## Pinning a model (and clearing the pin)

An `agentTurn` payload can pin a specific model via `payload.model` (and a thinking level via `payload.thinking`). With no pin, the run uses the gateway/agent default -- which is what you want for most maintenance tasks.

**Pin only when the task genuinely needs a specific model.** A pin freezes the model id into the job. When that exact id is later retired or renamed, the run silently falls back at execution time -- the job keeps "working" but on the wrong model, and nothing surfaces the stale pin. If you don't have a reason to pin, leave `model` unset so the task tracks the default. (`payload.fallbacks` -- an ordered list of backup models -- overrides the agent/global fallback chain for this one job and carries the same staleness caveat.)

### Update is a merge -- omitting a field leaves it unchanged

`action="update"` applies the patch field by field: a field you omit is left as-is, a field you set is changed. To **clear** the model or thinking pin, pass an explicit `null` (it is the unset sentinel for these two fields):

```jsonc
// Clears the model pin so the task tracks the gateway/agent default again
{ "action": "update", "id": "…", "patch": { "payload": { "model": null } } }
```

`thinking` clears the same way (`"thinking": null`). For the other `agentTurn` fields, update can set or change but not unset; to drop those, recreate the job.

## How run status and delivery status are reported

These are **two independent axes**, both persisted to the job state and to each run-log row:

- **Run status** (`ok` / `error` / `skipped`) -- did the agent turn produce a result.
- **Delivery status** (`delivered` / `not-delivered` / `unknown` / `not-requested`) -- did that output reach its target.

A run whose agent succeeded but whose message did not land is `status: "ok"` + `deliveryStatus: "not-delivered"` -- a delivery miss does not fail the generation, and `deliveryError` carries the detail. The one exception is a delivery-**target** failure (the output had nowhere valid to go -- see the `announce` rule above): that is `status: "error"` with `errorKind: "delivery-target"`, because there was no destination at all. Use this distinction when reading run history (`oc_cron action:"runs"`, which filters by `status` and `deliveryStatus`) before telling a user a task "failed".

## Failure alerts

`failureAlert` sends a notification after N consecutive run errors (`after`), throttled by `cooldownMs`. Its `channel` / `to` / `mode` / `accountId` can target an ops channel distinct from the job's normal delivery -- alerts to ops, results to the user. (`delivery.failureDestination` is the per-job equivalent for routing just the alert.) Best-effort jobs (`delivery.bestEffort: true`) do not raise failure alerts.

## One-shot tasks and reminders

For a single timed action, use schedule kind `"at"` with `deleteAfterRun: true` so the job removes itself after firing (the **One-shot reminder** preset does this). For a `main` + `systemEvent` reminder, `contextMessages` (1-10) folds that many recent chat messages into the reminder text, so a later "remind me about the thing" still makes sense out of context.

## External content safety

`payload.allowUnsafeExternalContent` runs the task prompt without the untrusted-content security wrapper. Leave it off for ordinary tasks -- it exists for trusted hook pipelines, not general reminders, and enabling it on a job that ingests external text opens a prompt-injection path.

## Wake vs scheduled task

`oc_cron action:"wake"` is **not** a job -- it sends a one-off nudge to the main agent, either `now` or at the `next-heartbeat`. Reach for it to prompt the agent immediately; use a scheduled job for anything recurring or future-dated.

## Presets

Starting points -- always validate delivery before saving:

- **Morning briefing**, **Nightly report**, **Weekly digest** default to `announce` -- ensure `delivery.channel` is set.
- **Periodic health check** and **One-shot reminder** default to `none` delivery -- no channel needed.

## Before saving

1. Schedule is valid: future datetime for `at`, interval > 0 for `every`, a valid expression for `cron`.
2. `announce`: `delivery.channel` is set (or the gateway has one channel, or `bestEffort` is on).
3. `webhook`: `delivery.to` is a valid http(s) URL.
4. `systemEvent` is paired with `sessionTarget: "main"`.
5. Removing a model/thinking pin: pass an explicit `payload.model: null` (or `payload.thinking: null`) -- omitting the field leaves it unchanged.
