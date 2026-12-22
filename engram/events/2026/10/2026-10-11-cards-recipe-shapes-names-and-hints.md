> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The a2ui recipes are named by the shape of the card, with a hint (ruling 75, lane cards-recipe-shapes)

2026-10-11. Lane file: an internal plan. Not merged or deployed at the time of writing.

## Why

The steering diagnostics (lane cards-steering): when a model skipped a card for a week, a timetable, a changelog or an import, it said no recipe name gave it anything to reach for ("nothing under to read sounds like a timetable", "schedule sits under to ask, so it read as a form"). A kind name pigeonholes (accommodation fits hotels only); a shape name generalises (tabbed detail fits a hotel, a release or a day per tab).

## What a future agent must know

- **The names.** stays is picture-tiles, accommodation tabbed-detail, places rows-that-open, products product-tiles, results linked-rows, flights route-rows, compare spec-table, stats figures, status progress, steps checklist, cooking method-card, menu sections, gallery pictures, deck fanned-cards, detail one-thing, schedule time-slots, options pick-one, question one-tap, confirm yes-or-no, form fields, plan-review plan-to-approve. The files are `runtime/assets/ui-cards/recipes/<new name>.json`; the fixtures under `runtime/src/ui-cards/recipes/fixtures/` follow (`<new name>.<case>.json`).
- **The one table of old names** is `runtime/src/ui-cards/recipes/renames.json`, read through `renames.ts` (`RECIPE_RENAMES`, `renamedRecipe`, `currentRecipeName`). JSON so the chat's tests read the same table (`ui/src/components/ui-cards/chat/frame.test.ts`). Its readers: migration `2026-10-10-ui-cards-recipe-shapes` (renames `recipe_json.name` on every stored card, `filled` kept), `ui_show` (an old name is taken for one release and answered with the new one, with `recipeRenamedHint` in the result: a first line on a recipe fetch, a `hint` field on a shown card, prefixed to a refused fill's hint), the store's `recipeOf` (a row the previous image writes in a rollback still reaches the chat under the new name), the transcript rebuild (an old chat's `recipe` and `details.fill.recipe`), the retired-key refusal and the fluency harness.
- **Names that stay.** Template names that were never a recipe's (`choice-cards`, `option-list`, `user-prompt`, `hotels`, `restaurants`, `events`, `items`, `people`, `recipe`) are left on the cards shown before recipes. The chat frames `choice-cards`, `yes-or-no` and `fields` (`frame.ts`, `FRAMED_RECIPES`, pinned to the table in `frame.test.ts`). `getRecipe` knows only the current names; an old name is resolved by the caller that can meet one.
- **The hint.** Each recipe file carries `hint`, one line under 50 characters naming the kinds it shows (`fanned-cards`: things to leaf through; `time-slots`: days of timed entries, to show or pick) (`RECIPE_HINT_MAX_CHARS` 49, checked when the set loads). The recipe stays the one owner of its words. `when` lines that name another recipe use the new names; the line cap went from 240 to 280 for it (linked-rows' is 260).
- **The nano's list.** `renderRecipeList` takes `{ name, hint }` and writes `Recipes: name (hint), ...; ...`, grouped by `RECIPE_SHAPE_GROUPS` (index.ts, the one owner of the order): things with a picture, facts and a page first, then fares, specs, figures, progress, methods, days, pictures and one thing, the recipes that ask last; groups split by "; " with no labels. A recipe in no group is listed after them all, in a group of its own. The grouping is lane cards-steering's from its round 23 (under the old names, with an interim `shape` field the hint replaced); the use groups (`recipeUse`, `RECIPE_USES`) are gone. Bytes: the list 902, the section 3,983 (main had 3,597), the sandboxed section 422 (`ui-cards-section.test.ts`, `platform-tests/unit/prompt-builder-bytes.test.ts`, both with the 4,000 ceiling). The first hints put the section at 4,065, so the hints were tightened; labelled groups ("things with a picture, facts and a page:", "other shapes:", "to ask:") would cost about 63 bytes more.
- **The sandboxed agent's recipes** are fields, one-tap, pick-one and yes-or-no (`SANDBOX_RECIPES`, name order).
- **Data keys did not change.** route-rows still takes `flights`, picture-tiles `stays`, linked-rows `results`, product-tiles `products`: the fill's contract and the pixels are the same.
- **Shipped skills named recipes by name** (attachment, coding-router, email-connect, provider-setup, slack-connect, voice-setup, agent-sandboxed); they use the new names. A future rename must grep `runtime/assets/skills*` for backticked names before "recipe".
- **Proof.** Pixel parity: every recipe shot alone in `ui/dev-cards/gallery-recipes.html` before and after, 168 shots, compared by pixel (`.local/cards-shots/recipe-shapes/`). Migration: the real runner over copies of two fixture databases (a 0.3.286 tenant and one shaped like dev-host today), `.local/cards-shots/recipe-shapes/tools/migrate-fixture.mts`, output `migration/proof.txt`.

## Gotchas

- `lock.sh run` takes its options before the resource: `lock.sh run --for 10 test-runner "reason" -- cmd`; after the resource, `--for` is run as the command.
- A JS `RegExp`'s `source` escapes `/`, so a check like `re.source.startsWith("(recipes/")` never matches; a rewrite script that relied on it put quotes inside a path.

## Current retrieval

- an internal note
- an internal note
