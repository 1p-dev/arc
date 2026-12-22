> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The sidebar's "Opened by" line and the exported sidebarTeamAnchor (2026-10-13)

## The behaviour

With a helper chat open, the sidebar shows the chat's team around a row in the chat list. Which row is decided by `sidebarTeamAnchor(activeKey, team, listedKeys)`, exported from `ui/src/components/sidebar/recent-chats/SidebarRecentChats.tsx`:

- The root lead's row when it is listed; it is marked as the parent (`parentKey`), so selecting a helper from the strip, the map or the list lands in the same place (operator, 2026-09-16).
- When neither the root's row nor the helper's row is listed, a stand-in row for the root at the top of the list (`standIn`), with the helpers under it, for as long as the helper is open.
- When the helper has a row of its own and its root is not listed (the helper is pinned, or the Helpers filter is on), the team hangs off the helper's own row: an "Opened by" line under the row names the chat that opened it and opens that chat on a click, then the helper's own helpers follow. Only the immediate parent is named; its own row leads further up.

Never above the row (operator, 2026-10-13): it had sat between two unrelated pins and read as the previous pin's child. Commit 7f0c10713 ("sidebar: an open helper chat names its opener below its row, never above it").

## Why it is exported

`sidebarTeamAnchor` is a pure function exported so the Opened-by behaviour can be tested without the whole sidebar: `ui/src/test/sidebar-opened-by.test.tsx` calls it with real team shapes (a pinned helper whose root is not listed, the REMOVE NOTES team) and renders the real team rows wired the way the sidebar wires them. A change to where a team hangs goes through this function and that test.

## Where it is described

The platform skill `ui-layout` (helper chats paragraph) describes the Opened by line for agents; `dev-skills/ui-design/SKILL.md` (sidebar bullet) names the function, both updated on 2026-10-13.

## Current retrieval

- an internal note
