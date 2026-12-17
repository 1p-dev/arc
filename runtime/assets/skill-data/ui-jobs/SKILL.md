---
name: ui-jobs
description: "The Jobs area (/jobs and a job's detail): background multi-agent work where a coordinator plans, dispatches workers and reports back, with a job's Team, Tasks, Plan, Files, Messages and Activity tabs. Load when the operator asks about a job's progress, why it stalled, or wants to start, stop or resume one."
tags: [jobs, job, background, multi-agent, coordinator, workers, team, tasks, plan, files, messages, activity, follow, stop, resume, close, archive, stalled, needs-input, paused, job-list, inspect, add-existing, projects-tab]
parent: ui-assistant
metadata:
  player-one:
    emoji: "\U0001F9F0"
disable-model-invocation: true
---

# Jobs (/jobs)

Background work that runs itself: a coordinator plans the work, dispatches worker agents, and reports back, without the operator babysitting it. The page says as much under its title, and searching the list is the search box in its header row. The list page shows every job with its state; opening one shows its **Team** (the workers and their sessions), **Tasks**, **Plan**, **Files** (the shared job workspace), **Messages**, **Activity** and **Projects**. The coordinator's chat is named after the job and each worker's chat after its task, which is how they read in the sidebar and in the face row of the chat that started the job. On the Tasks board the third column is **Finished**, holding done, failed, dropped and cancelled tasks with each card carrying its own outcome badge, so a task that failed does not sit under a heading claiming it worked. Talk to the operator about "background work" and "the team working on it", not orchestration internals.

**Project scope.** The list follows the persisted scope in the global project dropdown. Choosing **All projects** there broadens every view, count, search and empty state to the whole instance. Each view is a route of its own -- `/jobs/view/active`, `/jobs/view/needs-input`, `/jobs/view/paused`, `/jobs/view/completed`, `/jobs/view/failed`, `/jobs/view/cancelled`, `/jobs/view/archived`, with `/jobs` as All -- so each tab has its own history entry and Back returns to the previous view. A legacy `?scope=all` link seeds global scope once; the status corner's instance-wide Jobs counter uses `/jobs/view/active?scope=all`. The older `/jobs?view=<key>` links still work and redirect to the path form. The page has no New button: an agent starts a job from a chat, and the job joins that chat's project and uses the project's default Workspace unless the agent names another registered Workspace it has `manage` access to. Which project a Job belongs to is set on its **Projects** tab, or with the `projects` skill. In a project with no Jobs the empty state offers **Add existing...** alone (under **All projects** it offers **Choose a project** instead): a list over the page of every Job in every project, each with the project it is in. It shows the newest 1,000 and searches the rest. A Job is in one project, so adding one moves it here: the page asks first, naming the projects the Jobs leave, and the message after offers **Undo**, which moves them back. The project stays selected.

The job's own actions menu carries **Stop**, **Resume** and **Close** beside Archive and Delete, each offered only where it will be accepted: a live job can be stopped or closed, a stopped or parked one resumed, and a job waiting on an operator answer offers no Resume. Stop confirms first and says it is reversible, and a Stop pressed here names the operator in what the workers receive and on the cancelled card in the chat. Delete refuses a job that still has an active run, naming the run to cancel first.

On the **Tasks** board, a run that has not started yet carries **Start** in its header. When the runtime refuses the start, its reason shows in an error notice and the run stays as it was, so Start can be pressed again.

## Acting on this area

- **Start a job.** The `work-router` skill decides whether a request is a quick answer, a scheduled task, or a job; when it is a job, the `job_create` tool starts one, with the full brief in `description` (that is what the coordinator is given to work from). Create first rather than searching for an earlier one: an open job with the same name is refused and named, with its id, its status and how to follow it up, and a finished one only means the new job takes the next numbered name. Frame it for the operator as "I'll set a team on this and report back".
- **Follow / manage one.** The `job_list` and `job_status` tools report what is running and how far along (`job_list` answers a page, active jobs first, takes keywords, a status and an offset, and says when the list was truncated); `job_cancel` starts cancelling a job and returns before the work has stopped, so confirm with `job_status` before reporting it stopped; `job_close` marks one done, and `job_resume` re-arms a parked job so the orchestrator picks it up again; the `worker_list` tool shows who is on it. The page updates live as the job progresses, so what you report and what the operator sees stay in step.
- `job_resume` works on any job, including a cancelled one: cancelling pauses work rather than destroying it, so resuming brings back the runs, tasks and workers with their sessions and workspace intact. It does not dispatch anything itself; the orchestrator's own sweep starts the coordinator within about half a minute, so tell the operator "picking it back up" rather than reporting it as already running. The one exception is a job waiting on the operator, which needs `job_provide_input`. Resuming or answering from here also makes this chat where the job reports back, so tell the operator its questions and its result arrive in this conversation from now on.
- **A job that looks frozen may be waiting for model capacity, not stuck.** When every configured provider is rate-limited, auto-resume is held: `job_status` reports `waitingOnProviderUntil` with the reset time, and no resume attempts are spent. Say when it comes back and that it resumes itself. This is the one case where the board looks idle and the right advice is to do nothing.
- The operator can see the board, so lead with what it does not show: why a job stalled, what a worker is blocked on, what a task is waiting for.

## The boundary (partial coverage)

The work itself runs autonomously once started -- you kick it off and keep the operator informed, but you do not do the workers' work from here, and a job that needs the operator's input surfaces that on its own. Reading and inspecting are fully supported; the doing is the team's.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Accounts](/admin/accounts)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Dashboard (everything running now and the last 24 hours) -- `/dashboard`
- Scheduled jobs -- `/cron`
- Agents -- `/agents`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `work-router` skill -- deciding when a request should become a job at all (versus an answer, a scheduled task, or a flow).
- The `job-coordinator` skill -- how a coordinator plans, dispatches, and closes a job, for explaining what is happening inside one.
