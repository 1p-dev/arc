> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The status phase spins, the answered detail folds, the product picture is square (lane cards-settle-69, 2026-10-09)

Rulings 69 and 70 settled three of ruling 67's judgement calls on the demo's side. Lane file: an internal plan (measurements against the demo, frames, live evidence, open items). Branch `lane/cards-settle-69` from `main` at `8722e8a7d`; commits `0d0c5034c` (spinner), `bb22f5e8d` (fold), `1f6451b98` (square product picture).

## What changed

- **A vertical Stepper's current phase is the demo's spinner.** It reuses the cards' one spinner (`Spinner` in `ui/src/components/ui-cards/components/Button.tsx`, `.uc-spin`, `uc-spin` 0.8 s linear, 1.6 s under reduced motion) at `data-size="xs"` (10 px, the demo's `.spin-wrap.xs`) inside the 20 px info ring. It turns only while its card is busy: `motion.css` stops the arc in any surface with no `.uc-badge[data-busy="true"]` (the status recipe binds `/state/busy` to that pill) and in a list not marked `data-live` (live surface, on screen, visible tab; `useOnScreen`, now in `components/motion.ts`, shared with the pill's pulse). A settled card draws the same arc still. The card stylesheet still has exactly two infinite loops (`styles/cards.test.ts`).
- **A picked row's detail folds once the card is answered or closed** (`ChoiceCards.tsx`: `opened` is null when `answered` is set), with the move it opened with (`reveal.ts`, 270 ms, bounce 0, whole pixels; instant under reduced motion), and shows again on a reopen. The fold is held: `useHeightReveal(open, duration, hold)` calls `keepInPlace` (`ui/src/lib/keep-in-place.ts`) after every height it writes while closing, so the card's top stays on screen and a thread at its bottom grows its spacer (`data-thread-spacer`) by the folded height. Only the answer's fold holds.
- **A product's picture is square and filled.** The products recipe's Image is `variant: "largeFeature", fit: "cover"`. A tile opening with that pair (fit authored: `Image.tsx` sets `data-fit` only when the card gives `fit`) draws it square at the tile's width, flush, covering from the centre; the stay band (132 px) keeps every other tile picture, including the default variant the skill's stays example uses.

## Gotchas a future lane will meet

- `scripts/lock.sh run` takes `--for` before the resource name; after the reason it is run as the command and the real command never runs.
- jsdom 20 matches `:has()`, `:is()` and compound `:not()`: a test can read a rule's selector from a card stylesheet and match it against the DOM the real `UiSurface` draws (`Stepper.test.tsx`'s stop rule, `product-picture.test.tsx`'s band and square).
- A height that animates over time needs `keepInPlace` on every frame (the Tabs switch corrects once, in a layout effect).
- `largeFeature` is the Image view's default variant, so a rule keyed on it alone reaches every composed tile that leaves `variant` out.
- On dev-host, a card's answer moves the thread before any fold: the sent preview (136 px) becomes the 36 px answer bubble when the record turns answered, and a thread at its bottom drops everything above by 99 px in that frame. Not this lane's; recorded as open item 2 in the lane file.
- dev-host's runtime keeps the old products recipe (`fit: "contain"`) until the merge; the live proof filled it for real through `ui_show { recipe, data }` and rewrote only that prop in the `ui.cards.get` answer (`.local/cards-shots/settle-69/tools/live-settle-69.mjs`).

## Numbers

- Spinner against the demo, 1280 and 390, light and dark: 10 by 10 centred in the 20 px ring, the same arc (7.5 px across, 1.25 px stroke), info colour `rgb(60, 131, 246)` against the demo's `rgb(59, 130, 246)`, 0.8 s linear; 447 to 453 °/s per frame against the demo's 445 to 453; reduced motion 1.6 s in both.
- Fold: gallery 62 → 0 px, 95 per cent by 263 ms, 0 px of movement above the card; live on dev-host 63 → 0 px from 725 to 1077 ms after the press, 0 px of movement above it, the thread's spacer 0 → 63.
- Product tile: 355 by 355 at 1280, 370 by 370 live at 390, against the demo stay's 374 by 132.
- Chunk 75,188 B gzip before, 75,357 after (+169), gate 76,800. UI 80 files, 866 tests; runtime 6 files, 299 tests.

## Current retrieval

- an internal note
- an internal note
- [UI cards: thread and mount stability](../../../concepts/projects/ui-cards-thread-and-mount-stability.md)
