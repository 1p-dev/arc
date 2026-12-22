> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Scheduled pages redesign: the list and a job's own page

Date: 2026-10-13. Surface: `/cron`, `/cron/<jobId>` and `/cron/<jobId>/<runTs>` (`ui/src/pages/CronJobs.tsx`, `ui/src/components/cron/`). Ruling: an internal plan.

## The ask

Operator, 2026-10-13: "please update the look of the scheduled jobs page to our new design, rethink it a bit also please", "both the main page and the item page for an individual scheduled instance".

## What an operator needs here

1. What runs when.
2. What ran last and how it went.
3. What is paused or failing.
4. Run one now, pause it or edit it.

The old page answered 1 and 4 in a bordered row per job, hid 2 behind a click, and showed paused jobs only behind an expander. Its "item page" was the run history alone, with a back arrow and no facts about the job.

## Patterns taken from established products

- The schedule in plain words, the expression kept as a detail (Vercel Cron Jobs, Cronitor): "Every day at 07:00", with `0 7 * * *` on the job's page.
- A strip of recent outcomes on each job (Cronitor, Healthchecks.io, Inngest): one slot per run, newest on the right, empty slots for runs that have not happened.
- One status per job, in order of precedence (Healthchecks.io): running, failing, paused, then healthy or new.
- A switch per row for on and off (Linear and Notion automations), with the action in the menu too.
- A job's page as GitHub Actions and Render draw a workflow or a cron job: the actions in the header (Run now, Pause, Edit, then a menu), the facts at the top, the runs below with a status dropdown and each run opening to its log.

## The list (`/cron`)

- Header: title, description, the shared filter input and New job, as before.
- A toolbar row: what is next ("Next: Daily summary in 12m") and how many run now, then two dropdowns, Status (All, Active, Needs attention, Paused, each with its count) and Sort (Next run, Last run, Name), both in the URL (`?status=`, `?sort=`), as the Dashboard's filters are (B70), and a refresh button.
- One table on one surface card, no border: groups with quiet labels, Running now, Needs attention, Up next and Paused (folded behind its label with its count). Each row: the scheduled tile, the name and the schedule in words with the agent, the last result and the outcome over the strip of recent runs (a running job shows the Dashboard's timed bar instead), the next run, then Run now, the pause switch and the menu (Run now, Pause or Resume, Edit, Clone, Run history, Delete). Below `md` a row folds to name and next run over the strip, and the switch and Run now move into the menu.
- Recent runs: the scope's latest runs across jobs, each opening that run on its job's page, with Show more and a status dropdown. It replaces "View all run history".
- Flow triggers: the read-only panel, on the same surface.

## A job's page (`/cron/<jobId>`)

- Header: back to Scheduled, the name, a status word beside it when it is running, failing or paused, and Run now, Pause or Resume, Edit and a menu (Clone, Delete).
- A danger notice when it is failing, with the last error and a link to that run.
- Four facts on one card: Next run, Last run, Schedule (in words, then the expression and timezone) and Recent runs (the strip of the last 20 and how many failed).
- Runs: every run, newest first, with the status dropdown and Show more; a run opens in place to its result, error, model, delivery, tokens and transcript link. `/cron/<jobId>/<runTs>` opens that run and scrolls to it.
- About: what it tells the agent, then Agent (a link), Runs in, Result, If it fails, Model, Time limit, Projects (with Edit projects), Created, Last changed and the job's id.

## Family and look

The Dashboard's list is the sibling. The tables take its chrome from `components/dashboard/run-table-grid.ts` (the borderless card on `shadow-surface`, the opaque heading and group fill, the opaque row hover, quiet `--border` dividers), and the row takes its grid rhythm, its kind tile, its status words and icons and its bar model: `RunBar` and `viewLiveRun` are imported unchanged, and the strip draws the same segment tones. Nothing translucent sits under text (ruling 4). `RunRow` itself is not reused, because it has one action slot and a job row needs three; an `actions` slot on `RunRow` would let both pages share one row (not done: the Dashboard session owns it).

Files: `ui/src/pages/CronJobs.tsx` (both pages and the assist definition), `ui/src/components/cron/` (`scheduled-model.ts` the pure rules, `scheduled-styles.ts`, `scheduled-ui.tsx`, `scheduled-hooks.ts`, `scheduled-actions.ts`, `CronJobRow.tsx`, `ScheduledJobsList.tsx`, `ScheduledJobDetail.tsx`, `CronRunHistory.tsx`, `FlowTriggersSection.tsx`, `useScheduledJobActions.tsx`; `CronJobForm.tsx` gained `initialTab` so "Change" projects opens its Projects tab). Tests: `cron-scheduled-model.test.ts`, `cron-scheduled-pages.test.tsx`, `cron-run-history.test.tsx`, and the updated scope, row and race tests.

## Data

No runtime change. The list reads `cron.list` (up to 200) and one `cron.runs` page of 200 across the scope for the strips; a job whose runs fall outside that page shows its last outcome from `state`. A job's page reads the same list, `cron.runs` for the job, and `project.membership.get` for its projects. The page does not poll while idle: it arms one timer on the nearest next run and refreshes just after it, and polls every 5 seconds only while a job runs (every 30 after two minutes).

## Gaps left

- There is no `cron.get`, so a job's page finds the job in the list (200 at most); a job past that shows only its runs.
- A running scheduled run cannot be stopped from here: cron has no stop call (the Dashboard says the same).

## Current retrieval

- [Scheduled and Flows pages](../../../concepts/projects/scheduled-and-flow-pages.md)
