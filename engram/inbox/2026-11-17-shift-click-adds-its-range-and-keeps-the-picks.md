---
date: 2026-11-17
kind: gotcha
tags: [ui, sidebar, trash, selection, shift-click, range, anchor]
topic: A Shift-click in a chat list adds its range and keeps the chats already chosen; the sidebar and Trash share one helper
---

# Shift-click adds its range and keeps the picks (2026-11-17)

Frank, on dev-host: "if i select a bunch of chats, then i start a shift select it clears my initial selected items".

## Cause

`nextSidebarChatSelection` built a Shift range into an empty set unless Ctrl or Cmd was also held (`additive ? new Set(selected) : new Set()`). The Trash page had its own copy of the same range code with the same flaw, so both lists lost earlier picks.

## The rule now (`ui/src/lib/sidebar-chat-selection.ts`, used by both lists)

- Shift-click adds the range from the anchor to the clicked chat and keeps every chat already chosen. Ctrl or Cmd with Shift is the same.
- The anchor stays put on a Shift-click, so Shift-clicking again from it re-draws only that range. The set a Shift-click returns remembers the picks from before it (`ShiftRangeSelection`, a Set subclass), so a shorter range drops its own far end and never an earlier pick. Any other change copies it into a plain Set, which forgets the origin; this is why it needs no ref and is safe under StrictMode's double-called updaters.
- A click or Ctrl/Cmd-click toggles one chat and moves the anchor. With no usable anchor a Shift-click is that toggle.
- A plain click in selection mode never reset the selection (the whole row is a checkbox, and press-and-drag adds). It still does not.

Touch is unaffected: the long press only starts selection mode (`beginSelectionLongPress`), and taps afterwards toggle. There is no Shift on touch.
