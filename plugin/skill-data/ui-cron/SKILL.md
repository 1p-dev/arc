---
name: ui-cron
description: "The Scheduled Jobs page (/cron): recurring jobs that fire on a schedule -- create, edit, run now, delete. The assistant manages these with the oc_cron tool; load cron-scheduling for the schedule syntax and patterns."
parent: ui-manage
metadata:
  openclaw:
    emoji: "\U0001F551"
disable-model-invocation: true
---

# Scheduled Jobs (/cron)

Recurring jobs that run themselves on a schedule -- a daily summary, a weekly
cleanup, an hourly check. The page lists each job with its schedule and lets the
operator create, edit, run-now, and delete. Talk to the operator about "things
that run on a schedule", not cron expressions, unless they go technical.

## Acting on this page

The schedule surface is the `oc_cron` tool -- load `cron-scheduling` for the
schedule syntax and the common patterns. The agent owns this surface end to end:
you can create a job, change its schedule, run it now, and remove it, and the
page reflects the change. Prefer translating the operator's intent ("every
Monday at 9") into the schedule yourself rather than making them write it.

Deleting or disabling a job stops future runs -- treat it as a change worth
confirming first, the same as any destructive edit.

## Deep material

- `cron-scheduling` -- schedule syntax, patterns, and the `oc_cron` actions.
