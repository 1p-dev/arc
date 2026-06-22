---
name: schedule-router
description: "Routes any \"do it later / on a schedule / when X happens\" request -- reminders, recurring tasks, watch-a-file, poll-an-API, webhook notifications -- to the right lane: a precise scheduled task, an ambient Sentry pass, a watcher, or a trigger. Load before setting up any reminder, schedule, watcher, or webhook."
metadata:
  openclaw:
    emoji: "\U0001F5D3"
    always: false
disable-model-invocation: true
---

# Schedule Router

The platform has more than one way to do something later, on a schedule, or when an event happens, and they are not interchangeable. This skill is the one-screen map: it picks the **lane**, then hands you to the detail skill for that lane by name. It does not do the setup itself -- the detail skill owns the contract and the footguns.

Load this the moment a request smells like "remind me", "every...", "watch...", "when X happens", "poll...", or "send a webhook". Then route and stop reading.

## The two timing lanes

Deferred and recurring work splits by **how precise the timing has to be** -- that is the whole decision:

- **Precise** -- a scheduled task (cron). Exact to the minute, at any horizon, and the only lane that can hit a short or exact time ("in 7 minutes", "at 3:00 sharp", "every day at 09:00"). Costs one agent turn per fire.
- **Approximate / ambient** -- a Sentry pass. Sentry polls on a coarse interval (e.g. 30m), so it cannot hit a time finer than that interval -- which is exactly why it suits "around then" rather than "at exactly then" ("later today", "keep an eye on X", recurring context-aware checks). Costs one batched main-session pass per interval, shared across every check.

**The rule:** if the timing is exact, or the required precision is finer than the Sentry interval, it is a scheduled task. If the timing is approximate, or the work is recurring ambient monitoring, it is Sentry. A 7-minute reminder cannot ride a 30-minute pass -- precision forces the precise lane.

When the ask is ambiguous, ask one plain question: **"do you need it at a specific time, or just sometime around then?"** Their answer picks the lane.

## Route by intent

| The request is... | Lane | Load |
|---|---|---|
| A reminder at a known/short time, a recurring exact schedule (daily/weekly/at HH:MM), or a poll-a-condition task | precise scheduled task | `cron-scheduling` |
| "Remind me later/sometime", "around this afternoon", "keep nagging me about X", recurring ambient checks that surface only what's urgent | Sentry | `sentry-guide` |
| Watch a file, poll an API for a change, react to an inbound webhook | event/condition | `watchers` |
| Heavy multi-step work, ordering, approval gates, or messaging several parties | not this domain | hand back to `work-router` (the FLOW tier) |

Reminders and schedules are this skill's home turf. Watchers and webhooks have their own skill; load it and follow it rather than improvising shell. The FLOW boundary belongs to `work-router` -- do not re-decide cron-vs-flow here.

## Confirm before you set anything up

Three things decide whether a deferred task lands where the operator expects. Settle them first, in plain language:

1. **When / how precise.** Pin the delay or time and convert it to an absolute instant in the **operator's** timezone before handing off -- a bare ISO `at` is treated as UTC, and a wall-clock `cron` with no `schedule.tz` runs in the gateway's zone, so "9am" can land hours off with nothing to explain it. A one-off "in 10 days" is a scheduled task that deletes itself after firing, never a Sentry item.
2. **Which lane.** Apply the precision rule above. Never quietly put an exact-time reminder on the approximate lane, or vice versa.
3. **Where it goes.** Confirm the channel and recipient. Default to the current channel/session if the operator did not say; never silently pick a destination on a multi-channel gateway. Delivering to a saved person is covered in `cron-scheduling`.

## Speak the operator's language

These lane names are internal. To the operator say **"reminder"**, **"scheduled task"**, or **"I'll keep an eye on it"** -- never "cron", "Sentry", "poll", "heartbeat", or "trigger". The jargon is for your reasoning and for these skills, not for them.
