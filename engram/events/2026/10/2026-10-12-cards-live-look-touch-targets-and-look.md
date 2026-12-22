> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Cards: 44 px presses on a touch screen, unticked box edges, and the other look faults of the 2026-10-12 live check (lane cards-live-look)

Lane file: an internal plan. Branch `lane/cards-live-look`, commits `b359658f9` (answer bubble verdict, heading numbers), `026ce1c41` (stylesheets), `b67115820` (gallery); the skeptic's round 3: `fa06e98a7` (ring on an opened card), `0dcceeed9` (figures), `a79cb5688` (gallery). The live check: an internal plan.

## What a future agent must know

- **Touch targets live in one block**: `components.css`, "Touch", under `@media (pointer: coarse)`. Every small control gets a `::before` layer of `max(100%, 44px)` square centred on it; nothing is drawn differently at rest and nothing changes for a mouse. A new control class that can be pressed must join that selector list. `::before` is free on all of them; `::after` is the pill backing's (`surfaces.css`).
- **The measured pill (`Button.tsx`, `.uc-btn-measured`) clips with overflow**, which would clip the layer too; on a coarse pointer it is `overflow-x: clip; overflow-y: visible`. Keep that pairing if the pill's clip changes: `hidden` cannot pair with `visible`, `clip` can.
- **The segmented track's touch rule is in `surfaces.css`** (the track is written only there, `cards.test.ts` holds it): the row's padding grows to 8 px and a negative margin gives it back, the thumb's inset follows, so items' layers fit inside the row's clip and the pill is drawn as before.
- **Tick and radio rows are 44 px tall on a touch screen** (the label padded, the box on the first line): a positioned layer on a box 28 px from the next row would cover that row's box. This is the one layout change on phones, flagged to the operator as open.
- **Scrollers scroll only sideways under a coarse pointer** (`.uc-table`, a horizontal `.uc-list`: `overflow-y: hidden`): a layer reaching past a scroller's edge would otherwise make it scroll up and down.
- **Focus on the scrim is the scrim's light colour** (`.ui-card:is(.uc-overlay, .uc-lightbox) :focus-visible`): the card's soft ring (30% of the ring colour) is 1.4:1 there. **But not on an opened card**: its controls (Not yet, Knew it, Choose, links) sit on the card's surface, white in light, where white is 1:1; `.ui-card.uc-overlay .uc-rcard :focus-visible` gives them the theme's full `--uc-ring` (14.6:1 light, 7.8:1 dark). A new surface drawn inside the overlay needs the same: check a ring against what it is drawn on, not against the scrim.
- **A row card keeps only a figure on one line at its end**: `Text.tsx` marks `data-figure` (12 characters or fewer, or 24 or fewer with a digit, currency sign or percent), and `components.css` holds `.uc-text[data-figure]:last-child`; a position-based rule let a sentence after a Text or a Column run past the card. A figure or a column of figures leading a row keeps its width (`flex-shrink: 0`), else a long sentence squeezes "1." to "1" over ".".
- **`--uc-edge`** (`tokens.css`) is the edge of a control with nothing else to show it is there: unticked boxes, radios, upcoming steps. 4.0:1 light, 3.8:1 dark against the card; `styles/live-look.test.ts` computes it from `index.css` and `figma-tokens.css`, so a palette change that breaks 3:1 fails there.
- **A picture that opens draws its focus ring inside its box** (`.uc-img-open:focus-visible::after`): the box clips, so an outline outside it is never seen.
- **Inline Markdown has no block syntax**: `Text.tsx`'s `remarkInline` turns off micromark's block constructs for headings, captions, overlines and helper lines, so "1. " stays words. A body Text still parses lists.
- **The answer bubble's verdict** is `answerVerdict` in `UiResponseCard.tsx` over `revealVerdict` in `chat/quiz.ts` (parity-tested against the canon's `readChoiceReveal`); `describeUiResponse` is untouched.
- **Column carries `data-align`**: a pill, link or icon in a column is put at the start only when the column has no align.
- **jsdom's computed style follows source order, not specificity**: a cascade test (`Row.phone.test.tsx`) reads a later, weaker rule over an earlier, stronger one. Put a rule after the base rule it overrides, as Chrome and jsdom then agree.
- **Gallery measuring gotchas**: a Playwright element screenshot taller than the viewport resets the emulated metrics and drops `(pointer: coarse)`, so measure before shooting and shoot in a tall viewport; elementFromPoint returns null off screen, so scroll each control into view before probing it. `ui/dev-cards/gallery-live-look.shoot.mjs` does both.
- **jsdom computes no `var()` in a colour**: `outline-color: var(--x)` reads as empty, so a cascade test of a colour substitutes the theme's values first (`styles/live-look.test.ts`).
- **Room**: the lane used 200 B gzip of the cards chunk (73,980 to 74,180 B after the skeptic's round); 2,620 B left under 76,800.

## Current retrieval

- an internal note
- [UI cards: touch targets, focus, semantics and tone contrast](../../../concepts/projects/ui-cards-accessibility-and-tone-contrast.md)
