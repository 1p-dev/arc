> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Dashboard: Running now and Last 24 hours replace the agent strip and the recent lists

Date: 2026-10-13. Surface: `/dashboard` (`ui/src/components/dashboard/`).

## What changed

The operator asked for a simpler dashboard: keep the status cards and the attention notices, remove the agent strip, Recent chats and the Active automation cards, and put two tables of plain rows in their place, mainly progress bars with some detail. A static demo came first (kept outside the repo); the operator then chose the build.

- `RunningNow.tsx`: agents at work, jobs, flows and scheduled tasks in one table. Work waiting on the operator leads, the turn queue trails. Stop on agent rows (aborts the run, no confirm, as on Active agents) and job rows (the job page's confirm text; resumable). Flows and scheduled tasks open their own pages to stop, because a flow cancel cannot be undone and cron has no stop call.
- `RecentRuns.tsx` with `hooks/useRecentRuns.ts`: jobs, flows and scheduled runs that finished in the last 24 hours. One page per source (job.list completed/failed/cancelled 20 each, flow.runs.list terminal 50, cron.runs 200), cut at the window. Refreshes on job and flow events, when the live set changes (cron is not on the event stream), and on a 60s poll.
- `RunTable.tsx`: the one row both tables draw; `run-rows.ts`: the pure model.
- `AgentRow`, `RecentChatsList`, `RecentJobsList` and the unused `RecentMessagesList` were deleted with their tests. The dashboard feed now uses the `active` tab, since history has its own hook.

## Revision: one list (operator, 2026-10-13)

After seeing the two tables the operator asked for one list, running work at the top. `RunList.tsx` replaces `RunningNow.tsx` and `RecentRuns.tsx`: one heading ("Running and recent"), one set of kind chips counting both groups, a "Failed only" chip that leaves only failed history, and two quiet group label rows inside the table ("Running now" with its running and queued counts, "Last 24 hours" with its outcome counts). The first ten finished rows show, then "Show N more". The time column reads elapsed for running rows and duration for finished ones; the when column is relative to start or finish, which the group label disambiguates.

## Revision: the Active page is retired, filters are dropdowns (operator, 2026-10-13, an internal plan)

"we can now get rid of the 'active' page - and add proper dropdowns with filters / selects for 'active / completed / failed' to the lists - not 'tabs'". The list's chip rows became two `Select`s, Status (All statuses, Active, Completed, Failed; Failed includes stopped) and Kind (All kinds, Agents, Jobs, Flows, Scheduled), each option with its count, both kept in the URL (`/dashboard?status=failed&kind=job`) so links can open the list filtered. The Active page went end to end: `AutomationsHub.tsx`, `AutomationCard.tsx`, `lib/automations-routes.ts` and their tests; its item in the Dashboard section (nav-tree), its page title (Layout), its search placeholder (header-search-pages) and the shell tests that pinned them. `/automations` and `/automations/<view>` redirect through `dashboardHrefForAutomationsView` (`components/dashboard/dashboard-links.ts`), and the status row's links that opened Active open `/dashboard?status=active`. The `ui-automations` platform skill became `ui-dashboard`, and web-ui-pages, ui-assistant-sitemap, ui-manage, ui-layout, ui-system, ui-cron, ui-jobs and player-one-ui name the dashboard instead. The orchestrator session (owner of the shell files) handed the shell edits to this change so they landed in one commit. `useAutomationsFeed` still takes the four tabs and pages, though only the dashboard's `active` read remains: simplifying it is a follow-up.

## Revision: warnings are cards in the status row (operator, 2026-10-13)

"put the alerts in cards that continue the top list, allow that list to flow over to a second row if needed". The provider sign-in, Engram coordinator and Memory sleep warnings were full-width banners under the status cards. They are now `DashboardAlertCard`s passed as children to `DashboardStatusRow`, so they sit in its grid after the five status cards and wrap onto the next row. The grid's columns are unchanged (its tests pin them); a warning card spans two columns from `sm` up, has the status cards' surface and height (`min-h-36`), shows severity as a left edge (`border-l-destructive` or `border-l-warning`) and in its icon, and its title is a stretched link when it has a destination. Memory sleep's affected spaces moved from an expanding section into a popover, because a card growing in the grid would stretch the whole row. Roles, labels and texts stayed, so the alert tests passed unchanged.

## Revision: no instance card, commands on one line (operator, 2026-10-13)

"remove the first card on the dashboard (the instance one) - and the live work one has the numbers out of line - the queued can just go as a / next to the first number". The branding card left `DashboardStatusRow`, so the row is the current project, Live work, Needs attention and System resources: two columns from `sm`, then four from `xl` (`minmax(0,1.35fr) minmax(15rem,1fr) minmax(9rem,1fr) minmax(12rem,1.2fr)`), and Resources no longer spans. Live work's Commands figure reads running then a muted "/ queued" on the same line, with "3 running, 2 queued" as its hover title and the link's name unchanged, so the three figures share a baseline. The Branding page's display-logo hint, the ui-site skill and the ui-branding-system concept no longer mention the card.

## Revision: All projects names the scope (operator, 2026-10-13)

"when on all projects, the dashboard first card should say only 'All projects' and a description of what that means". With Projects on and the scope on All projects, `DashboardStatusRow` draws `AllProjectsCard` in place of the current-project card: the sidebar's red globe and red "All projects" heading (a scope the operator chose reads strong), one line saying the page covers the whole instance, no counts and no link (`/project` has nothing to open in that scope). With Projects off the current-project card stays.

## Revision: no column headings on the dashboard list (operator, 2026-10-13)

"you can remove the name/progress/time/when headers can go and move 'Running now' in there instead". `RunTable`'s `columns` became optional and draws no heading row without it; `RunList` passes none, so the "Running now" group row heads the table (or "Last 24 hours" when the status filter hides the running group). The Flows and Scheduled tables, which import `RunTable` and `RUN_TABLE_GRID`, keep their headings by passing `columns`.

## Operator rulings (2026-10-13)

- Commands (exec processes) are not rows; they stay inside their agent's row and the Live work card.
- A schedule that ran more than once in the window is one row with a segment per run.
- No agent turns in history: history is jobs, flows and schedules only. Running now lists active sessions, not individual turns.
- The status row was kept exactly as it was, links included.

## How the bars get their numbers

`AutomationCard` now carries `sourceId`, `cancelled` and `progress` facts (`lib/automations.ts`); `run-rows.ts` decides the bar:

- Counted: a job's `counts.tasksDone / counts.tasks` (already on `job.list`). The total can grow while the coordinator plans, so the bar can step back.
- Timed: a running scheduled task's elapsed time against `state.lastDurationMs` from `cron.list`; past it the bar is a still hatch reading "Longer than usual".
- Sweep: no total. Agents (label is the last line of the streaming reply) and flows ("N steps done" from `run.steps`, label `currentStep`).
- Waiting (amber, frozen at its count or a still hatch), paused (grey), queued (grey hatch, place in the turn queue).
- History: done is a full green bar; failed and stopped end where the work stopped when a count exists.

Agent sessions whose keys contain `:cron:`, `:flowdown:` or `:subagent:job-`, and internal passthrough callers, are not listed as agents, because their own rows already show that work.

## Follow-ups not done

- Flows have a real progress API, `flow.runtime.setProgress({ completed, total, label })`, but it is stored only as a `runtime_progress_updated` event, not on the run row. Projecting the latest value onto `flow_runs` would give flows a counted bar without an events read per row.
- Agents could get a counted bar from the session `todo` list (`pending`, `in_progress`, `completed`, `failed`) if `sessions.active` carried its counts.
- Not checked live: a fresh headless profile reaches only the sign-in page on the local Vite.

## Tests

`ui/src/test/dashboard-run-rows.test.ts` (model), `dashboard-running-now.test.tsx` (render, filters, scope, stop, remote badge), a scoped-history case in `automations-project-scope.test.tsx`; `a2a-remote-badge-surfaces` now names `RunTable.tsx`.

## Current retrieval

- [dashboard running and recent list](../../../concepts/projects/dashboard-run-list.md)
- [dashboard layout (partly superseded)](../../../concepts/projects/ui-dashboard-layout.md)
- an internal note
