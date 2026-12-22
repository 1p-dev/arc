> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The fanned-cards recipe is retired; the deck component stays (ruling 84, lane cards-retire-fan)

2026-10-11. Lane file: an internal plan. Not merged or deployed at the time of writing.

## Why

fanned-cards drew no call in steering rounds 28 to 31 while every photo ask went to `pictures`, so by ruling 81 the recipe was retired (DECISIONS 84). The deck component (`CardStack` and its canon entry) stays for a card an agent composes with the `ui-cards` skill.

## What a future agent must know

- **The set is 20 recipes.** `runtime/assets/ui-cards/recipes/fanned-cards.json` and its three fixtures (`runtime/src/ui-cards/recipes/fixtures/fanned-cards.{cars,demo,without-pictures}.json`) are gone. `RECIPE_SHAPE_GROUPS` has `["pictures", "one-thing"]` where it had the fan between them.
- **Retired is not renamed.** `runtime/src/ui-cards/recipes/renames.json` has a second table, `retired` (`"fanned-cards": "pictures"`, `"deck": "pictures"`), read through `renames.ts` (`RETIRED_RECIPES`, `retiredRecipe(name)`, which folds case and separators: "Fanned Cards", "fanned_cards", "Deck"). `deck -> fanned-cards` left the `renames` table, so `deck` is no old name of anything now.
- **What `ui_show` answers.** A fetch or a fill under either name is refused: `{ error: "ui_invalid", errors: [{ path: "/recipe", message: 'the recipe "fanned-cards" is retired', hint: '"pictures" for a set of pictures, the ui-cards skill for a composed deck' }], hint: recipeRetiredHint(name, "pictures") }`, the hint reading `The recipe "fanned-cards" is retired. For a set of pictures start from the "pictures" recipe; for a deck to leaf through, load the ui-cards skill and compose it from components.` (`runtime/src/agents/tools/ui-show.ts`, `noSuchRecipe`). A sandboxed agent never had the fan, the pictures or the skill, so it gets its ordinary refusal with its four recipes. A composed card that names fanned-cards beside its components is shown, the name dropped as any recipe name there is.
- **A stored card keeps its spec and draws as before.** The store, the media resolution, the chat's frame rule, the Telegram projection and the rebuild never read the recipe asset for a stored card; the rebuild draws a filled card from the card its `ui_show` result kept (`details.fill`), which every fill has carried since the fill shipped (`b9dd79a0b`, 2026-10-09), so no stored fan card depends on the asset. The name on the card stays as a historical label (`recipe: { name: "fanned-cards", filled: true }`); the chat frames nothing by it (only choice-cards, yes-or-no and fields are framed).
- **The one label that differs.** A card filled when the recipe was still called `deck`, on a tenant that has not booted migration `2026-10-10-ui-cards-recipe-shapes`, now keeps `deck` (the table no longer maps it), and the store and the rebuild read `deck`. Before, it would have become `fanned-cards`. Drawing is the same.
- **The fixture for such a card** is `runtime/src/ui-cards/fixtures/retired-fanned-cards.json`: the call, the result, the details and the record the real `ui_show` stored for `{ recipe: "fanned-cards", data: <its sample> }` on main at 80e8219ce, the last build with the recipe. Read by the store, rebuild, projection and ui_show tests, the chat's frame test, the deck tests in `ui/` (`UiCardEntry`, `Row.strip`, `row-without-picture`) the fan-motion gallery (`gallery-fan-motion.tsx`, whose deck's DOM is the same as when it drew the recipe's built case) and the clickable gallery's deck case. It cannot be regenerated (the recipe is gone); its maker is `.local/cards-shots/retire-fan/tools/stored-fan.mts`, whose `check` mode re-reads the two fixture databases through any tree.
- **Bytes.** The recipes line 867 to 801 and the cards section 4,040 to 3,974 on main at 6be508c95 (after ruling 85; 4,149 to 4,083 before it), the sandboxed section 422 unchanged, the fluency harness's recipe set 4,676 to 4,610 bytes a first request, still 189 cells (no harness cell named the fan).
- **What stays and names the deck.** The `ui-cards` skill's line "Use the deck for eight to twenty similar things with a picture each, to browse one at a time rather than compare" (the component, not the recipe); the harness's `expect` sets that accept a `CardStack`; `CardStack.test.tsx`, `CardStack.motion.test.tsx`, `deck.test.tsx` (now an inline composed deck that picks) and the fan-motion gallery.

## Gotchas

- A lane worktree fails `runtime/src/ui-cards/media.routes.test.ts` at collection with `Cannot find module '<worktree>/runtime/stream' imported from .../vitest/dist/module-evaluator.js`, on the unchanged base as well; the same file passes in the main checkout (6 of 6). Its cause was not isolated (the test imports `node:stream` and the gateway's HTTP handler graph). Run that file from the main checkout until someone finds it.
- When main moves under a lane that has not committed yet, `git stash push -u`, `git merge --ff-only main`, `git stash pop` brings the lane up without rewriting anything; a conflicting pop keeps the stash entry, so drop it by its message once resolved.

## Current retrieval

- an internal note
- an internal note
- [UI cards: picture viewer, deck, fan, phone strip, flashcards and motion](../../../concepts/projects/ui-cards-viewer-deck-and-motion.md)
