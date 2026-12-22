> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Every card template against the v3 demo, with the Button, the fan's lock, the reading surface and the viewer (lane cards-parity, 2026-10-08)

DECISIONS 50 made the v3 demo (an internal plan) the acceptance bar: nothing UI-side merges without a side-by-side against it in the real chat. Lane file with every commit, every pair's path, what each still differs in and the open items: an internal plan. Branch `lane/cards-parity`, 31 commits on `main` at `174f30d55`, not deployed.

## What a card looks like now, template by template

- **Tiles**: a Card in a Grid is a tile (`data-tier="tile"`, Card.tsx): the surface tier at the inner radius, 12 by 14 padding, its overline on one muted line, an `h2` as its figure at 22 px. status and stats use it (stats has no demo section and wears the status card's tiles), recipe and detail for their facts. A grid of tiles holds up to four to a row and two on a phone.
- **The card head**: `headingRow` (parts.ts) puts the title and its line on the left and a pill at the right (the status card's live state). chat.css's title and sub-line rules reach a title in that head row; the sub-line is muted framed or not.
- **Rows everywhere**: schedule's entries, menu's dishes (diet marks as pills, the price at the end; one muted line of marks when a long menu would pass the 400-node cap, decided by counting a trial build with the canon's `countRenderedNodes`), steps (a 22 px number circle), recipe's method. `entryRow` is the one row of the list templates: `entryRows` sets it on its own surface, `listChoices` draws it inside each option of a list that waits through ChoiceCards' row template child, so a waiting list keeps its links, Details and strip (an items card that chooses kept no Open before).
- **compare** is the demo's table: a List of Rows, the best value `h5` with tone success, the price first with the lowest number marked; the pick is ChoiceCards with `columns: n` and `weight: n` under the option columns.
- **ChoiceCards**: as cards, the badge has a top line of its own and the meta follows the title (the corner badge ran over long titles); as rows with several picks, a tick circle starts each row (a checklist); a row template child (`children`, canon edit granted) draws any row inside an option, and a key or click on a control inside a slot is that control's.
- **flights** that wait draw the demo's flight rows inside ChoiceCards, with each flight's Fare rules under its own row.
- **Frames**: 12 px between parts, the line under the title 2 px under it, a lone closing button at the right (option-list, steps, confirm). A ChoiceCards drawn as rows with no action of its own counts as the card's input in `chat/frame.ts`, so a checklist keeps its frame.
- **Descriptions**: FormFlow's and every field's description render `InlineMarkdown` (Text.tsx): links through the allow-list, bold, code, single newlines as breaks.
- **The thread**: no rule under a card's message (`useMessageSegments`, AssistantMessage.tsx).

## The Book button that shook, shimmered and settled

Measured frame by frame under a paused Playwright clock (`clock.install()`, `pauseAt`, `runFor(16)`), the demo lane's recipe: Motion's `layout` scaled the pill and counter-scaled the label every frame, the label crossfaded on opacity with a 3 px rise, so its sub-pixel phase changed nearly every frame (shake), its text sat under opacity below 1 (shimmer, ClearType lost) and its last animated frame was not its resting place (the drop). The real Button now has the demo's construction (`pill.ts`, Button.tsx): the label laid out once in a 20 px clip window anchored to the pill's end, the width animated on the main thread as whole pixels and snapped within a pixel, a change of label a 20 px roll in whole-pixel steps, no layout projection, no WAAPI, no opacity on glyphs, no will-change. 78 captured frames: none failing, the label's page phase constant, last frame equal to settled. A window anchored to the end keeps a right-aligned pill's label still while its left edge moves; the label's x carries the fraction of its own width, constant.

## The fan's lock and the chat's gutter

The fan locked the page (`html`), which never scrolls in the chat: opening reserved a gutter the page did not have and closing dropped it, so the chat jumped. The lock now takes the nearest scrolling ancestor (`components/scroll-lock.ts`), in a layout effect. On dev-host it still moved the column 7.5 px: the stream keeps `scrollbar-gutter: stable both-edges` (30 px) and the lock wrote `stable` (one edge) over it. Rule: read the container's own `scrollbar-gutter` and leave a stable one alone; add `stable` only where there is none and the scrollbar takes room. After: the column's left edge 409.5 px before, during and after, and in all 90 close frames.

## Rulings 53, 54 and 56 in the components

- The strip (`<prefix>-images`, the enrich lane's): one rule set in the list rows, keyed on a Row holding pictures only: 40 px squares, four shown, a `1 / n` count on a deck face (a CSS counter over zero-size figures, which still count; `display: none` would not).
- The opened fan card (CardStack): as wide as the chat column (the mount's width measured at open), its top under the bar, whole-pixel centre and pose, scrolling inside itself; the deck face clamps the description to a line and keeps the links, which show as buttons only when opened.
- The lightbox (`Lightbox.tsx`, `lightbox-geometry.ts`, `lightbox-zoom.tsx`): every picture opens on click; the item's pictures are read from the page (the nearest `.uc-card`, `.uc-rcard`, `.uc-choice`, else the surface); it grows from the thumbnail's rect (transform plus a crop clip, main thread, 270 ms bounce 0); zoom and pan from `react-zoom-pan-pinch` (the workspace viewer's library) in a lazy chunk; arrows, swipe, + - 0, Esc; focus trapped and returned; the same scroll lock. `PicturesOpen` (Image.tsx) switches it off on the closed deck and unopened fan faces and to pointer only inside a choice. The chat's own images are drawn by `UserImagePart` (`assistant-ui/thread/message-parts.tsx`) and open the workspace viewer or the right pane; `Lightbox` is exported for them.
- A picture that fails to load or is refused draws nothing (Image.tsx); only an item with no picture keeps the empty box. The viewer drops one that fails inside it.

## Gotchas

- Motion hands `transform`, `clipPath` and `opacity` to WAAPI; a paused Playwright clock does not drive it, and the coordinator's Button rule forbids it for glyphs. Animate a number with `animate(from, to, { onUpdate })` and write the style yourself when a move must be proved frame by frame.
- An inline `ref` callback that calls a state setter with a new object loops once the element is `complete` (`react-zoom-pan-pinch` reported "Maximum update depth exceeded"); keep the callback stable and the setter idempotent.
- `locator.screenshot` waits for animation frames: under a paused clock it times out; use a clipped `page.screenshot`.
- jsdom drops `scrollbar-gutter` (its CSS parser does not know it) and computes no `overflowY` from an inline `overflow` shorthand: spy on `style.setProperty` and read `overflowY || overflow`.
- A React portal still bubbles through the React tree: a lightbox opened from a picture in a choice row must stop keys and clicks at its root, or Enter picks the row.
- The asset under `runtime/assets/ui-templates/` carries the template's schema; a schema change takes effect in `expandTemplate` only after `PLAYER_ONE_UPDATE_UI_FIXTURES=1` regenerates it.
- The live stage for a pair without any agent turn: replace one existing card's `ui.cards.get` answer in `routeWebSocket` with the branch's expansion of a fixture (`.local/cards-shots/parity/tools/parity-live.mjs`).
- Once, under two workers, `UiCardEntry.test.tsx`'s first test timed out on the cards chunk's cold load; it passed alone and in the next full run. Not isolated further.

## Current retrieval

- an internal note
- an internal note
- [UI cards: picture viewer, deck, fan, phone strip, flashcards and motion](../../../concepts/projects/ui-cards-viewer-deck-and-motion.md)
