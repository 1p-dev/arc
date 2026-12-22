> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# What draws nothing is a stylesheet rule: empty disclosures, empty row details and headings over empty lists (lane cards-row-details-2)

2026-10-11. Lane file: an internal plan. Commit `74ba734cf` on `lane/cards-row-details-2`, from `main` at `67efd5cb1`; not merged or deployed at the time of writing. Supersedes the renderer part of `2026-10-11-cards-row-details-disclosure-empty-and-words.md` (the MutationObserver in `reveal.ts` is gone).

## Why

A recipe's fixed heading stood over a list the data left out: method-card's "Ingredients" over a how-to with none, one-thing's "Cons", "Sources" and "Where to buy" over nothing, a menu section or a day of lessons with no rows. And lane cards-row-details' observer for ruling 79 cost 404 B gzip in the cards chunk, which that lane did not measure, leaving `main` at 77,185 B, 385 B over the 76,800 B gate.

## What a future agent must know

- **One CSS block in `ui/src/components/ui-cards/styles/components.css`** (after `.uc-disc`) makes what draws nothing take no box:
  - a Disclosure or a ChoiceCards row detail whose body holds only layout (`.uc-column`, `.uc-row`, `.uc-list`, `li`, `.uc-grid`, `.uc-facts-wrap`);
  - an overline Text directly over an empty List, Grid, ChoiceCards or FactList;
  - the empty list itself;
  - a column or row that is only the two.

  It rests on every view with nothing to show rendering no element: Text, Link, Image, Badge, Rating and Mark already did. Now a ChoiceCards with no options draws an empty `.uc-choices-wrap` with no rows and no footer (the read-only pick under a table's columns too, its row folding on `:empty`), and a FactList with no facts draws no `<dl>`. A new view that draws an empty wrapper for "nothing" breaks this: render no element, or an empty one with no children.
- **Only an overline is a heading.** An h4 name over an empty strip of pictures stays, and so does an overline over a figure.
- **The cards chunk is at 76,790 B gzip, 10 B under the gate.** CSS is not in the gate, so a rule in the stylesheet is the cheap way to change what draws. The next lane that adds to the views must make room first; the big levers are in an internal plan. Always run `host/gates/measure-chunk.mjs` on a `vite build` of the lane before calling a view change done.
- **Testing a `:has()` rule in jsdom.** Injecting the stylesheet does not work. jsdom's nwsapi 2.2.23 scopes `:has()` by the tested element's id: it throws on Radix's colon ids (`radix-:r0:`), which Radix's own `getComputedStyle` calls hit on every commit, and with no id it reads `:has(+ x)` against the whole parent rather than the next sibling. `ui/src/components/ui-cards/components/test-styles.ts` reads the rule's selectors from `components.css` and matches them against an element and its ancestors, giving each a plain id for the match (`drawn(el)`, `hiddenByRule(el)`). A plain `:has()` with no combinator, and the sibling form on elements with plain ids, work in jsdom.

## Verification recipe

The cases: `cd runtime && node --import tsx ../ui/dev-cards/make-section-headings-cases.mts <heads.json>` and `make-row-details-cases.mts <rows.json>`, joined into one file for `make-recipe-cases.mts --extra`. Then vite from `ui/` and the shot script in batches of about ten under `timeout 590`. For before shots in the same worktree, check out `main`'s view and style files (`git checkout <base> -- <files>`), shoot, then `git checkout HEAD -- <files>`; vite picks the files up.

Parity for full fills: compare the measure files, and for sub-pixel certainty `.local/cards-shots/row-details-2/tools/rects-set.mjs <base> <ids> <widths> <out.json>`. It loads each case alone on a page and dumps every element's fractional box and `display`; 50 of 50 case widths were identical here. Pixel diffs mislead: a case lower on the gallery page moves a fraction of a pixel when the cases above it shrink, which changed one card shot's rounded height by 1 px with identical boxes.

## Current retrieval

- an internal note
