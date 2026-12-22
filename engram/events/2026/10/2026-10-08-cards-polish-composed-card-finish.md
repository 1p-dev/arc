> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Cards: a composed card drawn as finished as the demo's (lane cards-polish, ruling 59)

Date: 2026-10-08. Lane file: an internal plan. Branch `lane/cards-polish`.

The operator called the agent's best composed hotel card "close but all a little cramped and dull" (ruling 59). The cause was the renderer, not the agent: a Card's Column spaced every part an even 8 px, h4 under a full-width picture was 14 px, the closing link was an underlined line, the status tones were dull mixes, a header picture was a 21:9 strip. The fix is CSS plus one view line, general rules a recipe needs no marker for:

- **Rhythm** (`styles/tokens.css` `--uc-gap-block` 12, `--uc-gap-tile` 6, `--uc-gap-words` 6, `--uc-gap-line` 4; `components.css` Card section): a Card's body Column carries `--uc-col-gap`; tight pairs (a heading's caption, a badge or overline over a heading, a heading's body) pull up from it. Row cards in a List keep the lists' own lines.
- **Type**: h2 is the demo's 19 px bold panel headline; h3 15/600/1.5, h4 14/600/1.5, h5 13.5/600/1.3; a heading straight under a header picture in a surface card draws at h2's size. The card root sets `letter-spacing: normal` (the app body's -0.011em made every run -0.2 px).
- **Tones**: the four status text colours are the demo's Tailwind 700 (light) and 400 (dark) shades, stated as `rgb()` values, the only colours not derived from the app's variables; `cards.test.ts` allows exactly those.
- **Call to action**: a Link that is the last child of a Card's body Column (not a list row) draws as the demo's primary pill from the Button's own rules, by selector list. Any other Link stays a link.
- **Pictures**: header 16:9 (3:2 on a phone), always `object-fit: cover` (`Image.tsx`); a Row of pictures only in a card's body is one strip; a tile that opens with a feature picture draws it flush to the top (the demo's stay tile, 16 px).

Testing gotchas, for anyone writing a cascade test of the card stylesheet in jsdom:

- `getComputedStyle` drops a `calc()` over `var()` (empty string) but does compute custom properties; it resolves conflicts by source order, not specificity. Test which rules reach a part (`element.matches` against the rule's selectors) and the custom property a column carries, and pin values in `styles/cards.test.ts`.
- With a `:has()` rule in the sheet, a Radix id (`radix-:r0:`) in the document throws on the next style read (Tabs reads styles on mount). Render first, give every element a plain id, then insert the rules (`components/card-polish.test.tsx`, `draw`).

Live proof: chat `<tenant>` in the dev-host live-test project, `<ui-id>`, shot with dev-host's UI and the lane build; shots and pairs under `.local/cards-shots/polish/`. Tools: `ui/dev-cards/gallery-polish.*`, `ui/dev-cards/polish-measure.mjs`, `.local/cards-shots/polish/tools/{live.mjs,pair.py}`.

## Later the same day: the recipes lane's batches (ruling 60)

Every recipe is now a composed card, so these renderer rules carry the recipes to the demo with no marker on any of them (commits `6601bfcb6` to `efc3176e2` on `lane/cards-polish`; numbers in the lane file):

- A choice drawn as cards is framed only when it is the card's one collection and no option, nor its row template, holds a picture (`chat/frame.ts`): the question is framed; stays, a compare and a plan review sit in the reply.
- A composed card heads itself (no chat head over it) when its root column opens with a heading, an overline over a heading, a head row whose first column opens so, or a labelled deck (`chat/head.ts`).
- A price line is an h2 leading a Row with its note, or over it in a Column beside other things: 18/27 at 650, the note 12/500 on its baseline or 11/500 under it.
- A thumbnail beside two lines only (a name and a caption) is 56 px at 10 px; marks in a Row of badges after a name are mini pills; an icon or an icon picture beside a caption takes the caption's size; a Rating in a caption line is 12.5 px; a row's lines are 3 px apart.
- A Button's child Text draws as the Button's label; a Disclosure's facts are the demo's fare rules; a stay drawn through a template takes the stay tile (flush 132 px picture, 16 px corners, 12 px in, lines 4 px apart).
- `ChoiceCards.prompt` (canon) is the footer's words until a pick. The deck's line is the record's summary (`components/card-summary.ts` context from UiSurface). CardHead's line takes inline Markdown lazily from the card chunk, so the eager chat graph carries no ui-cards file outside `chat/`.

Gotchas: a rule that must beat the list rows' caption rule (`:is(...)` takes its highest argument's specificity) needs a column anchor and a later place in the file; a selector that looks into a choice's options must also look into its row template child, where a recipe may put the picture.

## Current retrieval

- an internal note
