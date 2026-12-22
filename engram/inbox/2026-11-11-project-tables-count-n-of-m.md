# The project page's table counts read "N of M in project" and do not move with the filter or the search

**Date:** 2026-11-11. **Asked for by the operator**, after the tables got their section headers ([record](2026-11-11-project-tables-in-the-page-frame.md)): the count should be the stable form the agent page's Projects tab uses ("3 of 45 assigned"), not a number that follows the view.

## What changed

- **Server.** `context_connections.inspect` returns `totals: { linked, all }` beside the existing `total`. `linked` is what the project has (the rows the `linked` filter lists, so its own, Global and from-above rows) and `all` is every row the kind offers. Both ignore the membership filter, the search, the limit and the cursor, so one response carries both. Both also leave out a row the project stopped getting from above (`from_project` with `fromProject.access` `none`), which the list folds into a removed line, Global rows that reach it included. `total` is unchanged and still counts the filtered view the cursor pages through, so the response only gained a field. `knowledgeTotals` in `runtime/src/context-connections/inheritance.ts` owns the rule, beside `knowledgeMembershipMatches`; the UI's `isRemovedInherited` is the same rule on the page's side.
- **UI.** `ConnectionPicker` in `ui/src/pages/projects/ProjectContextPanel.tsx` shows `SectionCount value={linked} total={all} label="in project"`, "3 of 7 in project", for Agents, Memory Spaces, Workspaces and the connectable Fold Sources. The added Fold Sources table keeps its own count (it is a different list, from `fold_sources.list`), and the automations tables already read "N of M assigned".
- **Deleted with it:** the UI's own subtraction of the removed rows (`removedRowCount`), `connectionCountText` and the `singular` names only it used.
- The `ui-projects` platform skill now says the count is stable.

## The count is held, not blanked, while the next view loads

A new filter or search is a new query key, so the list shows its loading state and `result.data` is empty for a moment. Reading the count from it would blank and return on every keystroke, which is not stable. The panel keeps the newest totals it has read (newest by `dataUpdatedAt`, so a view shown again from the query cache with older numbers does not take the count back after a change). It still shows nothing on the first read and after a failed one, as the Projects tab does: a failed view hides the count even when an earlier view gave one. The panel is keyed by kind and project, so a project switch starts from nothing.

## How it was checked

Runs on the build-host runner, scoped:

- Runtime: `inheritance.test.ts` has a test that the totals leave out a removed row, even a Global one, and ignore the filter; `platform-tests/unit/context-connections.test.ts` has one per kind (agents, Memory Spaces, Workspaces, Fold sources) that both totals hold across the filters, a search and a one-row page. With the other context-connections tests and the two one-owner tests that import the module, plus the plugin graph budget, 36 runtime and 53 platform tests passed. oxlint type-aware and oxfmt were clean on the changed runtime files, and `scripts/check-landing.sh` on the changed paths passed all four steps (lint, boundaries, the 53 runtime and 18 platform whole-tree tests).
- UI: `project-context-headers.test.tsx` pins "N of M in project" per tab, that it does not move under filter, search or an empty result, that it stays while the next view loads, that it is the newest read, that it comes from `totals` and not the loaded rows (12 of 210 over three rows), and that it goes when the next view fails. The panel and inheritance tests carry the paged case and the removed-line case. 208 tests across nine files, eslint and oxlint type-check were clean.
- Not checked against a live instance, and not drawn in a browser: the change is the words and the number in an existing header.
