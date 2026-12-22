> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Cards: presses that never overlap, chart values clear of the lines, days with no slots kept (lane cards-live-fixes-2, 2026-10-12)

The recheck of the live check on dev-host (an internal plan, "Recheck after the fixes") left eight faults open; this lane fixed all eight. Lane file: an internal plan. Branch `lane/cards-live-fixes-2`.

## What a future agent must know

- **A touch press is fitted, not just centred** (`ui/src/components/ui-cards/components/hit-areas.ts`). On a coarse pointer every small control (`.uc-btn`, `.uc-link`, `.uc-chip`, `.uc-disc-btn`, `.uc-kv-remove`, `.uc-audio-play`, `.uc-answered-change`, `.uc-track-item`, `.uc-checkbox`, `.uc-radio`) has an invisible `::before` layer (components.css, the touch block) whose insets are `--uc-hit`. `fitHitAreas` sets them so no layer comes within a pixel of another control's face or layer: along the wider gap between two controls a layer stops half a pixel short of the middle when the other has a layer too (or takes what the other leaves), and a pixel short of a face when it has none. Until fitted the layer is the centred 44 px square (`min(0px, 50% - 22px)` per side). `useHitAreas(ref, on)` runs it on the surface (with the chat mount round it), the fan's overlay and the viewer, again on any size change of the card or a control, a tree change, a `load` or `scroll` inside it, and once more 700 ms later. A new control class with a press layer must be added to both the CSS list and `LAYERED`, or it is treated as a face only.
- **Why pixels matter**: Chrome hit-tests a positioned box on whole pixels, so two layers touching at a fractional edge overlap by up to a pixel to `elementFromPoint`. The fitting keeps the margin; a test that checks "no overlap" must allow for it the same way.
- **The cost is real presses under 44 px where controls are close**: "Product page" over Shortlist (98 by 32 and 82 by 40), a disclosure over a button (39 tall), a link under a picture (43). That is the operator's rule (never overlap) winning over the 44 px one where both cannot hold; a layout with more room between controls is the only way to both.
- **Chart values** (`Chart.tsx` `place`): a line's values are placed clear of every segment of both lines, every dot and every value placed before (the higher of a pair over its dot, the lower under), searching up to three steps of 4 px out and to either side, the last point first. Where nothing near the dot is clear (the spending chart's September 2025, both lines plunging into it), the value keeps its place and the mask cuts the lines under its box. The mask (`<mask>` over the gridlines and lines, a white sheet and a black box per value) is the backing box: it takes the colour of whatever is behind the chart, which a filled rect could not. The per-glyph halo (paint-order stroke) is gone.
- **A value's own place over its dot is 10 px up, and nothing may block it** (the skeptic's round): the words box (`wordsBox`, 3 px round the figures across, 11 px over the baseline and 6 under it) of a value at its own place ends 4 px over its dot's centre, and the dot's keep-out is its 4 px radius (its 1 px edge is the background's colour). The lane first had a keep-out of 6 px, 1 px into that box: every value over a dot went a step (4 px) further out, and a value on the top gridline (any round peak: 100 /100, 100%, £1,800) had no room over its dot inside the drawing, so it fell under it, into the line, and its box cut the line. `Chart.test.tsx` holds it with two peaks and a 97 at 358 and 680 px; the gallery's chart section has the two peaks.
- **A lone second-series point** is drawn as its hollow dot (`data-lone`): a zero-length dashed subpath paints nothing in Chrome.
- **Days with no slots** (time-slots, R18): the empty-section rule no longer hides a name over an empty `ChoiceCards` that closes its block (a day); the empty choice draws a dash under it, silent to a screen reader. The recipe has a `note` per day (`day-note`, a caption) and its sample a "Fully booked" day. One-thing's "Where to buy" (an empty choice that does not close its block) and every empty list, grid and fact list under a heading still draw nothing.
- **The deck's ring** is a layer over the stage (`.uc-deck-stage:has(> .uc-deck:focus-visible)::after`, z-index 100), not an outline: the turned cards' shadows paint over an outline and dimmed the cyan ring to 2.2:1 in dark. The deck's caption sits 6 px under the stage so the ring clears it.
- **A desktop fan fits the viewport** (`CardStack.tsx`, the loop before `fanPos`): spread and drop are bounded by each card's turned box, 12 px from the edges. The phone fan (under 700 px) still spreads 34 px a step and runs past the screen with five cards or more; left as designed, asked of the coordinator.
- **The gate reports a Chart's faults together** (`checkChartLiterals` runs after a failed prop check, with `given(key)` from the raw call): one refusal names a malformed `series`, a highlight with no point and a `compare` on bars.
- **The cards chunk**: this lane spent 1,672 B gzip (74,428 to 76,100); 700 B are left under the 76,800 B gate. `hit-areas.ts` and the chart's placement are most of it.

## Verification recipes that worked

- The press probe: `ui/dev-cards/gallery-live-fixes-2.shoot.mjs` at 390 with `hasTouch`, every control's face and fitted layer (read from `getComputedStyle(el, "::before")`'s top, left, width, height and transform) probed with `elementFromPoint` on a 2 px grid, half-open boxes; any point landing on another control is a press taken. It also opens the fan (Enter, Enter to turn the first card) and the viewer (a tap) and probes their controls. Before: 1,131 and 1,054 points taken on the two galleries; after: 0.
- Line ink through a value: a shot of the chart read back in the page (draw the PNG on a canvas), counting pixels of either line's colour inside the figures' box (across from getBBox, up and down 9 px over the baseline and 3 under). Launch Chrome with `--disable-lcd-text`: subpixel fringes on dark figures read as orange and blue otherwise.
- `.local/cards-shots/live-fixes-2/red.sh <ui|runtime> "<sources>" <tests>` puts main's sources back (moving aside a file main has not got) and runs the tests; `shoot.sh <label> <theme> base` and `chunk.sh <label> base` do the same for shots and the chunk.

## Gotchas

- A chart test whose values all sit below the top gridline misses the cramped top of the drawing: give one a round maximum (it lands on the top gridline, 22 px from the top), and one value just under it.
- nwsapi (jsdom) cannot read a relative selector list in `:has()` (`:has(+ a, + b)`); `test-styles.ts` swallows the throw, so a cascade test silently stops seeing the rule. Split it into two selectors.
- A recipe's `vary` is one line of at most 280 characters (`recipes/index.ts` `recipeProblems`); longer, the recipe set fails to load and every `ui_show` test fails, not just the recipe's.
- A rendered string that looks like a class built by interpolation (`` `uc-...${x}` ``) fails `styles/cards.test.ts`, even for an id: name ids without the `uc-` prefix.
- A random-layout property test must keep faces 2 px apart: two faces within a pixel of each other clash on their own, with no layer involved.

## Current retrieval

- an internal note
- [UI cards: touch targets, focus, semantics and tone contrast](../../../concepts/projects/ui-cards-accessibility-and-tone-contrast.md)
- an internal note
- [UI cards: picture viewer, deck, fan, phone strip, flashcards and motion](../../../concepts/projects/ui-cards-viewer-deck-and-motion.md)
