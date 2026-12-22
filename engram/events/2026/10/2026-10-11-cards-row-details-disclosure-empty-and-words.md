> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A row's disclosure says the data's words, else Details, and draws nothing when empty (lane cards-row-details)

2026-10-11. Ruling 79 in an internal plan. Lane file: an internal plan. Commit `7745e78cb` on `lane/cards-row-details`; not merged or deployed at the time of writing.

## Why

On the route-rows recipe every fare carried a fixed "Fare rules" Disclosure, drawn even on a fare that came with no rules: the operator saw a chevron and a label opening onto nothing. The operator: not shown when there is no content, and used for any information about the row (bags, a note, conditions), not fare rules only. The same check found rows-that-open growing an empty 10 px gap under a picked place with no hours and no links.

## What a future agent must know

- **route-rows' disclosure words are data.** `summary` binds a per-row `detailsLabel`; the body is still the row's `rules`, a list of `{ label, value }` facts that can hold anything about the row (Bags, Changes, Note). The data keys a fill already used still work. The sample says "Fare rules" on each fare, so the recipe draws as before.
- **The fill gives neutral words** (`withNeutralLabels` in `runtime/src/ui-cards/recipes/fill.ts`, which replaced `withPageLinkLabels`): "See the page" on a Link whose label binds `link` beside a page the data gives, and "Details" on a Disclosure whose summary binds `detailsLabel` and whose body reads something the data gives. With nothing to open there are no words, so the view draws nothing. The agent's words win. The transcript rebuild (`rebuild.ts`) calls the same function. A new recipe with a disclosure under a row should bind its words to `detailsLabel` so it gets the same; `recipes.test.ts` refuses a literal Disclosure summary in any recipe and names the recipes that open anything under a row (route-rows and rows-that-open today).
- **The renderer draws nothing for an empty body.** `useHeightReveal` in `ui/src/components/ui-cards/components/reveal.ts` also returns `empty` (`useNothingDrawn`, `drawsNothing`): the body shows no words and no picture, icon, sound, frame or control, outside anything itself `hidden`. A Disclosure and a ChoiceCards row detail then carry `hidden`, the body staying mounted and watched by a MutationObserver, so it comes back when an update fills it. This holds for composed cards too. A FactList with no facts, a Link with no address, a Text with no words and a Row of those all count as nothing.
- **Still open:** literal headings over a list the data leaves out (method-card's "Ingredients", one-thing's "Cons" and "Sources") draw over nothing; not part of ruling 79, left for the coordinator.

## Verification recipe, and a note on pixel parity

`cd runtime && node --import tsx ../ui/dev-cards/make-row-details-cases.mts <out.json> && node --import tsx ../ui/dev-cards/make-recipe-cases.mts --extra <out.json>`, vite from `ui/` on a free port, then `.local/cards-shots/recipes/tools/shoot-gallery.mjs` in batches of about eight recipes under `timeout 580`. The first page load after vite starts can time out while vite re-optimises its dependencies; load the gallery once (one recipe, one theme) before a batch.

Pixel diffs alone are not a parity verdict on a busy box. Two shots of the same build differed by up to 33,090 px (1280, the picked-row case) and 75,205 px (method-card's section shot) at a channel delta of 243, as one-pixel shifts of whole bands of rows (`.local/cards-shots/row-details/tools/shift.mjs` finds them), far beyond the "picture box, delta 4" variance lane cards-recipe-fixes saw. Compare the measure files the shot script writes beside each shot (`<id>-<width>-<theme>.json`: the box and every text's position, size and style): identical measures and an identical pixel shot of the recipe itself were the parity evidence here, and a reshoot (`after-2/`) shows the variance envelope.

**Superseded in part (2026-10-11, lane cards-row-details-2):** the renderer no longer uses `useNothingDrawn` or the `hidden` attribute; the same behaviour is a rule in `components.css`. See `2026-10-11-cards-row-details-2-headings-and-empty-boxes.md`.

## Current retrieval

- an internal note
