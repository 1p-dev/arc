---
name: ui-cron
description: "The Scheduled Jobs page (/cron): recurring jobs that fire on a schedule -- create, edit, run now, delete. The oc_cron tool manages these; the cron-scheduling skill has the schedule syntax and patterns; the flow-router skill takes over when the work is too shaped for a plain schedule."
parent: ui-manage
metadata:
  openclaw:
    emoji: "\U0001F551"
disable-model-invocation: true
---

# Scheduled Jobs (/cron)

Recurring jobs that run themselves on a schedule -- a daily summary, a weekly cleanup, an hourly check. The page lists each job with its schedule and lets the operator create, edit, run-now, and delete. Talk to the operator about "things that run on a schedule", not cron expressions, unless they go technical.

Opening a job (its row, or the `/cron/<jobId>` route) shows its **run history** -- past fires with their outcome; the `/cron/<jobId>/<runTs>` route links straight to one specific run. Use these when the operator asks "did last night's job run" or "what happened on that run" -- point them at the exact run rather than the whole list.

## Acting on this page

The `oc_cron` tool is the schedule surface, and the `cron-scheduling` skill has the syntax and the common patterns. The agent owns this surface end to end: you can create a job, change its schedule, run it now, and remove it, and the page reflects the change. Prefer translating the operator's intent ("every Monday at 9") into the schedule yourself rather than making them write it.

Deleting or disabling a job stops future runs -- treat it as a change worth confirming first, the same as any destructive edit.

If what the operator describes is more than "run this on a timer" -- it branches, calls services, or has several steps -- it may belong as a flow rather than a scheduled job. The `flow-router` skill is where that goes; steer them there instead of forcing it into cron.

## Flow triggers panel

A flow can also fire on a schedule (a cron-kind trigger declared inside the flow), so this page shows a read-only **Flow triggers** panel listing the active ones -- everything that runs on a timer in one place. These rows are **not** editable here: each links into the Flows Library with that flow expanded, and enabling, disabling, or test-firing a flow trigger happens on the Flows page. If an operator asks why their flow is firing but isn't in the scheduled-tasks list, this panel is the answer -- point them at it, then send any changes to the Flows page.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Provider settings](/settings/providers)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Flows -- `/manage/flows`
- Automations -- `/automations`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `cron-scheduling` skill -- schedule syntax, patterns, and the `oc_cron` tool's actions.
- The `flow-router` skill -- when the work is too shaped for a plain schedule.
