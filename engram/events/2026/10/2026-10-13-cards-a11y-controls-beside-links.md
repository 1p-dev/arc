> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Cards: a choice's radio and a deck card's open button are controls beside their links; focus stays as a card locks (lane cards-a11y)

Lane file: an internal plan. Branch `lane/cards-a11y`, code commit `b01000383` on `main` at `52ce7502e`, not merged or deployed. The five gaps of the cards' accessibility audit, against `dev-skills/accessibility`.

## What a future agent must know

- **ChoiceCards' option is not the radio any more.** The row (`.uc-choice`) is a plain `div` with `data-checked` and `data-disabled`; the `role="radio"` or `checkbox` is an empty `span.uc-choice-control` laid over the row (`position: absolute; inset: 0; pointer-events: none`), named by the row through `aria-labelledby`, a sibling of every link and button in the row. The row keeps the pointer's press and gives the radio the focus. A test or shooter that picks an option clicks the row (or `getByRole("radio")` for the keyboard path); clicking the radio with a real pointer hits the row under it. Stylesheet selectors read `data-checked` / `data-disabled`, never `aria-checked` on `.uc-choice` or `.uc-sel` (`.uc-sel` is ChoiceCards' alone).
- **A deck card is a `role="group"` named by its place** ("Card 2 of 8", plus its mark), round a native `button.uc-rcard-open` laid over it and named by the face's heading, else its first words (read from the deck's faces at the press that opens the fan, `faceTitle` in `CardStack.tsx`). `aria-pressed` is on that button; `data-open` marks the opened card for CSS (the old `[aria-pressed="true"]` card selectors are `[data-open]`). Focus that used to go to a card goes to its open button (`focusCard`). Choose, links and marks are siblings of the button. A phone strip card that only shows is a group named by its words and place and takes the keyboard itself.
- **Still open: the closed deck is a button holding the faces** (`<button class="uc-deck" aria-label="Open …">`, `CardStack.tsx:866`). The fix is the fan's pattern (an open button over the deck, the faces beside it and `aria-hidden`), left for a lane that can re-measure the fan's open start, since the deck's `onPointerDown={buildFan}` is what the fan-motion lanes timed.
- **The chat mount keeps focus as a card locks** (`chat/UiCardEntry.tsx`): it tracks the last focused element inside the card, and when the card goes read-only and that element was disabled, hidden or unmounted, focus moves to the answered tag, else the card's heading (given `tabindex=-1`), never to the page. Focus the person moved elsewhere is left alone.
- **The answered word is said through the card's always-mounted footer region** ("<title>: answered" or "closed"), only when it happens in front of the person; `AnsweredTag` is no live region. VaultField keeps an empty `role="status"` and fills it on a capture, the drawn words `aria-hidden` meanwhile. Metadata only so far: no screen reader has heard either.
- **The viewer's Zoom out is `aria-disabled` at the fitted size, not `disabled`**, so pressing it back to fitted keeps the focus and the dialog's trap. A control that can disable itself under its own press should do the same.

## Parity and checks, for reuse

- At rest the new controls draw nothing; 289 shots of the recipe, fan, flashcards and viewer galleries (1280 and 390, light and dark) showed nothing moved. Keyboard-focus shots (48 pairs) showed the option's and the card's rings where they were; the only intended visible change is that Zoom out is a Tab stop at the fitted size. The viewer run waited for the coordinator's go: on 2026-10-13 the orchestrator took browser runs over (one browser at a time, slotted by the coordinator).
- **Zoom out with `aria-disabled` draws as it did with `disabled`**: the lightbox's own rule covers both states (`.ui-card.uc-lightbox .uc-btn:is(:disabled, [aria-disabled="true"])`), and the generic `.ui-card .uc-btn:disabled` look loses to the later lightbox rule of the same specificity. Elsewhere, a `.uc-btn` moved from `disabled` to `aria-disabled` would lose the generic muted look (`components.css`, the `:disabled:where(:not([aria-busy]))` rule) unless its selector takes `[aria-disabled="true"]` too.
- The recipe `pick-one` is a ChoicePicker (Radix radios), not ChoiceCards; `rows-that-open` and `checklist` are ChoiceCards with links and with checkboxes.
- Noise to expect when comparing two builds' shots: the first browser context of a shooter run can rasterise single glyphs differently (seen at the recipes' 390 light and the flashcards' 1280 light, in different runs); the fan's rotated deck edges vary by up to about 20 pixels between two runs of one build. Reshoot and compare a build against itself before calling a difference real.
- `ui/dev-cards/gallery-fan-motion.measure.mjs` caches outside pictures in `<out>/../net-cache`; a cold cache let the first deck shot draw without its picture. Fill or copy the cache for both builds first.
- `ui/dev-cards/gallery-viewer-min.shoot.mjs` is light only; `.local/cards-shots/a11y/parity/viewer-shoot.mjs` is a copy taking `VM_THEME` and `VM_PICTURES`.
- Preview servers started from a script as a Claude Code background task, each `vite preview` under `timeout --foreground`, stopped cleanly through the task handle (TaskStop); no `kill` needed.
- The orchestrator's rule of 2026-10-13 for lanes: every typecheck and vitest run under `scripts/lock.sh run test-runner`, targeted files only, `--maxWorkers=1`, never a full suite. The lane's 51 targeted files (touched tests, importers of the six changed components, and cards tests asserting on the moved roles) passed 559 of 559 at `--testTimeout=20000`; `CardStack.strip.test.tsx` and `CardStack.flashcards.test.tsx` took 86 s together at load average 7.
- Chunk: 75,910 B gzip at the lane's head (limit 76,800 B); the lane costs about 336 B.

## Current retrieval

- an internal note
- [UI cards: touch targets, focus, semantics and tone contrast](../../../concepts/projects/ui-cards-accessibility-and-tone-contrast.md)
- [UI cards: picture viewer, deck, fan, phone strip, flashcards and motion](../../../concepts/projects/ui-cards-viewer-deck-and-motion.md)
