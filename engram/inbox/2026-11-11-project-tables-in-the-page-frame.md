# The project page's tables open like the Projects tab: a section header, the shared search, a segmented filter, bulk controls in the card

**Date:** 2026-11-11. **Asked for by the operator** from the Memory Spaces tab of a project: "all these tables have bad headers", then "workspaces tab too". It follows the Projects tab redesign of the same day ([record](2026-11-11-projects-tab-in-the-page-frame.md)).

## What was wrong

Every table on the project page opened with `ProjectKnowledgeStickyHeader`: a `sticky top-[45px]` block on `bg-background/95` with a backdrop blur. Inside `PageShell` that painted a tinted band over the page wash, and it stuck under the page's own menu. The band held a `text-xs` grey sentence with no heading, then "N selected", Select loaded, Clear selected and "7 results", then an old `Input` with a magnifier and a Select dropdown for All, In project and Available. The panel also hung out of the page's gutters (`-mr-6`, with `pr-6` on the strip, the band and the rows to put the content back), so the right edge was never the page's.

## What it is now

- **Section, no band.** Each table is a `section` named by its `h2`, in the page's flow, inside the gutters. `ProjectKnowledgeStickyHeader.tsx` is deleted. The `-mr-6` and the `pr-6` that compensated for it are gone, as are `pl-6 pr-12` on the Fold Sources empty states.
- **Header**: the shared `SectionHeader` with `SectionCount`, and `SECTION_LIST_CLASS` for the card, which the agent page lane (`4fac37cd1b`) generalised from the Projects tab while this was being built; this work uses theirs. The heading, a short count beside it, one line under it. Copy per table is in `pages/projects/project-connections-copy.ts`: "Agents in this project", "Shared Memory Spaces this project can use", "Workspaces this project can use", "Fold Sources this project can search" and, under it, "Fold Sources you have added". The automations tables and contact lists (`ProjectMembershipEditor` in `ProjectDashboard.tsx`) read "Jobs in this project" and so on, with "3 of 45 assigned" as the Projects tab counts.
- **Toolbar** (`pages/projects/ProjectListToolbar.tsx`): the shell's `ShellSearchField`, then the filter as `SegmentedFilter` (`components/SegmentedFilter.tsx`, the Skills tab's track) in place of the dropdown: All, In project, Available. Agents, Memory Spaces, Workspaces and the connectable Fold Sources have it; the automations tables have only search (kept to a list past 20) because they never had a filter; the added Fold Sources have search and the Add Fold Source button.
- **The list is the Projects tab's card** (`ENTITY_PROJECTS_CARD_CLASS`), rows divided by hairlines, symmetrical padding.
- **Bulk controls are the card's first row** (`ProjectSelectionControls.tsx`), a row of fixed height. Select loaded is always in it. When something is ticked it also says how many, offers Clear selected, and shows Add selected and Remove selected at the far end (Move selected here for jobs and scheduled tasks). The in-list tinted "Select loaded" checkbox row of the automations tables is gone with it.

## Why the bulk controls are in the card and not in the search row

The first version put them at the end of the toolbar. It looked right with nothing ticked, but ticking one row grew the group, which wrapped under the search on a 1440 window with the sidebar pinned (the content is about 1056px, the search and filter take about 500, the group about 540). The list moved down 40px under the pointer, so the next press landed on the wrong row. A row that already exists changes its words and moves nothing. On a phone the actions still wrap onto a second line inside that row on the first tick, which grows the row once.

## The count is the list as shown

`context_connections.inspect` returns one `total`, for the filter and the search it was asked with, and rows a project stopped getting from above are folded into a line and subtracted from it in the UI. So the header count follows the view: "7 Memory Spaces", "3 Memory Spaces in project", "1 Memory Space matching "res"". A stable "N of M in project" would need the server to return both counts in one answer, with the removed rows already taken out. It was not built in the UI with two extra count queries because the removed-row subtraction cannot be made from a page of one row. No count shows while a read is out or after one failed, as the Projects tab does. **Superseded the same day:** the server now returns both counts and the header reads "3 of 7 in project" under every filter ([record](2026-11-11-project-tables-count-n-of-m.md)).

## Dropped, on purpose

- The clear (x) button on the two search boxes: the shared field has none (the Projects tab dropped it the same way); the browser's own clear on `type="search"` stays. The added Fold Sources search is named "Search added Fold Sources" so the two boxes on that tab have different names.
- The Workspaces line "Project access does not attach Fold; enable it from a Workspace's Knowledge tab only when its files need semantic search" and the Fold Sources line about another server needing its own key: each ran to two lines under a heading. The policy dialog still says "This does not attach Fold" when a Workspace is added, and the Fold form asks for the key.

## Left as it was

- The Skills panel under Resources has its own grey line and old search box. It never used the sticky band, so it was not part of this.
- The automations tables still scroll inside a `max-h` list with the infinite reveal; the page-owned scrolling rule is older than this work and moving it changes how more rows load.

## How it was checked

- `ui/src/test/project-context-headers.test.tsx` (new): per tab the heading, count, line, region, shared search, segmented filter, no dropdown, Select loaded alone then the count and the actions, the card's first row staying the same element, filter and search asking the server for exactly that list, the empty, loading and error states with no count, and the Fold Sources tab's two sections. `project-dashboard.test.tsx` has the same for the automations tables. The old pins on the sticky header, `-mr-6`, `pr-6` and the dropdown were replaced in `project-context-panel`, `project-knowledge-inheritance` and `fold-sources-panel`.
- jsdom proves none of the layout, so the tabs were drawn in headless Chrome from a throwaway page under `ui/dev-cards/` (not committed): the real sidebar and `ProjectDashboard` over a fake gateway, light and dark, 1440 and 390 wide, with and without a selection. That is how the wrapping first version was found. It was not checked against a live instance.
