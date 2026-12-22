---
date: 2026-11-17
kind: gotcha
tags: [ui, sidebar, trash, selection, responsive, container-query, touch-target]
topic: A selection bar is one line at every width, its count is never cut, and the sidebar's and Trash's draw from one pair of parts
---

# Selection bars: one line, a whole count (2026-11-17)

Frank's live checks of rolls 122 and 123 found two faults. Trash at 820px wrapped its three selection actions onto two more lines and pushed the list down 60px (at 1024 and 1280 it did not move). The sidebar's bar cut its count to "5 se..." at the default 272px width.

## Causes

- Trash's sticky row was `flex-wrap`, with labelled buttons ("Restore selection (N)", "Delete selection (N)", "Clear selection") that wanted about 640px beside the title. The row's `min-h` hid nothing: the wrap added lines. A phone was worse (76px), because its buttons were `h-11` for touch.
- The sidebar's count was the only part allowed to shrink (`min-w-0 flex-1 truncate`), and Cancel was a labelled button about 66px wide, which left the count about 34px.

## The rule now (`ui/src/components/SelectionBar.tsx`, used by both lists)

- `SelectionCount` is `shrink-0 whitespace-nowrap`: "N selected" is never cut, wrapped or squeezed.
- `SelectionAction` is a 32px icon button that carries its name and a tooltip and may narrow to 24px. The bar gives way in this order: labels first, then the buttons, never the count.
- Touch reach is a pseudo-element (`[@media(pointer:coarse)]:before:-inset-1.5`), never `h-11`, so a bar takes no height of its own. A taller button on touch was what grew Trash's row on a phone.
- Trash's row is `flex-nowrap` with the title `min-w-0 truncate`; its actions show their words beside the icons only when the row is 44rem wide. That is a container query on the row (`SELECTION_BAR_CONTAINER`, spelled whole for Tailwind 3.4), not a viewport breakpoint, because the same row is wider when the sidebar is hidden.

## Proof

jsdom cannot lay a row out, so the proof is `ui/e2e/selection-bar.spec.ts` and the probe `ui/dev-cards/gallery-selection-bar.shoot.mjs` (over the header-clearance gallery): the list's first checkbox and the row's height are equal before and after choosing a chat at 390, 768, 820, 1024, 1280 and 1440, and the sidebar's count is not clipped at sidebar widths 220, 272 and 340, and with "120 selected" at 272. Run both on a browser-image runner, never here.
