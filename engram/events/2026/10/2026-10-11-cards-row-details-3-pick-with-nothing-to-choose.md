> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A recipe fill drops a pick whose list the data leaves out (lane cards-row-details-3)

2026-10-11. Lane file: an internal plan. Commit `eeab23f8c` on `lane/cards-row-details-3` from `main` at `d0f4c2443`; not merged or deployed at the time of writing. The coordinator's ruling on lane cards-row-details-2's open item 2: ruling 68's "leave out what you lack" applies to actions too.

## Why

one-thing filled for a product with nowhere to buy it kept its final action `choose`, so the card waited for a pick among no offers. Since an empty choice draws no footer (lane cards-row-details-2), there was nothing to press, and the agent's turn ended waiting for an answer nobody could give.

## What a future agent must know

- **`fillRecipe` drops such an action** (`runtime/src/ui-cards/recipes/fill.ts`, `nothingToPick`). It takes out a final action, whoever named it (the recipe or the agent), when two things hold: every component answering with it is a selector with bound options, and the data gives none of them an option (the list is missing or empty, in every item a template draws). Its selectors lose `action` through `withoutDroppedPicks`, the card's final actions shrink, and it is a display (`wait` false) unless the agent passed `wait: true`. The result's details keep the shown final actions, so the transcript rebuild draws the same display.
- **A Button keeps its action.** pick-one and checklist answer with a Button that submits a picker or a list. The fill cannot tie a Button to a list, so those still wait when their list is left out. A selector with literal options also keeps its action.
- **The recipes' instructions did not change** (the coordinator's call). The nano, the hints and the byte pins are untouched.

## Verification

`fill.test.ts` ("drop a pick whose list the data leaves out", "keep a pick that has options anywhere", "keep an action a Button answers"), `rebuild.test.ts` (the display rebuilt with and without details) and `scripts/probes/ui-cards-fluency/tasks.test.mjs` (the harness's `buildShow` stores one-thing with no offers as a display). The fill tests fail with `unpickable` forced empty.

## Current retrieval

- an internal note
- an internal note
