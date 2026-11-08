---
name: schedule-router
tags: [schedule, reminder, remind, cron, timing, watcher, trigger, recurring, sentry, routing]
description: "Routes pure reminders, ambient condition checks, timing and event requests, plus work already classified as a scheduled task, to a precise schedule, a Sentry pass, a watcher or a trigger. For a routine, workflow, automation or recurring task that produces a deliverable or takes an action on each run, load work-router first to choose scheduled task versus flow."
metadata:
  player-one:
    emoji: "\U0001F5D3"
    always: false
    summary: "Router for timing and event requests: set a reminder, schedule something for an exact time or every day or week, 'remind me later', 'keep an eye on X', recurring ambient checks, watching a file, polling an API for a change and reacting to a webhook. Maps a request to its lane: `cron-scheduling` (exact time), `sentry-guide` (approximate), `watchers` (events), after settling time zone and where it is delivered. A recurring routine that produces a deliverable or takes an action each run goes to `work-router` first."
disable-model-invocation: true
---

# Schedule Router

The platform has more than one timing and event lane, and they are not interchangeable. This skill picks the lane, then hands you to the detail skill for that lane by name.

Load this directly for a pure reminder, an approximate ambient check, an already-classified scheduled task, a condition-only watcher or poll, or a webhook. If the request describes a routine, workflow, automation, or recurring work that produces a deliverable or takes an action on each run, load `work-router` first. It owns the scheduled-task-versus-flow decision.

## The two timing lanes

Once the execution shape is known to be timing-driven, choose between these lanes by the precision required:

- **Precise** -- a scheduled task (cron). Exact to the minute, at any horizon, and the only lane that can hit a short or exact time ("in 7 minutes", "at 3:00 sharp", "every day at 09:00"). Costs one agent turn per fire.
- **Approximate / ambient** -- a Sentry pass. Sentry polls on a coarse interval (e.g. 30m), so it cannot hit a time finer than that interval -- which is exactly why it suits "around then" rather than "at exactly then" ("later today", "keep an eye on X", recurring context-aware checks). Costs one batched main-session pass per interval, shared across every check.

**The rule:** if the timing is exact, or the required precision is finer than the Sentry interval, it is a scheduled task. If the timing is approximate, or the work is recurring ambient monitoring, it is Sentry. A 7-minute reminder cannot ride a 30-minute pass -- precision forces the precise lane.

When the ask is ambiguous, ask one plain question: **"do you need it at a specific time, or just sometime around then?"** Their answer picks the lane.

## Route by intent

| The request is... | Lane | Load |
|---|---|---|
| A routine or recurring task that produces a report, digest, file, message, or other deliverable, or takes an action on each run | execution shape undecided | `work-router` first |
| A pure reminder at a known/short time, or work already classified as one self-contained scheduled prompt | precise scheduled task | `cron-scheduling` |
| "Remind me later/sometime", "around this afternoon", "keep nagging me about X", recurring ambient checks that surface only what's urgent | Sentry | `sentry-guide` |
| Watch a file, poll an API for a change, react to an inbound webhook | event/condition | `watchers` |
| Heavy multi-step work, ordering, approval gates, or messaging several parties | not this domain | hand back to `work-router` (the FLOW tier) |

This router owns timing and event selection. `work-router` owns whether recurring work should be a scheduled task or a flow. Watchers and webhooks have their own skill; load it and follow it rather than improvising shell.

## Confirm before you set anything up

Three things decide whether a deferred task lands where the operator expects. Settle them first, in plain language:

1. **When / how precise.** Pin the delay or time and convert it to an absolute instant in the **operator's** timezone before handing off -- a bare ISO `at` is treated as UTC, and a wall-clock `cron` or `times` schedule with no `schedule.tz` runs in the runtime's zone, so "9am" can land hours off with nothing to explain it. A one-off "in 10 days" is a scheduled task that deletes itself after firing, never a Sentry item.
2. **Which lane.** Apply the precision rule above. Never quietly put an exact-time reminder on the approximate lane, or vice versa.
3. **Where it goes.** Confirm the channel and recipient. Default to the current channel/session if the operator did not say; never silently pick a destination on a multi-channel runtime. Delivering to a saved person is covered in `cron-scheduling`.

## Speak the operator's language

These lane names are internal. To the operator say **"reminder"**, **"scheduled task"**, or **"I'll keep an eye on it"** -- never "cron", "Sentry", "poll", "heartbeat", or "trigger". The jargon is for your reasoning and for these skills, not for them.
