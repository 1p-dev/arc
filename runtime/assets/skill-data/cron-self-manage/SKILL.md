---
name: cron-self-manage
parent: cron-scheduling
description: "How a recurring scheduled task manages ITSELF from inside its own run: keep a durable attempt counter across fires, change its own cadence at a phase boundary, and stop on success or budget by deleting (or disabling) itself. The cron worker loads this as it runs a self-managing job (pointed at it by the scheduled-task prompt). Covers the oc_cron self-actions attempt / reset-attempts / reschedule-self / delete-self and the durable attemptCount surfaced in status/list."
metadata:
  player-one:
    emoji: "🔁"
    always: false
tier: deferred
disable-model-invocation: true
---

# Cron self-management

You are running inside a scheduled task. These `oc_cron` actions let the job manage **itself** -- each resolves the calling job from your run's session key, so you pass **no** job id. They error if called outside a cron run.

The counter is **real job state**, not something you tally from the conversation: an isolated run starts with an empty transcript every fire, so you cannot self-count from history. That is the whole point of `attempt`.

## The actions

- **`attempt`** -- increment this job's durable counter and return `{attemptCount}`. Pass `{max}` to also get `{exhausted: attemptCount >= max}`. Call it **first** each fire and branch on the result. The count persists across runs and shows in `status`/`list`.
- **`reset-attempts`** -- zero the counter (start a fresh budget, e.g. once the condition recovered).
- **`reschedule-self`** -- change THIS job's own cadence. Pass exactly one of `{every}` (a duration `"30s"`/`"5m"`/`"1h"`/`"1d"`, or a number of ms), `{at}` (an ISO instant), `{cron}` (an expression, optional `{tz}`), or `{rules}` (clock-time rules such as `[{"days":["mon"],"times":["14:00","16:00"]}]`, optional `{tz}`; see `cron-scheduling`).
- **`delete-self`** -- remove this job. The terminal action: call it on success (stop spending) and when the budget is exhausted. It is **irreversible** -- the job is gone. If you might want to re-arm it later, use **`disable-self`** instead (it leaves the job in the list, disabled, re-enableable).

## The pattern

Each fire:
1. `attempt({max: N})` -> read `{attemptCount, exhausted}`.
2. Do the work.
3. **On success** -> `delete-self`, then stop. Don't keep firing once it's done.
4. **On failure:**
   - if `exhausted` -> `delete-self` (gave up after N tries).
   - else if you've crossed a phase boundary -> `reschedule-self` to the slower cadence, then end the turn quietly.
   - else -> just end the turn; the next fire retries on the current schedule.

## Graduated retries (fast then slow)

"Try 5 times every 30s, then 10 times every 1h, then give up" is a 15-attempt budget that changes cadence at fire 5:

- the job is created with `every: "30s"`;
- when `attemptCount === 5` -> `reschedule-self({ every: "1h" })`;
- when `exhausted` at `max: 15` -> `delete-self`.

A cadence change takes effect from **this run's completion**, not mid-run, and the new `every` grid starts ~now (it does not preserve the old offset).

## Loading this skill

An isolated cron run loads no skills on its own. The scheduled-task prompt points you here, but to **guarantee** it for a self-managing job, open that job's own `payload.message` with `MANDATORY FIRST STEP: skills_load({ skills: ["cron-self-manage"] })`.

## Related

- `cron-scheduling` -- the job schema (schedule / payload / delivery / sessionTarget), the cost rules, and how `every` / `at` / `cron` map onto a real schedule.
- `watchers` -- the sibling self-action precedent (`disable-self`, and `watch-state` for change detection). A bounded-retry job is a cousin of a poll-watcher: same stateless-isolated-run problem, solved with durable state instead of transcript memory.
