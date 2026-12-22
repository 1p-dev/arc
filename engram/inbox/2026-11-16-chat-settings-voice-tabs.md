---
date: 2026-11-16
kind: decision
tags: [ui, chat-settings, voice, tabs, all-chats, VoiceOptionsBody, formerPages, tabbed-section]
topic: Chat settings › All chats › Voice is one item with three tabs (Calls, Voice messages, All agents), its rows aligned
---

# Chat settings › Voice in tabs (2026-11-16)

Frank: "the voice modal is very messy, it needs tabs i think". The one long Voice page (the agent's call voice, the voice messages, a Global settings line and every agent's call language) became one menu item with three tabs in the pane's header, the strip the other Chat settings sections use:

1. **Calls** (`voice/calls`, `VoiceCallsPage`): the chat's agent's own voice, `AgentVoiceEditor` nested under "<agent>'s voice": notices, Fast voice and the line saying what a call uses now (`CallNow`), then the source, the provider choice and the voices. The every-use list (`AgentVoiceAnswers`) is left to the agent's page (`showAnswers={false}`), since it repeated the call line.
2. **Voice messages** (`voice/messages`, `VoiceMessagesPage`): one line saying where they apply, then `VoiceOptionsBody` with `layout="rows"` and the playback speed row on one surface. The footnote about which voice replies speak in went: it repeated Calls.
3. **All agents** (`voice/all-agents`, `VoiceAllAgentsPage`): "Every agent", the Call language row and a Voice lists row linking Admin > Voice Models. No Global settings line: the tab says it.

## How the frame takes it

All chats is an area whose pages are its menu's items (`pagesInMenu`). A section there with `tabbed: true` is one item instead, titled "<area> › <section>" ("All chats › Voice"), with its pages as tabs (`menuItems` in `chat-settings-address.ts`). The old address `?settings=all/voice` opens Calls through `formerPages` on the section, checked first in `resolvePage`.

## One body, two layouts

`VoiceOptionsBody` keeps one set of parts for the Voice options dialog beside the chat input (`panel`: icon tiles, two columns on a desktop) and for the Chat settings tab (`rows`: the house's settings row anatomy, `px-5 py-4`, name and help at the left, the control at the right, on `SECTION_LIST_CLASS`), so the checkboxes end at the same right edge as the playback speed control. `PauseBeforeSending` and `MicrophoneOption` are shared parts; `VoiceShortcutOption` takes the same `layout`. `children` adds the host's own rows to the same surface.

## Checks

`ui/dev-cards/gallery-chat-settings-voice.shoot.mjs` shoots every tab at 1280 and 390, light and dark, and checks the three tabs, the open one, no horizontal overflow, the rows layout and, on a desktop, that every control on Voice messages ends at one right edge.
