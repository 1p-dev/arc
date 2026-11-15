---
name: ui-cron
description: "The Scheduled Jobs page (/cron) and a job's own page (/cron/<jobId>): ordinary scheduled jobs and short current-chat timers grouped Running now, Needs attention, Up next and Paused, each with its last result over a strip of recent runs and its next run; create, edit, clone, run now, pause and delete; a job's page has its facts, every run with its result and what it tells its agent. Timer rows show callback progress and cannot be edited or cloned. Load when the operator asks what is scheduled, what failed or is paused, wants a job changed, paused or run now, or asks about a timer."
tags: [scheduled, scheduled-jobs, schedule, cron, recurring, timer, timers, callback, run-now, pause, resume, needs-attention, failing, run-history, recent-runs, past-runs, flow-triggers, failure-notice, not-delivered, create, edit, clone, delete, new-job, template, delivery, announce, webhook-delivery, delivery-channel]
parent: ui-manage
metadata:
  player-one:
    emoji: "\U0001F551"
disable-model-invocation: true
---

# Scheduled Jobs (/cron)

Ordinary jobs that run themselves on a schedule, such as a daily summary, weekly cleanup or hourly check, share this list with short timers created for a specific chat. Talk about "things that run on a schedule", not cron expressions, unless the operator goes technical; the page does the same, writing a schedule in words ("Every day at 07:00", "Mon – Fri at 09:00") and keeping the expression for the job's own page.

**The list (`/cron`).** One table, grouped **Running now**, **Needs attention** (the last run failed, or several in a row did), **Up next** and **Paused**, which is folded behind its label with its count. Each row shows the job's name, its schedule in words and its agent, its last result ("Ran 2h ago · took 42s", or the error) with the outcome ("Done", "Failed 3 times in a row", "No runs yet") over a strip of its recent runs (one slot per run, newest on the right, green done, red failed, grey skipped), its next run ("in 12m" and the clock), then **Run now**, a **Pause** or **Resume** switch and a menu (Run now, Pause or Resume, Edit, Clone, Open, Delete; the same menu on a right-click). A running job shows a bar timed against its previous run instead of the strip. Above the table the toolbar names the job that runs next and how many run now, with a **Status** dropdown (All jobs, Active, Needs attention, Paused, each with its count) and a **Sort** dropdown (Next run, Last run, Name); both stay in the URL, so `/cron?status=attention` opens the list already narrowed. Searching the list is the search box in the page's header row. Below the table, **Recent runs** lists the latest runs across jobs, each opening that run on its job's page.

**A job's page (`/cron/<jobId>`).** Its header has the way back to Scheduled, the name with "Running", "Needs attention" or "Paused" beside it when that is so, and **Run now**, **Pause** or **Resume**, **Edit** and a menu (Clone, Edit projects, Delete). A failing job shows a red notice with the last error and a link to that run. Then four facts: **Next run**, **Last run**, **Schedule** (in words, with the expression and timezone under it) and **Recent runs** (the last 20 as a strip, and how many failed). **Runs** lists every run, newest first, with a status dropdown; a run opens in place to its result, error, model, delivery, tokens and a link to its chat transcript. **About** shows what the job tells its agent, then its agent (a link to the agent), where it runs, where its result goes, what happens when it fails, its model, its projects (Change opens the editor on its Projects tab), and when it was made and last changed, with its id. The `/cron/<jobId>/<runTs>` route opens that one run on the page and scrolls to it. Use these when the operator asks "did last night's job run" or "what happened on that run" -- point them at the exact run rather than the whole list.

**When a task breaks, its owner is told without asking.** A **Scheduled task** notice appears in the chat the task is bound to, else the agent's main chat: "Daily summary did not finish", "... ran out of time at its 600s limit" or "... could not deliver its result", with "3 failures since it last worked." when it keeps failing. It does not come on every failed run, and "Daily summary is working again" follows once it recovers. It never quotes what the run produced, so open the run here to see why. Two rows look worse than they are: a run that started hours late after downtime drops its message on purpose and reads **not-delivered**, with no notice; and a run cut short by a restart reads "cron: job execution aborted before it finished", which nobody cancelled. The `cron-scheduling` skill has the rules, and how to turn the notice off.

**Project scope.** The page follows the persisted scope chosen in the sidebar's project row. Choosing **All projects** there broadens jobs, run history and the read-only Flow triggers panel to the whole instance; a job outside the chosen project opens with a notice saying so. A legacy `/cron?scope=all` link seeds that global selection once and remains the form used by the status corner's instance-wide Scheduled counter. Creating or changing project-owned schedules requires a concrete project; global mode disables those writes with the appropriate project-choice reason.

## Current-chat timers

A timer row is a quick reminder, poll or callback created from one chat. Its **Timer completed/max** count shows how many callbacks have fired. It survives a restart and removes itself after its final callback, with at most ten callbacks. Timer rows cannot be edited or cloned on this page; running one now, pausing it, its page with its run history, and removing it remain available. The `timer` tool creates one for the current chat, lists that chat's pending timers and cancels one early; deleting the row here does the same thing from the operator's side. Use an ordinary Scheduled Job for an absolute date, a cron-style schedule, a longer workflow or a different session.

## Acting on this page

The `oc_cron` tool is the ordinary schedule surface, the `timer` tool creates, lists and cancels short callbacks for the current chat, and the `cron-scheduling` skill has the syntax and common patterns. The agent owns this surface end to end: create a job, change its schedule, run it now or remove it, and the page reflects the change. Prefer translating the operator's intent ("every Monday at 9") into the schedule rather than making them write it. The **New job** button opens the editor on **Start from a template** (a morning briefing, a periodic check and similar) with **Or start blank** below; Delivery is **No delivery**, **Announce (channel message)** or **Webhook (HTTP POST)**; an announce takes an optional **Channel** and an optional **To**, and with no channel the form says "Results are kept in this task's run history" (a template that announces starts that way). A task that names no destination is still created: its answers go to its own conversation when that can receive messages (a Telegram or WhatsApp chat), else they stay in its run history (the job page's **Result** row reads "Kept in its run history"); a channel that does not work is refused. The editor's schedule tabs are Times, Cron, Interval and One-shot. Times holds rule rows, each with its own weekday toggles and its own list of times (add or remove times in a row, and rows themselves), under one timezone for the job; "Mondays at 14:00 and 16:00, Thursdays at 13:00 and 20:00" is two rows of one job. The row in the list reads the same way ("Mon 14:00 and 16:00; Thu 13:00 and 20:00"), with the timezone after it only when it differs from the browser's, and editing or cloning a job keeps its rules. When the operator wants other days at other times, add a rule to the job they have rather than a second job.

Deleting or pausing a task stops future runs -- treat it as a change worth confirming first, the same as any destructive edit.

If what the operator describes is more than "run this on a timer" -- it branches, calls services, or has several steps -- it may belong as a flow rather than a scheduled job. The `flow-router` skill is where that goes; steer them there instead of forcing it into cron.

## Flow triggers panel

A flow can also fire on a schedule (a cron-kind trigger declared inside the flow), so this page shows a read-only **Flow triggers** panel listing the active ones in the same project scope -- everything that runs on a timer in one place. These rows are **not** editable here: each opens that flow's own page, and enabling, disabling or test-firing a flow trigger happens on that flow's own page there. If an operator asks why their flow is firing but isn't in the scheduled-tasks list, this panel is the answer -- point them at it, then send any changes to the Flows page.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Accounts](/admin/accounts)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Flows -- `/manage/flows`
- Dashboard (everything running now and the last 24 hours) -- `/dashboard`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `cron-scheduling` skill -- schedule syntax, patterns, and the `oc_cron` tool's actions.
- The `nano-misc` skill -- the current-chat timer callback contract and when to use the `timer` tool.
- The `flow-router` skill -- when the work is too shaped for a plain schedule.
