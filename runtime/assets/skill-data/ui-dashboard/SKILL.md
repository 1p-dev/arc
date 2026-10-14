---
name: ui-dashboard
description: "The Dashboard (/dashboard): status cards, health warnings and one list of work, running now on top and the last 24 hours below, each row a progress bar. Load when the operator asks what is running, what ran or failed today, or what a bar means."
tags: [dashboard, home, running, active, completed, failed, history, progress, bar, jobs, flows, scheduled, tasks, agents, queued, stop, status, kind, filter, automations, background, ran]
parent: ui-assistant
metadata:
  player-one:
    emoji: "\U0001F3E0"
disable-model-invocation: true
---

# Dashboard (/dashboard)

The operator's overview. Status cards across the top (the current project, or **All projects** with a line on what that scope covers when it is chosen; live work; what needs attention; system resources), then any health warnings as cards in the same row, then one list of work: what is running now at the top, then what finished in the last 24 hours. It is the single answer to "what is my instance doing on its own right now, and what just finished or failed". Talk to the operator about "the things running for you", not the subsystems underneath.

The list follows the persisted scope in the sidebar's project row; **All projects** broadens it to the whole instance.

## Reading the list

Every row is the same: what it is (an agent's avatar, or a job, flow or scheduled-task tile), its bar with a line of detail and a status, how long, and when.

- **Running now** lists agents at work, jobs, flows and scheduled tasks. Anything waiting on the operator is first, amber; turns queued for a free slot are last, a grey hatch.
- **Last 24 hours** lists the jobs, flows and scheduled tasks that finished, newest first, with how each ended. Agent turns are not listed there. A schedule that ran more than once is one row whose bar has a segment per run, red where a run failed.

What a bar means, from what its source reports:

- A job: tasks done over tasks planned. The plan can grow while the job runs, so the bar can step back.
- A scheduled task: time so far against how long its previous run took. Past that, the bar is striped and says "Longer than usual".
- An agent, or a flow (whose path branches): no total exists, so the bar moves and the detail names the current step; a flow also says how many steps are done.
- In the last 24 hours, a failed or stopped bar ends where the work stopped.

Two dropdowns filter the list, and both live in the URL so a link can open it filtered: **Status** (All, Active, Completed, Failed; Failed holds what was stopped too) and **Kind** (Agents, Jobs, Flows, Scheduled). `/dashboard?status=failed` opens the failures; `/dashboard?status=active&kind=job` the running jobs.

The operator can see the list, so lead with what it does not show at a glance: why something failed, what a waiting one is waiting on, what is armed but has not fired yet.

## Acting routes to the source

The list itself only stops two things: an agent's run (the stop button on its row) and a job (it asks first, and a stopped job can be resumed). Everything else is acted on through its own surface:

- **Jobs** (background multi-agent work) -- the `ui-jobs` skill; the `job_list`, `job_status`, `job_cancel` and `job_resume` tools. Cancelling a job pauses it rather than destroying it, and `job_resume` brings its runs, tasks and workers back, so never tell the operator a cancelled job has to be recreated.
- **Scheduled tasks** (things on a timer) -- the `ui-cron` skill; the `oc_cron` tool.
- **Flows** (Flowdown automations) -- the `flow-router` skill.
- **Agents at work** -- the `ui-active-agents` skill.
- **Starting something new, or explaining the difference** -- the `work-router` skill explains how the kinds of automation differ (a one-off background job, a recurring scheduled task, a multi-step flow) and decides which one a request should be.

The Memory sleep warning can open this panel with the affected spaces and a request to use the `heal-engram` skill.

## When nothing is running

An empty list is not a dead end: nothing is automated yet, and that is the cue to help. Ask the operator what they would like to happen on its own (a recurring report, something triggered by an event, a long piece of work in the background), then set it up with the `work-router` skill.

## Related places

Common destinations from here, shown to the operator as a readable label (`[Jobs](/jobs)`), never a bare path -- or use the `page.navigate` panel command when they ask to be taken there:

- All jobs -- `/jobs`
- Scheduled tasks -- `/cron`
- Flows (library and runs) -- `/manage/flows`
- Active agents -- `/manage/active-agents/by-project`

The `web-ui-pages` skill is the authority for any route not listed here. The old Active page (`/automations`) was retired into this list; its links redirect here.
