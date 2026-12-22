---
created: 2026-03-04
updated: 2026-10-19
---

# UI start page and dashboard layout

Two surfaces carry the word "dashboard" in older notes, and neither is what the first version of this page described. The start page (`/`) is the new-chat page, with no panels around it. The dashboard (`/dashboard`) is the operator's overview of background work. This page states both as they are on 2026-10-19 and keeps the status cards' rules. The "Running and recent" list has its own node, [[dashboard-run-list]], and the Scheduled and Flows pages are in [[scheduled-and-flow-pages]]. The shell around both (no top bar, one 272 px sidebar, the floating corner) is in [[ui-shell-rework-rulings]] and an internal note.

## The start page is the new-chat page

`/` and `/chat/*` both render `ui/src/pages/Index.tsx` (its default export is still called `Dashboard`, a leftover name). With no chat open it shows the hero greeting ("How can <agent> help today?", with the agent's name as a picker, `AgentNamePicker`), the composer, and one "try this" box under it (`ExamplePromptBox`, `ui/src/components/chat-home/`). It has no chat list, no pinned column and no status cards. The footer slot is kept light on purpose: a tall footer pushed the composer above the viewport on tall screens, because the empty state centres the composer. Chat history lives in the sidebar (`ui/src/components/sidebar/recent-chats/`, with `PinnedChatsSection`) and on `/search`.

## The dashboard

`/dashboard` is `ui/src/pages/Dashboard.tsx`, which mounts `ui/src/components/dashboard/DashboardHome.tsx`. The page manages its own scroll surface on the shared `.page-backdrop` wash, at full width inside `--page-gutter` (the same left edge as every other page). `DashboardHome` is two blocks: `DashboardStatusRow`, whose children are the warning cards (`DeadProviderAlert`, `EngramCoordinatorAlert`, `MemorySleepFaults`), then `RunList`. It owns the one `useAutomationsFeed("active", scope)` instance, with the scope taken from the project context (the selected project, or All projects), and passes it to both blocks, which avoids duplicate requests and polling. Gateway resource figures stay system-wide, through the `system.resources.status` RPC. Detail on the list, its filters, history data and the bars is in [[dashboard-run-list]].

### Status cards

Four cards, in this order: the current project (or an "All projects" card), Live work, Needs attention and System resources. The grid is one column on phones, two from `sm`, and one row of four from `xl` (`minmax(0,1.35fr) minmax(15rem,1fr) minmax(9rem,1fr) minmax(12rem,1.2fr)`). Warning cards continue the same grid and wrap to a second row; their rules are in [[dashboard-run-list]]. The branding card that once led the row was removed on 2026-10-13, and with the Branding page's colours gone nothing on the dashboard states branding.

- The project card reuses `ProjectAvatar`, so uploaded images, initials, icon choices and the Default Project mark render the same everywhere. It shows the name, the description when there is one, then agent, space and automation counts. See [[projects]]. With Projects on and the scope on All projects, `AllProjectsCard` replaces it: the red globe, "All projects", one line saying the page covers the whole instance, no counts and no link.
- Cards do not move on hover. Only their border and shadow transition, which avoids subpixel wobble in text and icons.

### Navigation

Each card opens what it shows:

- The project card opens `/project`.
- Live work opens the one running item when exactly one qualifies, otherwise the dashboard list filtered to active (`/dashboard?status=active`, built by `dashboardWorkHref` in `dashboard-links.ts`). Its figures open Active agents (`/manage/active-agents/by-project`, for Agents and Commands) and the active jobs (`/jobs/view/active`, or the one job). See [[active-agents-page]].
- Needs attention opens the one item when exactly one work item qualifies, `/admin/providers` when only provider issues do, otherwise the list filtered to active. Its figures are Work and Providers.
- System resources opens `/admin/resources`, and its CPU and Memory figures open `#cpu` and `#memory` there.

### Command queue fields (field-name contract)

The resource snapshot's `activeTasks` and `queuedTasks` fields count in-process gateway command-queue entries. They do not count orchestration job tasks, and they do not count operating-system processes. The names read like job tasks and are easily misread; the queue is the only thing they measure.

That contract is why the operator-facing label is "Commands", not "Tasks", on all three surfaces that render these fields: the dashboard's Live work card (`ui/src/components/dashboard/DashboardStatusRow.tsx`), the Resources page (`ui/src/pages/SystemResources.tsx`) and the Resources dropdown (`ui/src/components/system-resources/SystemResourcesPanel.tsx`). Each draws the pair its own way: the Live work card reads running, then a muted "/ queued" on one line (`1 / 4` is one running and four queued, with "1 running, 4 queued" as the hover title), the Resources page reads "N active" with the queued count in its detail line, and the dropdown reads "N active · M queued". Jobs stay a separate metric with their own deep links. See an internal note.

## Pinned chats

A pin is a flag on the chat's row in the chat catalogue (`isPinned` and `pinLabel`, `runtime/src/chat-catalog/`). The UI sets it with the `session_index.pin` and `session_index.unpin` RPCs (handlers in `runtime/src/gateway/server-methods/session-index.ts`, which call `sessionIndexSetPinned`) and reads pinned chats with `session_index.list` and `isPinned: true`. The sidebar draws them in `PinnedChatsSection`, and `useChatPinning` applies a pin or unpin optimistically before the server confirms. See [[session-index]]. The old plugin-side `pinned_sessions` table and the `sessions.pin*` RPCs no longer exist.

## Chat titles

The gateway titles a new chat itself, once, at the end of a run: `runtime/src/gateway/auto-title/` (`titler.ts`, with the eligibility rules in `conversation.ts`, which waits for `MIN_WORDS_BEFORE_TITLE` words of real conversation). This replaced the browser's `useAutoTitle` hook on 2026-09-17; that hook needed an open tab and stopped hearing its run once passthrough runs stopped reaching operator sockets on 2026-08-21.

## Onboarding

A fresh instance is held behind `BootstrapGate` (`ui/src/components/setup/BootstrapGate.tsx`) until the server's `onboarding.status` says onboarding is done. The server is authoritative, and the `oc:onboarded` browser flag only skips a frame of spinner for returning users. The start page has no "Say Hello" card any more. Flow and rules: an internal note.

## History

- 2026-03-04: the start page was a three-column grid (`grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_minmax(0,1fr)]`): Search Everything with a virtualised chat list, a welcome with Recent chats, and Pinned Chats. The chat-history grid left the new-chat page on 2026-06-02, and the new-chat page then shed its `DashboardHome` and suggestion cards, so the three columns no longer exist.
- 2026-07-14: `DashboardHome` gained a five-card status row (branding, current project, live work, attention, resources), an agent strip with a System and `main` filtering rule, an automations preview and an `AutomationCard` whose inactive state returned to full opacity. On 2026-10-13 the agent strip (`AgentRow`), Recent chats, the Active automation cards (`AutomationCard.tsx`), the automations preview and the Active page were deleted in favour of the one list, and the branding card left the row ([[dashboard-run-list]]). The "Commands" field contract above is the part that survived unchanged.
- 2026-10-19: rewritten to the current layout from `ui/src/pages/Index.tsx`, `ui/src/pages/Dashboard.tsx` and `ui/src/components/dashboard/`, checked against the 2026-10-13 records ([dashboard running and history tables](../../events/2026/10/2026-10-13-dashboard-running-and-history-tables.md), [flows pages redesign](../../events/2026/10/2026-10-13-flows-pages-redesign.md), [shell rulings](../../events/2026/10/2026-10-12-ui-shell-rework-rulings.md)). Earlier detail stays in an internal note.

## Related

- [[dashboard-run-list]]
- [[scheduled-and-flow-pages]]
- [[projects]]
- [[automations-runtime]]
- [[active-agents-page]]
- an internal note
