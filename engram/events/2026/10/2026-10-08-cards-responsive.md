> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Cards on a phone: feature pictures lead, FactList decides its own columns, no thin text columns (lane cards-responsive, 2026-10-08)

The operator's booking-style hotel card in dev-host chat `<tenant>` (a row card per hotel: picture beside a details column with a two-column FactList) was not responsive: at 390 px the picture stayed beside the text, the details became a 164 px column, and the facts stacked their values ("Spa · three / restaurants") with each value half a line under its label. Ruling 57: big pictures usually go on their own row at the top of the information. Lane file with numbers, shots and the measure: an internal plan. Branch `lane/cards-responsive`, commits `f9e3b23dc`, `6c6399b76`, `1ce3f1d16`; not deployed.

## The rules now (all in `ui/src/components/ui-cards/styles/components.css`)

- One phone width for the card family: the card's `uic` container at 440 px or narrower (the grid's old 420 px query moved to 440).
- On a phone a Row holding a medium or large feature picture and anything else wraps; the picture takes the first line whole and leads (`order: -1`), what was beside it follows at the full width. Thumbnails (`smallFeature`, the template rows) and a Row of pictures only are untouched. Above 440 the picture stays beside the text at `min(320px, 45cqw)`.
- FactList's root (`uc-facts-wrap`) is its own size container (`container: uc-facts / inline-size`). The list is `auto minmax(0, 1fr)` with `align-items: baseline`, the value a block with its icon inline; `columns: 2` draws four tracks only under `@container uc-facts (min-width: 456px)` (220 px per column of pairs). The prop alone never decides it. In a Row the root takes `flex: 1 1 0%`, because a size container has no intrinsic width and collapses as an auto-basis flex item.
- On a phone a Row of text columns (each holding a body Text) stacks: each column from the second on gets `min-width: 100%`. Not the flex basis: an agent's `weight` is an inline `flex`, which outranks any stylesheet rule.
- On a phone a Grid of tiles carrying words (a body Text or a FactList in a tile) goes to one column; small picture tiles stay two-up (layout-3) and stat tiles two to a row (their rule outranks and follows).
- A Badge after a heading in a Row wraps under it at every width instead of squeezing it (a row card's own rows are `nowrap`, so a long name went to two lines beside the badge).

## Gotchas for anyone testing card CSS in jsdom

- nwsapi 2.2.23 anchors `:has()` at the element's id. Without an id it reads `:has(> a)` as a descendant search (false positives); React ids like `radix-:r2:` throw a SyntaxError; a comma inside `:is()` beside `:has()` does not parse. `components/Row.phone.test.tsx` gives every drawn element a plain id before reading styles, and the stylesheet writes such selectors as separate list items.
- jsdom's `getComputedStyle` settles conflicts by source order, not specificity, so put an override after what it overrides (the tidy place anyway) or the test lies.
- Container queries are not evaluated: `Row.phone.test.tsx` reads the cascade as "wide" (top-level layout rules) and "phone" (plus the bodies of `@container uic (max-width: 440px)` as plain rules), drawing real cards through `UiSurface`.
- A component that measures itself on mount (Disclosure) calls `getComputedStyle` while the injected rules are live; draw such fixtures before inserting the rules.

## Tools

- Measure: `ui/dev-cards/responsive-measure.mjs` (feature pictures beside or above, each fact's baseline delta and value lines, thin text columns under 200 px, heading and badge, grid columns), used by the gallery shooter `ui/dev-cards/gallery-responsive.shoot.mjs` and by `.local/cards-shots/responsive/tools/live.mjs` (read-only live shots of any dev-host chat with `--dist` for a local build; it grows the viewport to shoot a tall card whole, since the chat's inner scroller clips element screenshots to the viewport).
- `ui.cards.get` answers captured from the live chats are in `.local/cards-shots/responsive/live-before/records.json`; the gallery's cases are written from them to the untracked `ui/dev-cards/responsive-cases.json`.

## Open

A feature picture beside text inside a narrow cell above 440 (a two-up tile at 1280) can still leave a thin text column; a `header` picture in a Row has no width of its own (0 by 0, as the medium one was); a tile whose name is plain body Text counts as a text tile.

## Current retrieval

- an internal note
- an internal note
- [UI cards: touch targets, focus, semantics and tone contrast](../../../concepts/projects/ui-cards-accessibility-and-tone-contrast.md)
