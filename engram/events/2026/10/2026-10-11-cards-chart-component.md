> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Cards: a Chart component, bar and line (lane cards-chart, DECISIONS 92)

Date: 2026-10-11. Branch `lane/cards-chart` on `main` `a4a1c92b1`; not merged, pushed or deployed. Full record: an internal plan.

## What exists

- Canon `Chart { kind* bar|line, points* [{label, value}], unit, highlight, caption }` in `runtime/src/canon/a2ui-chat-catalogue.mjs`. Caps by kind in `CHART_MAX_POINTS` (bar 12, line 60), held written and bound (`checkChartLiterals`, `checkBoundLists` through a kind-aware `listCap`), refused with the kind's way out, never cut. One series: the second line was built, cost 146 B gzip of a chunk with no room, and was taken out; a written `compare` is refused.
- `readChart` and `chartValueText` are the one reading for the card and the channels; money keeps two decimals when not whole (`£412.50`), `%` straight after, other units after a space.
- View `ui/src/components/ui-cards/components/Chart.tsx`: plain SVG on the cards' tokens; bars as columns when every label fits its column, else rows under their labels; a line over round gridlines; values for a screen reader as a hidden list with the caption; a draw-in only for a card that arrives after load (`[data-entrance="move"]`), 280 ms, nothing held after, none under reduced motion.
- Telegram and other channels: `Label: value` lines, the highest in bold, the caption after; a line of more than 20 points read as 20 spread along it.
- The `ui-cards` skill teaches it (a Charts bullet, caps from the canon through `{{chart.max_bars}}` and `{{chart.max_points}}`); the nano is unchanged.
- Fluency harness: `spending` (bar) and `scores` (line), fitted by `expect.chart` (`chartsAs`); 237 cells.

## The cards chunk, and how room was made

- `main` 75,519 B gzip (1,281 B under the 76,800 B gate); the Chart as first written 78,037 B; the lane 76,424 B (376 B left).
- Rollup keeps any top-level value whose initialiser reads a property, used or not. The canon's validator-only tables (`LIST_CAP_HINTS`, `LIST_WALK_VISITS`, `ROUTE_END_FIELDS`, `COMPONENT_NAMES`) are now built in pure-marked thunks (`/* @__PURE__ */ (() => …)()`): about 500 B. A pure annotation on the call alone does not work while its arguments read properties.
- `ui/src/components/ui-cards/host/gates/pure-schemas-plugin.ts` (build only, registered in `ui/vite.config.ts` beside the json-schema stub) wraps web_core's top-level schema constructions in `src/types/` the same way, so the schemas the cards never read leave the chunk: 691 B. Tested against the schemas built without it. `treeshake.manualPureFunctions` cannot do this: it does not match a builder called through a namespace (`z.object`).
- Moving the gates' page (`host/gates/mount.tsx`) out of the chunk behind a dynamic import saves about 335 B but breaks gate 3: the cards chunk becomes a shared chunk with minified export names, and `serve-dist.mjs` imports `mountGateSurface` by name. Put back.
- Still in the chunk and worth a look by whoever needs room next: framer-motion's sequence code pulled by every `animate` import (about 1 KB gzip).

## Gotchas

- `getAnimations()` keeps a finished CSS animation with fill mode `both`; use `backwards` for a one-off entrance.
- Inter's `%` is about 0.85 em: a figure anchored to its end at a reckoned gutter spilt off the drawing; run gridline figures from the start instead.

## Current retrieval

- an internal note
- an internal note
