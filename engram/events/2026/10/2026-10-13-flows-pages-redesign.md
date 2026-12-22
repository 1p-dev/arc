> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Flows pages redesign: a flow list that answers "is it healthy", a page per flow, runs in the dashboard's rows

Date: 2026-10-13. Surface: `/manage/flows` and its sub-routes (`ui/src/pages/FlowRuns.tsx`, `ui/src/pages/FlowDetail.tsx`, `ui/src/pages/FlowRunDetail.tsx`, `ui/src/pages/flows/`). Ruling: an internal plan.

## The ask

The operator asked for the Scheduled pages to be redesigned in the new style "and rethought a bit", both the list and an item's own page, then "same for the flows page". The style is the Dashboard's (2026-10-13): no borders, soft opaque fills and shadows, quiet type, nothing that moves while idle, filters as dropdowns rather than tabs or chips (B70).

## What an operator needs, and what the old pages made hard

1. Which flows exist, what starts them, when they last ran and how it went. The Library listed flows with trigger chips by type ("cron", "event") and a build badge, but no run history at all: to see whether a flow worked you went to the Runs tab and searched.
2. Which flows need them: failing, waiting for an answer, not yet accepted, unreadable. None of this was summarised; "needs build" was the only signal, and off flows hid behind a "View N disabled" toggle.
3. How to open one, see its runs, run it or edit it. A flow had no page of its own: its detail was an accordion row, so it could not be linked, and its runs were only reachable by searching the Runs tab.

## Patterns taken from established products

- GitHub Actions: a workflow list that leads with the latest run's status icon; a page per workflow listing its runs, with Run workflow (an inputs form for `workflow_dispatch`) and a menu holding Disable workflow and View workflow file.
- Inngest: a function list with triggers and a recent failure signal; a function page with an overview (recent runs, failures), Runs, and Invoke.
- n8n and Zapier: an on/off state per workflow in the list; executions per workflow with status filters.
- Temporal: a run page that leads with a summary (status, start, end, duration), then the event history.

## The structure

### `/manage/flows` (Library, the default tab)

One list, one row per flow, grouped by what the operator should do: **Needs attention** (failing, waiting for a reply, unreadable, trigger errors, declared triggers not set up), **Running now**, **Ready**, **Not accepted yet** and **Off** (has triggers, none on). Not accepted is a stage, not an alarm: the first live look at dev-host found 38 of 44 flows without an accepted build, which buried the 2 failing ones when they shared Needs attention, so it has a group of its own (a flow that is also failing still sits in Needs attention, for the failure). Each group is a quiet label row with its counts, as the Dashboard's list does; nothing is hidden behind a toggle.

Each row: a status glyph, the name and description, what starts it in words ("Every day at 09:00 · next in 3h", "When an email arrives", "Started by hand"), and a "Last runs" cell: the latest outcome and when, over a bar with one segment per recent run (the Dashboard's repeating-schedule bar), or the moving bar while it runs. Actions: Run, Edit and a menu (open, runs, show in Files, turn triggers on or off), the same list on right-click. The row opens the flow's page.

Two dropdowns filter it, Status and Trigger, each option with its count, both in the URL. Disable all triggers moves from a loud red button into the list's menu, with the same confirmation and scope rules.

### `/manage/flows/flow/<workspaceId>/<flowName>` (new: a flow's own page)

A back button, tabs (Overview, Runs, Definition, Projects) and Run, Edit and a menu in the sticky row; the flow's name, description, shape and location below.

- **Overview**: notices for what needs the operator (unreadable, not accepted, waiting for a reply, trigger errors); four summary tiles (last run, recent runs with their outcome bar, next run or what starts it, build and acceptance); Triggers (on or off, test fire, last and next fire, provider, errors); Build and acceptance (the accepted build, when, its acceptance cases with links to their test runs, the inputs it asks for); the latest runs.
- **Runs**: every run of this flow in the Dashboard's rows, with a Status dropdown and Show more.
- **Definition**: the steps (with WAIT, ASK OPERATOR and the flows, skills and jobs they call), Lint (`flowdown.lint`, pass 1, deterministic) and Requires (`flowdown.checkCapabilities`), and the file, with Edit.
- **Projects**: the existing project membership tab.

Old links land: `/manage/flows/library?flow=<name>&ws=<id>` (the Scheduled page and step references use it) and `/manage/flows?flow=&ws=` redirect to the flow's page.

### `/manage/flows/runs` and `/manage/flows/<runId>`

Runs is the Dashboard's `RunTable` and `RunRow`, a Status dropdown and Show more instead of page numbers; a live row's stop button asks before cancelling. A run's page leads with a summary (status, started, duration, what started it, the step in hand, a waiting question), then the visualiser and the rail as before, stacked on a phone. Its back button returns to the flow's page.

## Data (UI only, existing RPCs)

`flowdown.listFlows`, `flow.builds.list` (the first `built` row per flow is the authority, matching `getLatestSuccessfulFlowBuild`), `flow.runs.list` with `order: "active-order"` (live runs first, then the newest), and `flow.runtime.asks.list` for open, in-conversation and thinking asks, of which the human ones mean a run waits for a person. Acceptance test runs (`triggeredBy.kind === "validation"`) are labelled and left out of a flow's health.

## Not covered, needs a decision or a runtime change

- There is no flow delete anywhere (no RPC). The flow's menu opens its folder in Files, where it can be deleted.
- A counted progress bar for flows needs `flow.runtime.setProgress` projected onto the run row (dashboard note of the same day).

## Gotchas found while building

- `flow.builds.list` orders rows by accepted revision across every flow, so a capped read (500) can miss a flow with few revisions on a busy instance. The list asks for `status: "built"` and only says "Not accepted yet" when the read came back under its cap (or the flow's own page read it); otherwise a missing build is unknown, not absent.
- The runs read is the newest 300 (live first), so a flow with no runs in it says "No recent runs", not "No runs yet". Its own page reads its runs directly.
- `RowActionsDropdown` passes `onClick` to a disabled item; a browser never fires it (`pointer-events: none`), jsdom does. Guard destructive actions in their own handler.
- jsdom needs `vi.stubGlobal("PointerEvent", MouseEvent)` before a Radix menu opens on `pointerDown`.
- `<output>` has the implicit role `status`: a location probe built from it collides with `getByRole("status")`.
- The shared run table (`components/dashboard/RunTable.tsx`, `run-table-grid.ts`) went borderless with opaque fills on 2026-10-13 at this page's request, so the Flows tables use it unchanged.

## Verification

Typecheck clean; vitest `flow-model`, `flow-library-project-scope`, `flow-detail-page`, `flow-run-detail-page`, `flows-all-projects-scope`, `flow-entry-point-prompt`, `old-colours`, `dashboard-nav-section`, `nav-active-route`, `header-search-pages`, `project-routes` pass. Screenshots on dev-host (read-only) at 1440 and 390, light and dark: the list, a flow's overview, definition and runs, a run, and the Runs tab.

## Current retrieval

- [Scheduled and Flows pages](../../../concepts/projects/scheduled-and-flow-pages.md)
