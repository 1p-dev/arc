> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Tiles, the head and unknown values in the ui-cards skill; the fluency fit reads picture layout (lane cards-teach-2, 2026-10-08)

Lane file: an internal plan. Rulings: DECISIONS 52, 53 and 55. Source: the live hotels check, an internal plan.

## What a future agent must know

- **The live hotels agent did set `title` and `summary`; the missing head was the renderer.** Both `ui_show` calls in chat `<chat-id>` carried them (the schema requires `title`). A component card drew no head because the surface does not draw it for components (live-check fault 3, the thread-2 lane). Do not re-teach "set a title"; teach what goes in it. The saved calls are under `.local/cards-shots/live-check/2026-10-08T09-33-55Z/*-ui_show.json`, and `tool-sequence.json` shows the agent loaded `ui-cards` before composing.
- **Component-card layout is taught in the skill, nowhere else.** `runtime/scripts/ui-cards-skill.prose.md.tmpl`, "Building from components": Head, Tiles (two-up `Grid` of `Card`s with the `Image` first, or a two-column `ChoiceCards`), Strip (horizontal `List` of `smallFeature` `Image`s, three to six), One thing (one large picture). "Player One's rules": Unknown values (no row, fact or field; the reply says so once). Run `pnpm ui-cards:skill:gen` in `runtime/` after editing; the parity test pins the tiles example's shape and runs both examples through the real `ui_show`.
- **`ui_show` accepts a placeholder word in a component card.** A `FactList` value "Not verified for these dates" builds. Ruling 52's refusal covers template price fields only; for components the skill's sentence is the only guard, and a runtime check on free text would be English-gating.
- **The fluency harness can judge picture layout and the head.** `scripts/probes/ui-cards-fluency/validate.mjs` `pictureLayout(record)` returns `{ tiles, strip, stacked }` from the stored flat spec: tiles is a Grid (not one column) with a picture in a cell, or a ChoiceCards of two columns or more whose options carry pictures (literal or bound); strip is a horizontal List or Row of two Images or more, or one repeated; stacked is a Column or vertical List with two children or more that hold a large Image (default variant, largeFeature, mediumFeature, header), a repeated child counting as several, with Grid, Row, horizontal List, Tabs, CardStack and ChoiceCards ending the search. A task's `expect.pictures` and `expect.head` are read under the Player One sets only. The `cottages` task uses both; both live cards are unfit under it.
- **New skill teaching goes inside an existing `##` section** the prompt sets include ("Building from components" for `player-one-sheet`, "Player One's rules" for `player-one-sheet-rules`); a new section would not reach the evals. A bullet there must not start with a backticked component name, or the parity test reads it as a component line.

## Gotchas met

- The parity test's example runner used a constant `newId`; with two examples the second card overwrote the first in the store. It now counts.
- A test that strips `summary` from an example and compares the record's summary to the example's still passes (both undefined); pin the example's own summary as well.

## Current retrieval

- an internal note
- [UI cards: Cards prompt section, skills, steering and the fluency harness](../../../concepts/projects/ui-cards-teaching-and-steering.md)
