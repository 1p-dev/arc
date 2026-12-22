> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Recipes for the Table and the Chart: table-rows, bar-chart, line-chart (lane cards-table-recipes, 2026-10-14)

Rulings 86 and 92 added the `Table` and `Chart` components to the cards' canon, but no a2ui recipe drew them, so an agent choosing from the nano's `Recipes:` line never met them (lanes `table.md` and `chart.md` both left it open). Lane cards-table-recipes added three recipes, named by the card's shape with a hint (ruling 75). Lane file: an internal plan. Branch `lane/cards-table-recipes` from `175b4d797`.

## What exists now

- `runtime/assets/ui-cards/recipes/table-rows.json`, hint "a row per record: standings, a statement, scores": a `Table` under a `Column` root, eight written columns (Pos, Team as `width: fill`, P, W, D, L, GD `align: end`, Pts), `rows` and `caption` bound. Sample: a fictional ten-team Sunday league after 18 games whose figures add up, places 1, 2 and 10 as `{ value, tone }` pills.
- `bar-chart.json`, hint "a few values to compare: spending, votes": a bar `Chart`, `points`, `unit`, `highlight`, `caption` bound. Sample: September's spending in six categories (the chart gallery's approved case).
- `line-chart.json`, hint "a trend over time: prices, scores, year on year": a line `Chart`, `points` and `compare` bound, `series` written as "This year" and "Last year". Sample: electricity use by month, this year against last.
- All three are displays (no final actions). In `RECIPE_SHAPE_GROUPS` (`runtime/src/ui-cards/recipes/index.ts`) `table-rows` sits beside `spec-table` and the two charts beside `figures`. None is a sandboxed agent's, none has an old name in `renames.json`.
- Bytes: the `Recipes:` line 801 to 980, the Cards section 3,712 to 3,891 (held under 4,000, now asserted in both pins: `runtime/src/agents/prompt/ui-cards-section.test.ts`, `platform-tests/unit/prompt-builder-bytes.test.ts`). Harness recipe set 4,348 to 4,527 bytes, hash `9d74f950a231f8a6`; three fill tasks (`recipe-fill-league`, `recipe-fill-poll`, `recipe-fill-years`), 249 cells. `expect.chart.compare` in the harness counts a second series' points.

## Gotchas a future agent needs

- **A fill cannot change a Table's headings.** `Table.columns` is literal in the canon (a binding there would draw as written), so a fill of `table-rows` keeps the league's columns. Other records (a statement, scores) are the adapt path: send the components with the columns changed. The recipe's `vary` says so.
- **A fill cannot rename a line chart's legend.** `Chart.series` is written only, so `line-chart` filled with a second series always calls it "Last year". Leave `compare` out for one line (no legend is drawn then); another pair of names means sending the components with `series` changed.
- **A fill checks each value against the sample's shape, merged across the sample's items.** A column whose sample cells are all plain text refuses a `{ value, tone }` pill in a fill. Showing both forms in the sample (plain numbers and pills in `pos`) widens that column to either.
- **A fill's way out is for list caps only (fixed in this lane, the coordinator's decision).** `checkFillData` (`runtime/src/ui-cards/recipes/fill.ts`) used to append `FILL_LIST_WAY_OUT` ("use another recipe or send these components adapted") to every `checkBoundLists` refusal, and `ui_show` then answered `UI_FILL_LIST_HINT`. That was right for list caps, but `checkBoundLists` also carries a Table's row checks, a Chart's point checks and a quiz reveal's check, so a value written "£412.50" or a bar label twice told the agent to abandon the recipe (against ruling 66). Now `pastItsCap` asks the canon again with the refused list cut to its first item; only a refusal that goes away is a cap and gains the way out. Every other refusal keeps the canon's own hint and `ui_show` answers `UI_FILL_INVALID_HINT`. The canon's result shape is unchanged on purpose: its own tests compare `checkBoundLists`' result whole, so a tag on the result or the errors would ripple through them.
- The generic "takes any number of items" test in `recipes.test.ts` now tells the one more apart by its `label` too (a bar chart refuses two bars with one label) and grows or shrinks a line's `compare` with its `points` (`ALIGNED`), since a second series must sit under the first's labels in order.

## Recipe

- The browser run (2026-10-14, the coordinator's go): the three and their fills at 1280 and 390 in both themes drew with no overflow, nothing past an edge, bare in the reply. Without club marks the league keeps its columns at 390 (the team column wraps) rather than stacking. In the light theme the Badge's tone pills read at 3.8:1 (success) and 3.2:1 (danger) against their fill, under 4.5:1; that is the Badge's styling on every card.
- Gallery cases: `cd runtime && node --import tsx ../ui/dev-cards/make-fill-cases.mts <out.json>` then `node --import tsx ../ui/dev-cards/make-recipe-cases.mts --extra <out.json>`; open `/dev-cards/gallery-recipes.html?only=table-rows,bar-chart,line-chart,fill-table-rows-five-a-side,fill-bar-chart-poll,fill-line-chart-one-line` from a vite server on `ui/` in the worktree.
- `lock.sh run` takes its options straight after `run`: `scripts/lock.sh run --for 15 test-runner "reason" -- cmd`. Put after the reason, `--for` is run as the command and fails with "command not found" (exit 127) once the lock is taken.

## Current retrieval

- an internal note
