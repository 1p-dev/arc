---
name: ui-cron
description: "The Scheduled Jobs page (/cron): ordinary scheduled jobs plus short current-chat timers. Create, edit, run now or delete ordinary jobs; timer rows show callback progress and stay read-only. The oc_cron and timer tools manage them; the cron-scheduling skill has full schedule semantics."
parent: ui-manage
metadata:
  openclaw:
    emoji: "\U0001F551"
disable-model-invocation: true
---

# Scheduled Jobs (/cron)

Ordinary jobs that run themselves on a schedule, such as a daily summary, weekly cleanup or hourly check, share this list with short timers created for a specific chat. The page lists when each will run. It lets the operator create, edit, run now and delete ordinary jobs. Searching the list is the top bar's box; the page has no search field of its own. Talk about "things that run on a schedule", not cron expressions, unless the operator goes technical.

Opening a job (its row, or the `/cron/<jobId>` route) shows its **run history** -- past fires with their outcome; the `/cron/<jobId>/<runTs>` route links straight to one specific run. Use these when the operator asks "did last night's job run" or "what happened on that run" -- point them at the exact run rather than the whole list.

**Project scope.** The page starts with the project selected in the global header. Its first shell row holds the submenu and an unchecked **All projects** switch on the right. The icon, title and description render immediately below, followed by search, filters, counts and content. Switching the scope on adds `scope=all` and broadens jobs, run history and the read-only Flow triggers panel. Preserve it in deep links; global header counters use `/cron?scope=all`.

## Current-chat timers

A timer row is a quick reminder, poll or callback created from one chat. Its **timer completed/max** badge shows how many callbacks have fired. It survives a restart and removes itself after its final callback, with at most ten callbacks. Timer rows cannot be edited or cloned on this page; their run history and delete action remain available. The `timer` tool creates one for the current chat, lists that chat's pending timers and cancels one early; deleting the row here does the same thing from the operator's side. Use an ordinary Scheduled Job for an absolute date, a cron-style schedule, a longer workflow or a different session.

## Acting on this page

The `oc_cron` tool is the ordinary schedule surface, the `timer` tool creates, lists and cancels short callbacks for the current chat, and the `cron-scheduling` skill has the syntax and common patterns. The agent owns this surface end to end: create a job, change its schedule, run it now or remove it, and the page reflects the change. Prefer translating the operator's intent ("every Monday at 9") into the schedule rather than making them write it.

Deleting or disabling a job stops future runs -- treat it as a change worth confirming first, the same as any destructive edit.

If what the operator describes is more than "run this on a timer" -- it branches, calls services, or has several steps -- it may belong as a flow rather than a scheduled job. The `flow-router` skill is where that goes; steer them there instead of forcing it into cron.

## Flow triggers panel

A flow can also fire on a schedule (a cron-kind trigger declared inside the flow), so this page shows a read-only **Flow triggers** panel listing the active ones in the same project scope -- everything that runs on a timer in one place. These rows are **not** editable here: each links into the Flows Library with that flow expanded and preserves `scope=all` when active; enabling, disabling, or test-firing a flow trigger happens on the Flows page. If an operator asks why their flow is firing but isn't in the scheduled-tasks list, this panel is the answer -- point them at it, then send any changes to the Flows page.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Provider settings](/admin/providers)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Flows -- `/manage/flows`
- Automations -- `/automations`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `cron-scheduling` skill -- schedule syntax, patterns, and the `oc_cron` tool's actions.
- The `nano-misc` skill -- the current-chat timer callback contract and when to use the `timer` tool.
- The `flow-router` skill -- when the work is too shaped for a plain schedule.
