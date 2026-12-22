# The Projects tab sits in its page's frame: a section header, the shared search, an assigned filter

**Date:** 2026-11-11. **Asked for by the operator** from a screenshot of an agent's Projects tab with 210 projects: "padding issues on the projects page of agents page" and "plus it needs a redesign, the header is weak and the saerch and stuff are old layout - fix it". Built by a lane agent in the worktree `agent-projects-tab`; the operator checks it in his local dev server.

## What was wrong

`EntityProjectsTab` (`ui/src/components/projects/EntityProjectsTab.tsx`) is one component for seven pages: the agent, Memory Space, Workspace, job, flow, scheduled task and contact list Projects tabs. Since `9ad08948bd` (2026-10-27) its note and search row were `sticky top-0` on `bg-background`.

- The agent page moved into `PageShell` on 2026-11-11, whose scroller wears the page wash (`.page-backdrop`). An opaque `bg-background` block inside the gutter covers the wash, so it showed as a light panel behind the header that stopped short of the page's edge. This is the "padding issue".
- `top-0` is the scroller's top, which the page's own sticky menu (43px, 86px with a submenu) already covers, so the stuck row sat under the menu. The component cannot know its host's header height: it is drawn in pages with one strip, two strips, a `Tabs` panel and a sheet.
- The header was one `text-xs` muted sentence. "210 results" sat beside the search and "210 assigned" at the far right, 16px out from the row badges inside the card. Every assigned row carried both a ticked box and an "Assigned" badge.
- Locked rows were dimmed with `opacity-75`, which ui-design forbids (grey with muted tokens).

## What it is now

- **No sticky row and no band.** The tab is a `section` in the page's flow: header, toolbar, list, each on the page's own paint. Only the page's menu stays on screen. This reverses the sticky half of the 2026-10-27 arrangement; the card and the 16px row inset from that day stay.
- **Header** (`EntityProjectsHeader.tsx`): an `h2` at `text-xl font-semibold` saying what the tab is ("Projects this agent works in", "Projects that can use this memory", "Project that owns this job", "Projects where flow 'X' appears"), the count beside it on the same baseline ("**37** of 210 assigned", `aria-live="polite"`), and one `text-sm` muted line. A thing with exactly one project (a job, a scheduled task) and an owner-bound Memory Space or Workspace get no count. The copy per kind is `entityProjectsCopy` (`entity-projects-copy.ts`).
- **Toolbar** (`EntityProjectsToolbar.tsx`), from eight projects up as before: the shared `ShellSearchField` (the live-filter pages' pill, `type="search"`), then All / Assigned / Not assigned as the segmented control on `ToggleGroup`, with each side's count on its segment as the agent's Skills tab counts its tiers. "N results" follows the controls only while a search is typed. The segmented classes moved to `ui/src/components/segmented-track.ts` (`SEGMENTED_TRACK_CLASS`, `SEGMENTED_ITEM_CLASS`), which the Skills tab now imports too.
- **Rows** (`EntityProjectRow.tsx`): one `rounded-xl bg-card shadow-surface` card with `divide-y`, no `overflow-hidden` (the first and last rows carry the corners). Each row is the box (or the radio for a single project), the project's picture at 32px round (`ProjectAvatar size="panel"` sized up, on `bg-muted`), its name and the line under it. The whole row is the control's label, so one press anywhere ticks or unticks. The ticked box is the assigned state; the "Assigned" badge is gone. A locked row reads in the muted tone with a "Locked" outline badge and its reason as the title. The "Default Project" badge shows only on a renamed default project, never beside the same words.
- **The filter keeps the assignments it was chosen over** (`filter.basis`): a project unticked under Assigned stays in view, unticked, until the filter is chosen again, so a row never leaves from under the pointer. Assigned and Not assigned list exactly their projects, out of the tree at depth 0, and a child then says where it sits at the start of its line ("In Harbour Launch · ..."); All is the tree, where a search match keeps its parents above it.
- **The row being saved stays enabled.** Every box used to be disabled while one change was written, the pressed one included, which dropped the keyboard's focus to the page after each tick. The others are still held; a second press on the pending row is ignored by the hook's own guard.
- The fetch, the optimistic write and the rollback moved unchanged into `use-entity-project-membership.ts`. No endpoint, payload or rule changed. There was no select-all or bulk action, and none was added.
- `FlowDetail` no longer wraps the tab in `FlowSurface title="Projects"`: the tab has its own heading and its own card, and the wrapper made a card inside a card.

## How it was checked

- `ui/src/test/entity-projects-tab.test.tsx`: the frame pin now says a heading on the page's paint, rows on one card, nothing sticky; new cases for the count, the short list without search or filter, the filter and its counts, the flat filtered rows with their path, the row kept in view after an untick, the search count, the single-project page and the pending row staying enabled.
- jsdom proves none of the layout, so the tab was drawn in headless Chrome from a throwaway page under `ui/dev-cards/` (not committed): the real `Sidebar`, `PageShell` with the agent page's menu and the real tab over a fake gateway answering `project.list`, `context_connections.entity_projects` and `context_connections.bulk_update` with 210 made-up projects. It was not checked against a live instance. Shots, before and after, light and dark, 1440 and 390 wide, are in `.local/arc-build/agent-projects-tab/`.

## Left as it was

- `Checkbox` and `RadioGroupItem` still fade with `disabled:opacity-50`, and under the app's squircle corners a radio reads as a rounded square; both belong in `ui/src/components/ui/`.
- An empty box on a card was too faint at the input hairline, so these rows pass `data-[state=unchecked]:border-muted-foreground/60` to the primitive rather than changing it for every page.
- The Memory Space, Workspace, job, contact list and scheduled task pages were not drawn; they take the same component in their own frames. The scheduled task's tab is inside a sheet, where a `text-xl` heading is larger than its neighbours.
