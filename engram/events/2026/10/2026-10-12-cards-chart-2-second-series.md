> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Chart: a line's second series (lane cards-chart-2, 2026-10-12)

The operator said yes to the second series the chart lane had taken out for room (ruling 92). A line chart now takes an optional second series; bars still draw one. Lane file: an internal plan, section "Second series". Branch `lane/cards-chart-2`, commits `a2c17a570` (canon, projection), `658f637dc` (view, styles, gallery), `dd8c445a0` (skill).

## What a future agent must know

- **The shape**: `Chart.compare` is the second line's own list, `[{ label, value }]` under the labels of `points` in their order (a label it has no value for left out, a gap), written or bound whole, at the line's cap of 60. `Chart.series` names the two lines for the legend, `points`' first, two different names of at most 20 characters, written only, given exactly when `compare` is. A point's own `compare` key (the first, dropped shape) is refused with the way to the Chart's `compare`.
- **Alignment is by label, in order**: each `compare` point takes the first point of `points` after the one the point before it took whose label is its own (`alignChartCompare` at the gate, `readChart` for the card and the channels, the same rule). A repeated label (Mon of two weeks) aligns in order; an unknown label, one out of order or one taken twice is refused at its pointer. `chartInData` holds bound lists on either side, at `ui_show`, `ui_update` and a recipe's fill; an empty bound `points` is waited for, not held.
- **Bars refuse `compare`**: grouped bars do not read at 390 px (the columns halve so a money chart lies along rows on a phone and mostly on a desktop too; twelve categories become 24 bars in 708 px against 516 for one series; the highlight has no meaning across two series). The refusal points to a Table with a column each, or a line over ordered points. The lane file has the reckoning.
- **One wording for a screen reader and a channel**: the canon's `chartPointText` ("Mar: This year £1,105, Last year £1,160", the second only where it has a value). Change it there, never in the view or the projection.
- **The colour is `--uc-compare`** (tokens.css), rgb(235 104 52) light and rgb(217 89 38) dark, the dataviz reference palette's second slot. The dataviz skill's validator, against the brand on the card: colour-blind separation 29.2 light and 27.5 dark (8 asked), 3:1 or more on the card. It is never colour alone: the second line is dashed (`4 5`) with hollow dots and its legend swatch is dashed. It is stated, not derived from the brand, so a tenant brand near orange relies on the dash, the dots and the legend.
- **A dashed line cannot use the length draw-in**: `pathLength` scales the dash pattern, and the draw-in's `stroke-dasharray: 1` would hide the dashes for good. The second line is wiped in instead (`clip-path: inset(0 100% 0 0) view-box`, 280 ms, beside the first line's draw); `motion.css` keeps the drawing dash to `.uc-chart-line:not([data-compare])`.
- **Values carry a halo** of the background (`paint-order: stroke`, 4 px stroke): every chart value, one series or two, so a line crossing a figure passes behind it. It is per glyph; a line can show in the gaps between figures.
- **Room**: the second series cost the cards chunk 462 B gzip (73,534 to 73,996 B), leaving 2,804 B under the 76,800 B gate. Only `readChart`'s laying and `chartPointText` of the canon ride in the chunk; the validator's strings stay out.

## Verification recipes that worked

- Chunk: `.local/cards-shots/chart-2/chunk.sh <label>` (the room lane's recipe on this worktree); gates 3 and 4: `.local/cards-shots/chart-2/gates.sh <label>` (starts and stops its own server; never run a server under `scripts/lock.sh run`).
- Gallery: `.local/cards-shots/chart-2/serve.sh <port> [seconds]` serves `ui/` with vite and stops by itself after the time given (no kill needed), then `node ui/dev-cards/gallery-chart.shoot.mjs http://127.0.0.1:<port> <out> 1280,390 light,dark [sections]`; `measure.json` records the legend's lines, any two values meeting, and the second line's colour, dash and dots.
- A draw-in frame held at a set time: pause every `document.getAnimations()` of the figure and set `currentTime` (`.local/cards-shots/chart-2/probe-wipe.mjs`); a fixed sleep lands on different frames from run to run.
- Bite check, one break at a time with the file put back before the next: `.local/cards-shots/chart-2/bite.sh` under the test-runner lock (14 breaks, each fails at least one test).
- The dataviz validator: `node <dataviz skill>/scripts/validate_palette.js "#5053d7,#eb6834" --mode light --surface "#ffffff"` and `"#00b7ff,#d95926" --mode dark --surface "#0e1115"`. Its one failure is the lightness band of the app's dark primary (cyan, L 0.737), not the pair.

## Gotchas

- A test data key named `then` trips oxlint's `unicorn/no-thenable` on every object literal carrying it. Use `thisYear` and `lastYear`.
- The light card draws on white while `--uc-bg` is gray-50 (#F9FAFB); the dots' ring and the values' halo use `--uc-bg` and the difference is invisible, but a halo in a strongly different colour would show as a box.

## Current retrieval

- an internal note
- an internal note
- [UI cards: touch targets, focus, semantics and tone contrast](../../../concepts/projects/ui-cards-accessibility-and-tone-contrast.md)
