> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Cards: the closed deck is no longer a button holding its faces; an empty open control over the top card opens it (lane cards-deck-a11y)

Lane file: an internal plan. Branch `lane/cards-deck-a11y` from `origin/main` at `175b4d797`, not merged or deployed. Closes open item 1 of an internal plan (the accessibility audit of 2026-10-13).

## What a future agent must know

- **The closed deck's DOM** (`ui/src/components/ui-cards/components/CardStack.tsx`): `div.uc-deck-stage > div.uc-deck > (button.uc-deck-open, motion.div.uc-rcard × n)`. `.uc-deck` is a plain `div` that carries `onPointerDown={buildFan}` and `onClick={openDeck}`; it is laid out as the button it replaced (`display: inline-block`, an empty inline block whose baseline is its bottom edge, so the stage is the same height). Each deck card is `aria-hidden="true"` and its face (`.uc-rcard-face`, `FaceBody`'s `still` prop) is `inert`, so a link or button drawn on a face is out of the tab order, the tree and the pointer's reach. The open control is an empty native `<button type="button" class="uc-deck-open">`, first child of `.uc-deck`, `position: absolute; inset: 0` over the top card's box, `z-index: n` inline (the cards are 0 to n - 1), named `Open <label>, <n> cards` (`Open <n> cards` with no label or a label that is the count; `1 card`), with `aria-haspopup="dialog"` and `aria-expanded`. Two refs: `deck` (the faces, measured, the pointer's release target) and `deckBtn` (the control, where focus returns and where Start over puts it on a closed flashcard deck).
- **Unlike the fan's `.uc-rcard-open`, the deck's control takes the pointer** (no `pointer-events: none`). Its click (pointer or keyboard) bubbles to `.uc-deck`. A press on a turned card's edge past the top card's box hits that card (the card itself is not inert, only its face) and bubbles too, so the pointer's press area is exactly what it was. Playwright's `getByRole("button", { name: /^Open / }).click()` and `page.click(".uc-deck")` both still work: a click on a `pointer-events: none` control would have been reported as intercepted.
- **The press build is unchanged**: pointer-down anywhere on the deck builds the fan hidden; the release is checked against `deck` (the div), so a release on the control or any card waits for the click.
- **`faceTitle` skips only what a face hides itself**: the deck's card is `aria-hidden` whole, so the old `line.closest("[aria-hidden=true]")` test would have named every card without a heading by its place alone. It now passes over a hidden element only when it lies inside the card.
- **Selectors that moved**: `.ui-card .uc-deck:focus-visible` is `.ui-card .uc-deck-open:focus-visible`; the stage's ring is `.uc-deck-stage:has(> .uc-deck > .uc-deck-open:focus-visible)::after`. Tests that used the deck's button as the faces' container (`deck.lastElementChild`, `deck.querySelectorAll(".uc-rcard")`, `deck.contains(...)`) go through `deck.closest(".uc-deck")`. A shooter that focuses the deck focuses `.uc-deck-open` (`ui/dev-cards/gallery-live-fixes-2.shoot.mjs` was moved to it in this lane); a click on `.uc-deck` or on the role `/^Open /` still lands. A shooter that looks for the fan's opened card reads `.uc-rcard[data-open]`: `aria-pressed` is on the card's open button since lane a11y (`gallery-live-look.shoot.mjs` was moved to it in this lane).

## Checks, for reuse

- The lanes' rule of 2026-10-13: everything under `scripts/lock.sh run test-runner`, targeted files, `--maxWorkers=1`, each command within 600 s. `lock.sh run --wait <seconds>` bounds the queueing; `.local/cards-shots/deck-a11y/queue.sh <run-secs> "<reason>" -- <cmd>` retries with a ceiling that shrinks so wait plus run fits the cap, and `round.sh` runs several checks in one hold.
- jsdom has no keyboard activation: a focused native button answers Enter and Space with a click that no pointer-down came before (`detail` 0), which is what the keyboard test fires. `@testing-library/user-event` is not installed in `ui/`.

## Current retrieval

- an internal note
- [UI cards: touch targets, focus, semantics and tone contrast](../../../concepts/projects/ui-cards-accessibility-and-tone-contrast.md)
- [UI cards: picture viewer, deck, fan, phone strip, flashcards and motion](../../../concepts/projects/ui-cards-viewer-deck-and-motion.md)
