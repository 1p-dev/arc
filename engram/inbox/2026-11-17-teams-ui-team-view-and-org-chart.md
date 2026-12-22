---
date: 2026-11-17
kind: event
tags: [teams, team view, TeamView, groupTeam, org chart, OrgChart, PanViewport, team tab, panels, team_list, show, chat segment, TeamChatSegment, name popup, growth, useGrowth, Reports to, reporting lines]
topic: The UI half of teams without reporting lines: the team view (managers, workers stacked by role), the org chart as a component of its own, the team tab and the team in the chat
---

# Teams without reporting lines: the UI half (2026-11-17)

Task: an internal plan (Frank, 16 and 17 November). Runtime half: `engram/inbox/2026-11-17-teams-without-reporting-lines.md`. Sonnet lane, brief `.local/arc-build/teams-ui-brief.md`.

## What was built

- **The team view** (`ui/src/components/team-view/`): a presentational `TeamView` fed `TeamViewEntry[]` (the member, its resolved agent, an outside-the-project flag), so the Teams page, a team tab and the chat draw one component. `groupTeam` (`team-groups.ts`) is the pure rule: manager when `isManagerRole`, else a worker; workers one group per `roleLabel`, Worker, Specialist, then the rest alphabetically (`FIRST_GROUPS`, the one place to change it; an empty role is Worker); inside a group `position` then agent id. A group of several is `RoleGroupStack` (overlapping faces, label, count, `aria-expanded`, opens to a recessed tray); a group of one shows the member. Managers above a `LabelledDivider` named Workers; no manager, no line and nothing said. The scroll area is `OverlayScrollbar` on the surface's own tone and only takes over when the team does not fit (fifty fits the 22rem page panel and a tab with no scrolling because a group is one tile until opened).
- **Growth** (`use-growth.ts`): only a member added after the first draw enters (the house `animate-in fade-in-0 zoom-in-90`), a removed one stays 150 ms to leave, decided at render time, none under reduced motion. A first draw or reload is settled.
- **One name popup for both components** (`ui/src/components/name-popup.tsx`, `name-popup-intent.ts`): 200 ms rest, one at a time, controlled so a press can show it. Read-only views (tab, chat) show it on a press (the only way on touch); the page runs `onOpen` instead.
- **Live** (`use-live-team.ts`, `LiveTeamView.tsx`): `useTeamOnScreen` (project-aware read with the refused-then-unscoped fallback) plus `useTeamLiveRefresh(teamId)`, which reads only that team on `teams.changed` (naming it or naming none), `projects.updated` and reconnect. A deleted team says "This team no longer exists." in one line.
- **Team tab**: `PANEL_TAB_KINDS` gained `team`, `source.teamId`; `PanelHost` draws `TeamTabBody` (summary, link to the page, read only).
- **In the chat**: `AssistantMessage` turns a `team_list` result with `shown: "chat"` (`readShownTeamId`) into a `team-view` segment (`TeamChatSegment`: the live view on a card, Open in a tab through `panels.open` or Show tab when one is open, a link to the page). A running or refused call, a list, `mine`, and `shown: "tab"` draw nothing extra. A segment after a card or another team draws no divider.
- **Org chart** (`ui/src/components/org-chart/`): the old chart lifted out, fed `OrgChartNode` (id, label, sublabel, detail, face or icon, children), with the layout and tray, `PanViewport` pan, the name popups and Full page. Nothing on the Teams page uses it; `gallery-org-chart.html` and `ui/e2e/org-chart-*.spec.ts` keep it alive for Arc.
- **Page**: Reports to is gone from the row, the member sheet and its notes, `teamsApi` types and sends, `teams-assist.ts`; `RemoveMemberDialog` no longer says anyone reports to the member.

## Frank's answers, and one reversal

Frank answered the four defaults yes (group by role, drop old lines, every role except manager is a worker) and **corrected "resizable"**: not a height handle, but the content surface dragged to bring things into view, as the org chart's pan does today, wherever it renders. A first build had a `HeightHandle` and a `keepView` ResizeObserver in `PanViewport`; both were deleted. The chat embed gets a fixed box instead (`INLINE_HEIGHT_CLASS`, `h-[22rem]`).

## Gotchas

- `WARNING_TEXT` was exported from `MemberRow.tsx`; a view in the chat importing it would drag the row (router, menus) into the chat's eager graph. It now lives in `pages/teams/warning-text.ts`.
- The member tile says "Not in <project>" to a screen reader, so a page test that finds the row's warning by text now sees two; page tests scope it with `{ selector: "[data-team-member-warning] span" }`.
- jsdom 20 has no `PointerEvent` and no layout; the tests that need either drive a browser (`ui/e2e/`) or stub it.
- `ui/dev-cards/gallery-teams-data.ts` holds the teams galleries' fixtures (`team=solo|six|fifty|platform`) and `installGrowthHook`, which exposes `window.__teamsGallery.addMember/removeMember` and announces `teams.changed`.

## Left

- The runtime still accepts and drops `reportsTo` on `teams.create` and `teams.member.set` (`runtime/src/teams/rpc-schema.ts` and two tests): the Opus lane removes it now the page stopped sending it. The subsystem doc's runtime half still says the page sends one.
- No agent tool draws the org chart or lays a team out differently (nothing feeds the org chart yet; group open and close is display state).
