---
name: ui-cron
description: "The Scheduled Jobs page (/cron): ordinary scheduled jobs and short current-chat timers, with create, edit, run now and delete; timer rows show callback progress and stay read-only. Load when the operator asks what is scheduled, wants a job changed or run now, or asks about a timer."
tags: [scheduled, scheduled-jobs, schedule, cron, recurring, timer, timers, callback, run-now, run-history, past-runs, flow-triggers, failure-notice, not-delivered, create, edit, delete]
parent: ui-manage
metadata:
  easy:
    emoji: "\U0001F551"
disable-model-invocation: true
---

# Scheduled Jobs (/cron)

Ordinary jobs that run themselves on a schedule, such as a daily summary, weekly cleanup or hourly check, share this list with short timers created for a specific chat. The page lists when each will run. It lets the operator create, edit, run now and delete ordinary jobs. Searching the list is the search box in its header row. Talk about "things that run on a schedule", not cron expressions, unless the operator goes technical.

Opening a job (its row, or the `/cron/<jobId>` route) shows its **run history** -- past fires with their outcome; the `/cron/<jobId>/<runTs>` route links straight to one specific run. Use these when the operator asks "did last night's job run" or "what happened on that run" -- point them at the exact run rather than the whole list.

**When a task breaks, its owner is told without asking.** A **Scheduled task** notice appears in the chat the task is bound to, else the agent's main chat: "Daily summary did not finish", "... ran out of time at its 600s limit" or "... could not deliver its result", with "3 failures since it last worked." when it keeps failing. It does not come on every failed run, and "Daily summary is working again" follows once it recovers. It never quotes what the run produced, so open the run here to see why. Two rows look worse than they are: a run that started hours late after downtime drops its message on purpose and reads **not-delivered**, with no notice; and a run cut short by a restart reads "cron: job execution aborted before it finished", which nobody cancelled. The `cron-scheduling` skill has the rules, and how to turn the notice off.

**Project scope.** The page follows the persisted scope in the global project dropdown. Choosing **All projects** there broadens jobs, run history and the read-only Flow triggers panel to the whole instance. A legacy `/cron?scope=all` link seeds that global selection once and remains the form used by the status corner's instance-wide Scheduled counter. Creating or changing project-owned schedules requires a concrete project; global mode disables those writes with the appropriate project-choice reason.

## Current-chat timers

A timer row is a quick reminder, poll or callback created from one chat. Its **timer completed/max** badge shows how many callbacks have fired. It survives a restart and removes itself after its final callback, with at most ten callbacks. Timer rows cannot be edited or cloned on this page; their run history and delete action remain available. The `timer` tool creates one for the current chat, lists that chat's pending timers and cancels one early; deleting the row here does the same thing from the operator's side. Use an ordinary Scheduled Job for an absolute date, a cron-style schedule, a longer workflow or a different session.

## Acting on this page

The `oc_cron` tool is the ordinary schedule surface, the `timer` tool creates, lists and cancels short callbacks for the current chat, and the `cron-scheduling` skill has the syntax and common patterns. The agent owns this surface end to end: create a job, change its schedule, run it now or remove it, and the page reflects the change. Prefer translating the operator's intent ("every Monday at 9") into the schedule rather than making them write it. The editor's schedule tabs are Times, Cron, Interval and One-shot. Times holds rule rows, each with its own weekday toggles and its own list of times (add or remove times in a row, and rows themselves), under one timezone for the job; "Mondays at 14:00 and 16:00, Thursdays at 13:00 and 20:00" is two rows of one job. The row in the list reads the same way ("Mon 14:00 and 16:00; Thu 13:00 and 20:00"), and editing or cloning a job keeps its rules. When the operator wants other days at other times, add a rule to the job they have rather than a second job.

Deleting or pausing a task stops future runs -- treat it as a change worth confirming first, the same as any destructive edit.

If what the operator describes is more than "run this on a timer" -- it branches, calls services, or has several steps -- it may belong as a flow rather than a scheduled job. The `flow-router` skill is where that goes; steer them there instead of forcing it into cron.

## Flow triggers panel

A flow can also fire on a schedule (a cron-kind trigger declared inside the flow), so this page shows a read-only **Flow triggers** panel listing the active ones in the same project scope -- everything that runs on a timer in one place. These rows are **not** editable here: each links into the Flows Library with that flow expanded; enabling, disabling, or test-firing a flow trigger happens on the Flows page. If an operator asks why their flow is firing but isn't in the scheduled-tasks list, this panel is the answer -- point them at it, then send any changes to the Flows page.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Provider settings](/admin/providers)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Flows -- `/manage/flows`
- Dashboard (everything running now and the last 24 hours) -- `/dashboard`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `cron-scheduling` skill -- schedule syntax, patterns, and the `oc_cron` tool's actions.
- The `nano-misc` skill -- the current-chat timer callback contract and when to use the `timer` tool.
- The `flow-router` skill -- when the work is too shaped for a plain schedule.
