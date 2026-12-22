---
created: 2026-04-21
updated: 2026-10-19
---
# UI Density And Page Conventions

Use dense, scannable operational UI patterns for Player One surfaces. The operator repeatedly pushed pages away from fat cards, nested panels, duplicate headings, and oversized controls.

## Toolbar And List Density

- Default toolbar controls to `h-8 text-xs`; keep neighbouring pills, badges, buttons, and inputs at matching height.
- Use compact tables for homogeneous lists with more than roughly ten rows. Cards are for heterogeneous dashboards or rich repeated items.
- Collapse multi-row headers when filters, counts, and actions can share one flex row.
- Search inputs should submit on Enter and carry clear or loading affordances inside the input. Do not add a separate Search button unless the surface genuinely needs it.
- Inline stats are better than a grid of stat cards when there are only three or four numbers.
- Avoid speculative bulk actions when a per-row action is easy.

## Expanded Table Rows

Expanded rows should use bare sections, not nested cards. A good row structure is a two-column `lg:grid-cols-2` layout with `min-w-0` on each column, `DetailBlock` section labels, two-column `dl` key/value rows, and divided bare lists for recent events or triggers.

Do not wrap detail content in `rounded-md border bg-background` panels inside an expanded row; the expanded row background already provides separation.

Use visible link styling for workspace, file path, and cross-flow links: primary colour plus `underline-offset-2 hover:underline`. For monospaced paths, keep the primary colour and allow breaking.

## Relationship Editors Use The Page Scroll

Operator decision, 2026-07-18: the Projects tabs on Agent, Memory Space and Workspace detail pages are relationship editors inside pages that already scroll. They must not create a second fixed-height scroll area and must not wrap their rows in a rounded card. Their visual language should follow the Manage Project membership lists where the behaviour permits: a compact sticky control area, flat rows, thin separators and compact membership badges. PageShell already owns the page scroll container, so a nested scroller is the thing to remove, not the thing to add (see an internal note).

`ui/src/components/projects/EntityProjectsTab.tsx` is the shared editor for those detail pages and for the operational entity surfaces that reuse it (flow rows, scheduled-task sheets, job and contact-list detail). Both the multi-project checkbox list and the single-project radio list use the page scroll. The earlier `max-height`, nested `overflow-y-auto`, outer border, rounded corners and card background are gone, and detail pages render the tab directly with no card wrapper (`ui/src/pages/AgentDetail.tsx` renders `<EntityProjectsTab entityType="agent" .../>` bare). The membership semantics behind the editor live in [[projects]].

Current vocabulary of the shared editor:

- The sticky control area is `ProjectKnowledgeStickyHeader`, the default export of `ui/src/pages/projects/ProjectKnowledgeStickyHeader.tsx`, with the scope note paragraph styled by its named export `PROJECT_KNOWLEDGE_SCOPE_NOTE_CLASS` (`text-xs text-muted-foreground`). The header itself defaults to `sticky top-[45px] z-[9]` over `bg-background/95` with a backdrop blur and a soft downward shadow; the entity tab passes `className="top-0"` to sit flush at the top of its own tab body.
- Rows are `flex min-h-14 items-center gap-3 px-4 py-2`, that is 56 pixels, with `[content-visibility:auto] [contain-intrinsic-size:0_56px]` so long project lists stay cheap. The list container carries `divide-y divide-border` and `data-testid="entity-projects-list"`.
- Row status uses compact badges rather than extra text: secondary `Assigned` when linked, outline `Locked` when the assignment is inherited or system managed, and a small spinner while that one row saves.
- The header carries a result count and an assignment count: "N results" beside the search box, and "N assigned" or "Loading assignments" on the right.
- The search input only appears above seven projects; below that it is replaced by a plain "N projects" count. The Manage Project resource lists use a different threshold, `ENTITY_PAGE_SIZE` of 20 in `ui/src/pages/projects/ProjectDashboard.tsx`.
- The clear-search affordance is shared with the Manage Project editor: an `h-10 w-11` hit area holding an `h-6 w-6` `rounded-full bg-muted` circle with an `h-3.5 w-3.5` icon, preventing default on mousedown and refocusing the input afterwards.
- Owner-bound Memory Spaces and Workspaces, and the "not available in Project Connections" state, keep the sticky header and their explanatory copy with no extra card container.

"Where the behaviour permits" is the operative caveat. The Manage Project resource list in `ProjectDashboard.tsx` (`data-testid="project-membership-list"`) does keep its own bounded `max-h-[min(60dvh,48rem)] overflow-y-auto` scroller with a sticky select-all bar, because it pages more rows in on scroll. Do not copy that scroller into an editor that renders the whole project list in one go.

Refreshing such an editor must not flash a loading frame. As of 2026-07-24 (`7741ac634`) `EntityProjectsTab` compares a render-time `dataScopeKey` (enabled flag plus entity key) and clears state during render instead of clearing it inside an effect, and its fetch callback depends on a joined project-id signature string rather than the `projects` array identity. A `projects.updated` refresh that returns the same ids therefore keeps the rows mounted rather than remounting them behind "Loading projects...".

Regression coverage is `ui/src/test/entity-projects-tab.test.tsx`, which asserts that the Agent, Memory Space and Workspace editors all render the shared flat list with `divide-y divide-border`, without `overflow-y-auto` and without any `max-h-` class, and that the sticky `project-knowledge-toolbar` is present.

## Headers And Tabs

Current list/management pages put the submenu/action strip first and the canonical PageHeader icon/title/description immediately below it, followed by filters/content. Use PageShell stickyHeader and pageHeader slots; the older global-header-only title rule is superseded by the current ui-design contract. Global project scope remains in the sidebar's project row, not a page-local switch. There is no global top bar since the 2026-10-13 shell rework: the page's own header row holds its back button and live-filter input, and the status corner floats over the page (an internal note, [[ui-shell-rework-rulings]]).

Use `useSetPageSubtitle(path)` for dynamic subtitles. `usePageSubtitle(path)` is the getter and silently does nothing if misused as a setter.

For top-level sub-navigation follow the current Project page's full-width underline strip, with responsive overflow and adjacent actions; nested tabs use its underline TabsList/TabsTrigger treatment, not pills. Page-level tab state belongs in URL paths. The maintained developer convention is `dev-skills/ui-design/SKILL.md`.

## Dashboard-family pages (operator rulings, 2026-10-13)

The Dashboard, Scheduled and Flows pages set the current look for list and detail pages ([[dashboard-run-list]], [[scheduled-and-flow-pages]]):

- **Filters are dropdowns, not tabs or chips** (B70): a Status select and a kind or trigger select, each option with its count, both kept in the URL so a link can open the list filtered. Sort is a dropdown too.
- **No borders, soft opaque fills and shadows, quiet type, nothing that moves while idle.** Tables are one borderless card on `shadow-surface` with an opaque heading and group fill, an opaque row hover and quiet `--border` dividers (`components/dashboard/run-table-grid.ts`); groups are quiet label rows with counts, and nothing is hidden behind a "view N more" toggle except a plain "Show N more" past the first ten rows. A table needs no column-heading row when its group row can head it.
- **A list answers "is it healthy" before it lists:** group by what the operator should do (needs attention, running, ready, paused or off), lead each row with one status, show recent outcomes as a strip of one segment per run, and keep a stage that is not an alarm (such as "Not accepted yet") out of the attention group.
- **An item gets a page of its own** with the actions in the header (Run, Pause, Edit, a menu), the facts at the top and its runs below, instead of an accordion row that cannot be linked.
- Notices, warnings and errors use the shared surface ([[ui-notice-surface]]).

## Iframe Refresh

For previews where iframe content can change in place, refresh by remounting with a React `key`, not by adding query-string cache busters. Query cache busters are only reliable for endpoints the gateway owns and honours.

## Messaging Status

For channel account rows, `lastError` can be a setup state, not a real error. Treat strings like "not linked", "not paired", "missing token", "unconfigured", or "disconnected" as unconfigured when the account is not live, even if `configured: true`.

`channels.logout` can return `ok: true` with `cleared: false` and `loggedOut: false`; show a neutral "nothing to disconnect" outcome rather than success.

## History

- 2026-04-21: Workspace and Fold panel density preferences captured.
- 2026-04-29: Flow expanded-row, iframe refresh, messaging status, and page-header conventions added.
- 2026-10-19: Replaced the "global bar is 52px" line (there is no top bar since the shell rework) and added the dashboard-family conventions (dropdown filters, borderless opaque tables, item pages) from the 2026-10-13 redesigns.
- 2026-07-24: Entity Projects tabs recorded as page-scrolling relationship editors, with the shared sticky header, 56 pixel rows, badge and count vocabulary, the Manage Project bounded-scroller exception and the no-flashing-refresh rule. Source detail in an internal note.
