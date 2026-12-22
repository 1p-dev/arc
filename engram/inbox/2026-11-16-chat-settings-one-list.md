---
date: 2026-11-16
kind: decision
tags: [chat-settings, this-chat, all-chats, area-switch, segmented-control, one-list, labelled-divider, all-chats-line, global-settings-divider, rail, phone-sheet, pane-title, dialog-description]
topic: Chat settings lost its This chat / All chats switch; the side menu is one list with an All chats line between the groups
---

# Chat settings: one list with an All chats line (2026-11-16)

Frank: "didnt i ask earlier for no more 'all chats \ this chat' switch and to make a single list with a divider showing the change?" His earlier "instead of a switch on that modal, let's just put a dividing line --global settings--" had been applied only to Security's Set for all agents switch (fa24ab9b30); he meant the area switch at the top of the rail too.

## What it is now

- **One list.** `tabs.ts` lists This chat first (Compaction › Settings, History; Pinned items › Pinned, Add; Messages), then All chats with `dividerAbove: true` (Display, Security, Messages, Voice). `ChatSettingsNav` takes every shown area and draws each in turn, a `LabelledDivider` with the area's label over any area with `dividerAbove`. The segmented control (`SegmentedFilter label="Settings for"`) and `firstPageOf` are gone.
- **The line.** `chat-settings/LabelledDivider.tsx` is the drawing the Global settings line had (a `--divider` hairline either side of 12px muted words, `role="separator"` named by them); `GlobalSettingsDivider` now renders it with "Global settings". In the rail it sits on the rows' 9px inset, 8px more above it than the 12px between sections (`RAIL_AREA_LINE`); on a phone between the rows, 12px above and 4px below (`PHONE_AREA_LINE`).
- **Wording: "All chats", not "All chats with <agent>".** The brief offered "All chats with <agent>" as an example. Display (text size, team messages, helper chats, working animation) and Messages (playback speed) are the operator's for every chat with every agent, so naming the agent on the line would say they are per agent. Only Security's and Voice's first parts are the agent's, and those pages already say so ("Permissions for <agent>", "Voice for <agent>") over their Global settings line.
- **A page in both groups (Messages) is listed in each.** The pane's title tells them apart: `pagePlace(section, page)` now always gives section then page for a section of pages, so All chats' pages read "All chats › Messages" while This chat's is "Messages" (it used to drop "All chats" because the switch said it). The dialog's description (the area's: "These apply to this chat only." or "These apply to every chat.") moved from under the rail's title to under the pane's title, and on a phone to the top of the pane (`PHONE_SCOPE`), so every page says which scope it edits. `data-assist-surface` is unchanged ("Chat settings › All chats › Display").
- **Unchanged:** the addresses (`?settings=all/voice`, `compaction/history`, `pinned-items`) since they name sections, not areas; `CHAT_SETTINGS_OPENS_ON` ("chat", now also the list's first); the 12px sub-list inset under titled sections; the in-page Global settings lines; the new chat page, which shows All chats alone, now under its line.
- **Phone:** This chat's rows keep their label column; All chats' row under the line is full width (its four tabs on one line). Tab from the close now goes straight to the open page (there is no segmented control between). The e2e spec checks no horizontal scroll on the sheet or the menu.

## Tests and shots

- `ui/e2e/chat-settings-layout.spec.ts` counts nine pages on the rail, measures the line between This chat's last row and All chats' first, the rows' edges, and that the list fits the rail at 860px; `TEAMS_SHOTS_THEME=dark` draws the gallery dark for a shots run.
- Unit: `chat-settings-frame.test.tsx` (one list, the line's place, Messages in both, arrows across the line, All chats alone, the phone rows), `chat-settings-address.test.ts` (the real list's order and `dividerAbove`), `chat-settings-route.test.tsx` (its mock now lists This chat first; the radio tests became a press on All chats' Display), `new-chat-controls.test.tsx`, `e2e/new-chat-settings-gear.spec.ts`.
- Gotcha: `chat-settings-route.test.tsx` mocks `CHAT_SETTINGS_AREAS` itself, so a change to the list's order or shape needs that mock changed too; a grep for the switch's words does not find it.

## Later the same night: a flat menu, and a section's pages as tabs in the pane's header

Frank, on the one list: "bit too spacious vertically" (the gaps after History and after Add), then "maybe we move settings / history pinned/add into tabs on the right for those pages", "into the sticky header", and Compaction and Pinned items as ordinary items "the same style as Messages".

- **The menu is flat.** No group headers, no 12px sub-lists (the 2026-11-15 sub-list rule in ui-design is overturned). This chat's items are its sections (Compaction, Pinned items, Messages); All chats' items are its pages (the area's `pagesInMenu`). `menuItems(area)` in `chat-settings-address.ts` decides; `menuItemOf`, `menuItemAddress` and `assistPlace` replace `pagePlace`, `pageItemLabel` and `sectionHasTitle`. The rule is an explicit area flag, not "an area of one section": a This chat left with one section (a filtered or read-only case) must still show the section as its item.
- **Rows 32px.** The sidebar's chat rows (`ChatRow`, `h-8`) and the admin rail's items are 32px; the Tabs `rail` variant is 34px. Chat settings overrides it (`RAIL_ROW = "h-8"`) and leaves the variant alone, because the Add account dialog's chooser uses it too (and imports `RAIL_SECTION_TITLE` and `PHONE_STRIP_TAB` from `chat-settings/frame-layout.ts`, so those stay). The All chats line has 8px above and below (`RAIL_AREA_LINE = "py-2 px-[9px]"`).
- **The tabs are `ResponsiveTabHeader`** (as on the MCP page and per ui-components: "a new strip of tabs does too"), not a Radix tab list: buttons with `aria-current="page"`, in a `role="navigation"` named "<section> pages", in the pane's header, which does not scroll (the body scrolls under it behind its fade). So the only `tabpanel` is the body, named by the menu item ("Compaction"), not by the page. The strip renders an `aria-hidden` measuring copy of its tabs, so `getByText` finds each label twice; query the buttons by role.
- **Title:** a tabbed item's title is the section alone ("Compaction"); the open tab names the page. All chats' pages keep "All chats › Display".
- Deep links are unchanged: `?settings=compaction/history` opens Compaction on its History tab.
