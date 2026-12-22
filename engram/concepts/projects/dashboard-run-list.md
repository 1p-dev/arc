---
created: 2026-10-19
updated: 2026-10-19
---

# Dashboard: one "Running and recent" list

`/dashboard` (`ui/src/components/dashboard/`) is the operator's overview of background work: a status row, then one list of what is running and what finished in the last 24 hours. It was rebuilt on 2026-10-13 from an agent strip, Recent chats and Active automation cards, and it retired the separate Active page (ruling B70 in an internal plan put Dashboard in the sidebar as a link and a section). The older start-page and status-row notes in [[ui-dashboard-layout]] are historical for everything below. Platform skill: `ui-dashboard` (formerly `ui-automations`). Dated evidence: [the 2026-10-13 record](../../events/2026/10/2026-10-13-dashboard-running-and-history-tables.md).

## The list

- `RunList.tsx` (one heading, "Running and recent") draws `RunTable.tsx` rows; `run-rows.ts` is the pure model; `RunTable` and `run-table-grid.ts` give the borderless card on `shadow-surface`, opaque heading, group fill and row hover, and quiet `--border` dividers. The same table family is reused by the Scheduled and Flows pages ([[scheduled-and-flow-pages]]).
- Two quiet group label rows inside the table: "Running now" (its running and queued counts) and "Last 24 hours" (its outcome counts). `RunTable` takes optional `columns` and draws no heading row without them, so the group row heads the table; the Flows and Scheduled tables keep their headings by passing `columns`. Work waiting on the operator leads the running group and the turn queue trails it. The first ten finished rows show, then "Show N more". The time column reads elapsed for running rows and duration for finished ones; the when column is relative to start or finish.
- **Filters are two dropdowns, not tabs or chips:** Status (All statuses, Active, Completed, Failed, where Failed includes stopped) and Kind (All kinds, Agents, Jobs, Flows, Scheduled), each option with its count, both kept in the URL (`/dashboard?status=failed&kind=job`) so a link can open the list filtered. `/automations` and `/automations/<view>` redirect through `dashboardHrefForAutomationsView` (`components/dashboard/dashboard-links.ts`), and the status row's links that opened Active open `/dashboard?status=active`.
- History data (`hooks/useRecentRuns.ts`): jobs (`job.list` completed, failed, cancelled, 20 each), flows (`flow.runs.list` terminal, 50) and scheduled runs (`cron.runs`, 200), cut at the 24-hour window. It refreshes on job and flow events, when the live set changes (cron is not on the event stream) and on a 60 s poll.
- Stop: on an agent row it aborts the run with no confirm (as on the Active Agents page, [[active-agents-page]]); on a job row it uses the job page's confirm text (resumable). Flows and scheduled tasks open their own pages to stop, because a flow cancel cannot be undone and cron has no stop call.

## Operator rulings

- Commands (exec processes) are not rows; they stay inside their agent's row and the Live work card.
- A schedule that ran more than once in the window is one row with a segment per run.
- No agent turns in history: history is jobs, flows and schedules only. Running now lists active sessions, not individual turns. Agent sessions whose keys contain `:cron:`, `:flowdown:` or `:subagent:job-`, and internal passthrough callers, are not listed as agents, because their own rows already show that work.

## How a bar gets its number (`run-rows.ts`)

- **Counted:** a job's `counts.tasksDone / counts.tasks` (already on `job.list`); the total can grow while the coordinator plans, so the bar can step back.
- **Timed:** a running scheduled task's elapsed time against `state.lastDurationMs` from `cron.list`; past it the bar is a still hatch reading "Longer than usual".
- **Sweep, no total:** agents (the label is the last line of the streaming reply) and flows ("N steps done" from `run.steps`, label `currentStep`).
- **Waiting** (amber, frozen at its count or a still hatch), **paused** (grey), **queued** (grey hatch, place in the turn queue).
- **History:** done is a full green bar; failed and stopped end where the work stopped when a count exists.
- `AutomationCard` carries `sourceId`, `cancelled` and `progress` facts (`lib/automations.ts`). Follow-ups not done: flows have a real progress API, `flow.runtime.setProgress({ completed, total, label })`, but it is stored only as a `runtime_progress_updated` event, not on the run row, so projecting the latest value onto `flow_runs` would give flows a counted bar without an events read per row; agents could get a counted bar from the session `todo` list if `sessions.active` carried its counts; `useAutomationsFeed` still takes four tabs although only the dashboard's `active` read remains.

## The status row (as of 2026-10-13)

The row is the current project, Live work, Needs attention and System resources: two columns from `sm`, four from `xl` (`minmax(0,1.35fr) minmax(15rem,1fr) minmax(9rem,1fr) minmax(12rem,1.2fr)`). The branding card is gone, and with the Branding page's colour settings removed (B66) nothing on the dashboard states branding. Live work's Commands figure reads running then a muted "/ queued" on one line, with "3 running, 2 queued" as its hover title. With Projects on and the scope on All projects, `AllProjectsCard` replaces the current-project card: the red globe and "All projects", one line saying the page covers the whole instance, no counts and no link. Warnings (provider sign-in, Engram coordinator, Memory sleep) are `DashboardAlertCard`s passed as children to `DashboardStatusRow`: they continue the card grid and wrap to a second row, span two columns from `sm`, share the status cards' surface and `min-h-36`, show severity as a left edge (`border-l-destructive` or `border-l-warning`) and in the icon, and their title is a stretched link when there is a destination. Memory sleep's affected spaces are a popover, because a card growing in the grid would stretch the row. The "Commands" field contract in [[ui-dashboard-layout]] still holds.

## Related

- an internal note (what the live rows and Active Agents cards print), an internal note, [[ui-density-and-page-conventions]], [[automations-runtime]].
