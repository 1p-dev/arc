> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Cards fan motion: the fan moves on the compositor (ruling 83)

Lane cards-fan-motion (an internal plan (an internal plan, no longer in the tree)), branch `lane/cards-fan-motion`. The operator found the fanned-cards deck's fan-out jerky with many cards. Measured at 8, 12 and 20 cards, desktop and phone, open, close and leafing, under Chrome traces on production builds; then fixed in `ui/src/components/ui-cards/components/CardStack.tsx`.

## What cost the frames

- **Separate x, y and rotate values run on the main thread.** Motion interpolates `x`, `y` and `rotate` keys itself and writes a transform every frame, so the browser paints every moving face again on every frame: 43, 67 and 94 ms of raster per frame on the open at 8, 12 and 20 cards (desktop, software compositing), 112 ms on the close at 20. Motion hands a `transform` string (and `opacity`, `filter`, `clipPath`) to the browser as a Web Animation, which runs on the compositor: raster fell to 4 to 8 ms per frame and the drops went with it (open 4, 16, 27 dropped frames to 0, 0, 1; close 0, 11, 20 to 0, 0, 0). The rule was already in dev-skill `ui-motion` ("write transforms as one string"); CardStack predated it.
- **A Motion element with no `initial` animates on mount from what it reads on the page.** The fan's cards had no `initial`, so each started from transform `none` (the deck's top-card pose) and moved towards its own deck pose for the two frames before the fan opened: the deck's pile snapped into one straight card first, 32, 49 and 89 px or degrees off at 8, 12 and 20 cards. Mount anything that appears in place with `initial={false}`.
- **A layout effect with no dependencies measures on every render.** The deck's tallest-face measure (`getComputedStyle` and `offsetHeight` on every face) ran after every render, including every render while the fan was open: a forced layout of N faces at each state change of the open, leafing and the close. It now measures at rest and in the press that opens the fan. Keep the press measure: the deck's first measure at load was 3 px taller than its faces (247 against 244 at 8 cards), and the fan used the fresh value; dropping it moved the fan 1 px and grew its cards 3 px.
- Not the cause, though listed in the brief: there was no stagger, and no transition on a face's shadow or filter (the shadow is a static inline value; on the compositor it is rastered once per move with the card). No card is wholly off screen at rest, even at 20 cards on a phone (the turn keeps a corner in view).

## Tried and not kept

- `will-change: transform` on the fan's cards while the fan is open: no measurable gain over the compositor move alone, and it keeps each turned card a resampled bitmap at rest (softer text, and the shots at rest no longer match). The compositor promotes a card for exactly the length of its move.
- `contain`: layout per frame was already under 1 ms.

## Still open

- **The scrim's backdrop blur** (`blur(14px) saturate(1.1)`, shared by the fan and the viewer in `styles/components.css`) is recomputed on every frame anything moves above it. In this box's headless Chrome (software compositing, no GPU) it is 35 to 60 ms of drawing per frame at 1280 by 800, and every desktop fan move still drops about 20 frames with it at any count (0 or 1 without it); on a GPU it is far cheaper. An operator decision whether the fan's scrim keeps its blur while it moves.
- **The open's mount**: the press mounts N faces before the first frame (73 to 104 ms on desktop, 184 to 373 ms on the phone profile with the main thread slowed 4 times, at 8 to 20 cards). Unchanged; the move itself is smooth after it.
- The cards chunk is at 76,764 B gzip against the 76,800 B gate (main 76,736 B). Whoever adds to the cards chunk next will have to trim.

## Recipes

- `ui/dev-cards/gallery-fan-motion.measure.mjs`: per move, frames and drops from `requestAnimationFrame` in the page (vsync times), long animation frames, the compositor's drawn and dropped frames from a light trace (`disabled-by-default-devtools.timeline.frame` only), and the work per frame (style, layout, paint, raster, forced layouts, the compositor's draw) from one fully traced run. Outside requests answered from a cache so runs compare.
- `ui/dev-cards/vite.gallery.config.ts` builds one gallery page in production mode; the dev server's React development build drew the twenty faces about four times slower and misled the first measurements.
- Measure before and after back to back per count, under the test-runner lock: other lanes' steering browsers took the load to 30 on six cores and doubled every number.
- To pin "this moves on the compositor" in jsdom, stand in for `Element.prototype.animate` before anything animates in the file (Motion decides once whether the browser can run its moves) and record the keyframes Motion hands over (`CardStack.motion.test.tsx`). Motion passes a delay of `-0`; compare with `Math.abs`.
- Never run `npx prettier` on a ui file: it reformats the whole file (dev-skill `git-discipline` says so; it happened again here and was reverted before commit).

## Current retrieval

- an internal note
- [UI cards: picture viewer, deck, fan, phone strip, flashcards and motion](../../../concepts/projects/ui-cards-viewer-deck-and-motion.md)
