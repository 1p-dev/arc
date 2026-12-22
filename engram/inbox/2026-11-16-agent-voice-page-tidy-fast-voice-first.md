---
date: 2026-11-16
kind: decision
tags: [agent-voice-editor, chat-settings, all-chats, voice, fast-voice, spoken-replies, voice-source-choice, voice-picker, collapsible, force-mount, tabs-vs-sections, ui-voice]
topic: The agent's voice editor runs Fast voice first and folds the rest while Fast voice is on; one section with a fold, not Calls and Spoken replies tabs
---

# The agent's voice editor: Fast voice first, the rest folds while it is on (2026-11-16, for 4.0.34)

Frank, with a screenshot of Chat settings › All chats › Voice: "it has gotten a bit messy - plus when fast voice is on then most of the rest of the stuff can be hidden", then "fast voice should be at the top as its own section - or we tab this?" and "use dev-skills please".

## What changed

- `AgentVoiceEditor` (both homes: the agent page's Settings › Voice and Chat settings › All chats › Voice) runs in the order that decides: notices, Fast voice, where the voice comes from (`VoiceSourceChoice`), then the voices (`agent-voice/VoicePicker.tsx`, split out of the editor).
- While Fast voice is on, the source and the voices only decide spoken replies outside calls, so they fold under one closed row, "Spoken replies (outside calls)" (`agent-voice/SpokenRepliesFold.tsx`), whose line says the choice ("Isla · ElevenLabs", "Follows the voice lists", plus "Not saved" while a chosen voice waits). The header drops "Speaks as …" while Fast voice is on. The "Fast voice is on, so this agent's calls run on OpenAI Realtime either way" note is gone.
- Each source choice and Fast voice say themselves in one line; the Speech and Live calls links carry the detail.
- The picker owns its toolbar: search, count ("17 voices", or "N results" while filtering), Refresh and Save on the first row, the trait filters in one row under it (scrolling sideways when too narrow). The list is bounded (`max-h-[min(26rem,55vh)]`) and scrolls inside its surface, with sticky category labels and `scroll-pt-8`. This departs from ui-design's "let the page own scrolling", asked for by the coordinator so the Global settings under the list stay in reach; flag it if Frank prefers the page to scroll.

## Why one section with a fold, not tabs

The coordinator offered (B), tabs "Calls | Spoken replies" in the pane's header. Option A won on the dev-skills and the data:

- The voice source and the voice are one setting, the agent's voice, which serves calls (while Fast voice is off) and spoken replies alike. "Calls | Spoken replies" tabs would put one control on both tabs or label it wrongly. The voice-routing plan keeps the agent's voice as one identity, with the call mode (replacing the Fast voice switch) and a realtime voice beside it (an internal plan).
- ui-design: All chats lists each page in the side menu (`pagesInMenu`), and tabs in the pane's header are a section's pages; on the agent page Voice is already a section under the Settings submenu, so tabs there would be a third strip. Tabs would also each need an address.

## Gotcha: a fold that must not lose state

Radix `CollapsibleContent` unmounts its children when closed, so a voice chosen and not saved, a search, the pending "own voice" choice and Save all vanished when the fold closed or Fast voice was switched (the Sonnet review found it). The fold now always wraps the source and the picker (with no trigger while Fast voice is off), with `forceMount` and `hidden={!shown}`. Pass `hidden` yourself: with `forceMount` Radix treats the content as present and drops its own `hidden`, so `data-[state=closed]:hidden` alone would still be "visible" to Testing Library's role queries in jsdom.

## Checks

`agent-voice-source.test.tsx` gained "folds the rest" (and keeps an unsaved choice through folding) and "turning Fast voice off shows the source and the voices again"; `agent-voice-fast-voice.test.tsx` moved the count and Refresh into the toolbar and pins the bounded list. Screenshots: `ui/dev-cards/gallery-chat-settings-voice.shoot.mjs` (the gallery takes `?fastVoice=1`; `gallery-voice.html?view=agent&fastVoice=1` for the agent page), desktop and phone, light and dark, with checks of the order, the fold and the list scrolling inside its box.
