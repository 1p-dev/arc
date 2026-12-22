---
date: 2026-11-18
kind: decision
tags: [panels, tabs-beside-the-chat, preview-tabs, left, right, side, ui-prefs, panels-tool, layout, react-resizable-panels, model-picker, auto-pick, wording]
topic: The tabs beside the chat can open on the left (a setting and a panels tool action), and the picker bar's Auto and routing lines in plain words
---

# Tabs beside the chat on the left or the right, and the picker bar's wording (2026-11-18)

Frank, overnight: "i would also like a new ability to put the preview tabs on the left, it should be an option - so you can flip sides etc.." and "on mobile the preview tabs are in tabs themselves - so there's no left/right". Second item: "silly language: Your routing is an Auto pick: it chooses from your first message. Make that more consumer based".

## The setting

- **One setting for every chat, kept on the instance.** `ui.prefs` key `panels.side`, `right` (the default, and what a missing or unreadable value means) or `left`. Mirrored in this browser (`player-one:panels-side`) so the first paint is on the right side. UI: `ui/src/lib/panels-side.ts` (store, mirror, unsent marker), `hooks/usePanelsSide.ts` (writes) and `usePanelsSideValue.ts` (read only, no gateway, which is what `ChatArtifactWorkspace` uses), `components/panels/PanelsSideSync.tsx` (mounted in `App.tsx`: reads on connect, follows `ui.prefs.updated`, sends an unsent choice). Runtime: `runtime/src/panels/side.ts` owns the key and the words; `side.test.ts` pins the UI's copy by reading `ui/src/lib/panels-side.ts`.
- **Where it lives.** Chat settings › All chats › Display › Layout › Tabs beside the chat (Right | Left). Left out of the page on a phone and in the Sidekick panel (`useSurface().desktop`), where the tabs are a tab of their own or absent.
- **The agent equivalent** is the `panels` tool's `side` action (read with no `side`, set with `side: "left" | "right"`), not a new tool: the tool already is the tabs' surface, and the panels skill says when. It works from any channel (it is the person's layout, not this chat's tabs) and needs no open tab. Setting is refused for a turn from outside with `readInsideTurnRefusal` (`agents/tools/inside-turn.ts`), the gate pins and compaction use; reading is open. The registration passes `runId`, `senderIsOwner` and `ownerAuthoritySource` for it. No other ui.prefs setting has a tool yet (chat text size, corner widgets): this is the first to ship with one.

## What flipping does (ChatArtifactWorkspace)

- The group draws `[tabs, divider, chat]` on the left and `[chat, divider, tabs]` on the right, with panel `id` and `order` props, so the drag, the divider's arrow keys and the Tab order all run from the left. The tabs' share is the same number either way (`CHAT_SPLIT`), and the saved split is the tabs' share, so a flip keeps it.
- **Do not key the group on the side.** The first cut did (`key={panelsSide}`) and the review caught it: the chat, and the Chat settings window the person flips from (it lives inside the Thread), remounted and lost its scroll and focus. The chat now holds one slot between two conditional fragments, so only the tabs and the divider move. The tabs reload their frames on a flip (they mount in the other slot); that is accepted.
- **The band and the corner.** `PanelHost side="left"`: the sidebar icon (12px in, 32px wide) floats over the band's left, so the band keeps 50px clear there (`pl-[50px] pr-2`) in place of the corner's width on its right. The narrow chat's band (`Thread tabsSide="left"`) keeps `--shell-corner-w` + 8px clear on its right, since the corner (search, bell, the tabs' toggle) now floats over the chat. The slide-in comes from the left. Tabs beside a page (`PageWithTabs`) stay on the right: not asked for, and their page header has its own clearances.
- **The toggle keeps its right-panel glyph.** The left-panel glyph is the sidebar icon's (`SidebarToggle`), and the two would read as the same button in opposite corners.
- A drag the flip cuts off is ended (`setDividerDragging(false)` on a side change), or the tabs' frames stay deaf to the pointer.

## Sync traps (PanelsSideSync)

- A failed `ui.prefs.get` hands back the empty cache, which looks like "nobody has chosen": it would send this browser's `left` over an explicit `right`. `uiPrefsLoaded(gateway)` says whether the read completed; the sync acts only then.
- A choice made offline is kept as unsent (`player-one:panels-side-unsent`) and sent on the next connect instead of being read over, as the chat text size does.

## Verifying it

- A real browser needs the real chat runtime to mount `ChatArtifactWorkspace`, which the shell gallery's stand-in gateway cannot serve. `ui/dev-cards/gallery-panels-side.tsx` is the real `Layout`, the real `PanelHost` and `Thread`, the real `ResizablePanelGroup` and divider, laid out as the workspace does; `gallery-panels-side.shoot.mjs` measures overlaps, one turn of Tab, and the divider's keys and a drag. `ui/src/test/chat-panels-collapse.test.tsx` renders the real workspace (mocking the library) and pins the order, the props handed down and that the chat is not remounted. The shots are in `.local/arc-build/preview-side-shots/`.
- **A live flip, measured with the real library** (the shooter changes the side under an open chat): the chat's group, panel, transcript and composer keep their DOM nodes, only the tabs remount, and the split lands where a load on that side lands (tabs 73%, divider at x=389 on the right and x=1050 on the left, at 1440 wide). With `key={side}` on the group (the first cut, and the gallery's by mistake until the shooter's mount probes showed it) everything remounted. The gallery's `MountProbe` and the shooter's marks are how to re-check it.
- Measured at 1440x900, three tabs: on the right the divider is at x=389 and one turn of Tab meets chat, divider, tabs; on the left the divider is at x=1050 and it meets tabs, divider, chat. ArrowRight and a drag move the divider the way the pointer goes on both sides. No overlap of the sidebar icon, the tab strip, the chat's controls and the corner.

## The picker bar's words (ModelPickerPanel)

"Your routing is an Auto pick: it chooses from your first message." became "Arc picks the best model for each chat from your first message." Its siblings in the bar follow (Arc picked X for this chat from your first message (route: coding); Your routing gives X now. This chat uses what Arc picked instead.; Your routing settings choose the model. Right now that is X.; Arc has no model to pick from yet. Allow one to be used automatically first.). The segment names (This model, Your routing, Auto) stay, and the chip tooltip and `whoami` keep "Auto chose X (route: coding)" (`lib/modelChosenByWords.ts`, the runtime's words): the bar says Arc, the chip says Auto, which Frank may want unified. `player-one-ui` quotes the new lines. The picker gallery takes `?autopick=1` and `?noauto=1` to show the Auto-pick route and no-automatic-model lines; before and after shots are in `.local/arc-build/routing-wording-shots/`.
