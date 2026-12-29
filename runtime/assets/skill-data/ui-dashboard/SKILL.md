---
name: ui-dashboard
description: "The Dashboard (/dashboard): the Board (what needs attention, active agents, the last 7 days, and work in Next, Working, Checking and Done today) and Running (status cards, health warnings, running work and the last 24 hours). Load when the operator asks what is on the board, what is running, what ran or failed today, or what a column, bar or dot means."
tags: [dashboard, home, board, kanban, checking, running, active, completed, failed, history, progress, bar, jobs, flows, scheduled, tasks, agents, queued, stop, status, kind, filter, automations, background, ran, live-work, needs-attention, system-resources, cpu, memory-usage, memory-sleep, fix-with-assistant, show-more]
parent: ui-assistant
metadata:
  player-one:
    emoji: "\U0001F3E0"
disable-model-invocation: true
---

# Dashboard (/dashboard)

The operator's overview, in tabs they can add, rename or remove. **Board:** what needs attention, active agents, moves and completions of the last 7 days, and four columns. Next: not begun, or a paused job. Working: begun, with waiting work below. Checking: waiting for a run, a report or a review. Done today: completed since midnight. Scheduled tasks are not on it. **Running:** status cards, health warnings, then running work and the last 24 hours. It is the single answer to "what is my instance doing on its own right now, and what just finished or failed". Talk to the operator about "the things running for you", not the subsystems underneath.

The status cards, each figure a link to the page behind it:

- **Current project** (or **All projects**, with a line on what that scope covers, when it is chosen): the project's name and description with its agent, space and automation counts; it opens the project.
- **Live work**: **Agents** at work (opens Active Agents), **Jobs** running, and **Commands** as running over queued.
- **Needs attention**: **Work** waiting on the operator or needing attention (opens the list filtered to Active), and **Accounts** whose sign-in has lapsed (opens Accounts).
- **System resources**: **CPU**, **Memory** and an overall **State**; it opens System resources.

Warning cards appear only when there is something to say: a provider account signed out (opens Accounts), Engram switched off, in a safety cooldown, safety-locked or unreachable (opens Engram), and Memory sleep, which says in plain words why each Space needs attention (a held-back unsafe note with its choices, an unconfirmed run paused until a deadline, or a failure) and offers **Fix with assistant** (not on a phone), **Resume** for a paused Space, and **Show N affected spaces**, each space linking to its Memory space with **Resume** and **Run now** (or **Re-enable & run** after a permanent fault).

The list follows the persisted scope in the sidebar's project row; **All projects** broadens it to the whole instance.

## Reading the list

Every row is the same: what it is (an agent's avatar, or a job, flow or scheduled-task tile), a line of detail with a status, a bar (or, for running work with no total, a pulsing dot), how long, and when.

- **Running now** lists agents at work, jobs, flows and scheduled tasks. Anything waiting on the operator is first, amber ("Needs you" or "Needs attention"); a paused job is grey; turns queued for a free slot are last, a grey hatch reading "Waiting to start".
- **Last 24 hours** lists the jobs, flows and scheduled tasks that finished, newest first, with how each ended; the first ten show and **Show N more** reveals the rest. Agent turns are not listed there. A schedule that ran more than once is one row whose bar has a segment per run, red where a run failed.

What a bar or dot means, from what its source reports:

- A job: tasks done over tasks planned. The plan can grow while the job runs, so the bar can step back.
- A scheduled task: time so far against how long its previous run took. Past that, the bar is striped and says "Longer than last time".
- An agent at work, a running flow (whose path branches) or a scheduled task on its first run: there is no total, so there is no bar. A pulsing blue dot beside the status says it is busy. The detail is the agent's latest line or the flow's current step, and a flow also says how many steps are done. "No message to show" means Arc has no readable message from that chat to quote.
- In the last 24 hours, a failed or stopped bar ends where the work stopped.

Two dropdowns filter the list, and both live in the URL so a link can open it filtered: **Status** (All, Active, Completed, Failed; Failed holds what was stopped too) and **Kind** (Agents, Jobs, Flows, Scheduled). `/dashboard?status=failed` and `/dashboard?status=active&kind=job` open Running with that filter, while the Dashboard has that tab.

The operator can see the list, so lead with what it does not show at a glance: why something failed, what a waiting one is waiting on, what is armed but has not fired yet.

## Acting routes to the source

The list itself only stops two things: an agent's run (the stop button on its row) and a job (it asks first, and a stopped job can be resumed). Everything else is acted on through its own surface:

- **Jobs** (background multi-agent work) -- the `ui-jobs` skill; the `job_list`, `job_status`, `job_cancel` and `job_resume` tools. Cancelling a job pauses it rather than destroying it, and `job_resume` brings its runs, tasks and workers back, so never tell the operator a cancelled job has to be recreated.
- **Scheduled tasks** (things on a timer) -- the `ui-cron` skill; the `oc_cron` tool.
- **Flows** (Flowdown automations) -- the `flow-router` skill.
- **Agents at work** -- the `ui-active-agents` skill.
- **Starting something new, or explaining the difference** -- the `work-router` skill explains how the kinds of automation differ (a one-off background job, a recurring scheduled task, a multi-step flow) and decides which one a request should be.

The Memory sleep card's **Fix with assistant** opens this panel with the affected spaces, why each needs attention (held-back notes, unconfirmed pause deadline or fault), and a request to use the `heal-engram` skill.

## When nothing is running

An empty list is not a dead end: nothing is automated yet, and that is the cue to help. Ask the operator what they would like to happen on its own (a recurring report, something triggered by an event, a long piece of work in the background), then set it up with the `work-router` skill.

## Related places

Common destinations from here, shown to the operator as a readable label (`[Jobs](/jobs)`), never a bare path -- or use the `page.navigate` panel command when they ask to be taken there:

- All jobs -- `/jobs`
- Scheduled tasks -- `/cron`
- Flows (library and runs) -- `/manage/flows`
- Active agents -- `/manage/active-agents/by-project`

The `web-ui-pages` skill is the authority for any route not listed here. The old Active page (`/automations`) was retired into this list; its links redirect here.
