> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Cards: the card surface maps to the shell's --card, and every tone reads at 4.5:1 on its fill (lane cards-tones)

Lane file: an internal plan. Branch `lane/cards-tones`, commit `1aba63e7d` (stylesheets and tests). The faults: the shell check in an internal plan, faults 1, 4, 5 and 6.

## What a future agent must know

- **The cards' page and surface map to the shell's roles** (`ui/src/components/ui-cards/styles/tokens.css`, the light block, both themes): `--uc-bg: hsl(var(--background))` (Page) and `--uc-surface: hsl(var(--card))` (Surface, the composer's). Before 2026-10-13 the light block had them the other way round, which only worked while both app tokens were white; the shell's B23 moved `--background` to the page tone `#FCFCFA` and every card turned page-coloured in light. The dark block no longer restates either.
- **Dark tone texts**: emerald-400 and amber-400 as the demo had them, but **blue-300 and red-300** (`147 197 253`, `252 165 165`). On the shell's dark card (`#30302F`) red-400 is 4.77:1 bare, so no tinted fill keeps it at 4.5:1; blue-400 was 4.14:1 on its 18% fill. The 300s sit at the same relative lightness as emerald-400 and amber-400.
- **Light tone fills are all 12% of their hue** on the white surface; the light warning badge (amber-700 on its fill) is the tightest text on a fill at 4.59:1: a stronger warning mix or a darker surface under it takes it below 4.5:1 (14% was 4.52 on white).
- **`--uc-on-success`** (emerald-950, `rgb(2 44 34)`) is the ink on the solid success fill (`--uc-success`, emerald-500) in both themes: the answered Done, a success primary button, a ticked choice, a done step, the quiz's right tick, the answer bubble's tick. White on that green is 2.59:1, under even the 3:1 an icon needs. A new mark on the success fill takes `--uc-on-success`; `tones.test.ts` fails on any rule that sets `background: var(--uc-success)` with `color: var(--uc-on-tone)`. White (`--uc-on-tone`) stays right on the danger red (6.41:1).
- **The brand primary button takes `--uc-primary-fg`**: the dark brand is the near-white primary, and white on it was 1.19:1. The brand defaults to the primary in both themes (B24).
- **`styles/tones.test.ts` computes contrast from the stylesheets** (tokens.css over index.css and figma-tokens.css, both themes): every rule in components.css, surfaces.css and chat.css that sets both a text colour and a fill, and every tone text against the surface and the page. A palette change in `index.css` that pushes a card tone under 4.5:1 fails there, with each pair named. It resolves `var(--uc-*)`, `hsl(var(--x))`, `rgb(r g b)`, `white` and `color-mix(in srgb, A n%, B)`; anything translucent is skipped.
- **Real-Chrome probe**: `.local/cards-shots/tones/probe.mjs` reads every badge, mark, tick, tone text and tone button on the recipe gallery and the Done cycle (`ui/dev-cards/button-frames.html`: `window.uc.pick()`, then `window.uc.phase("done")`) against the first opaque fill under each. Chrome returns a `color-mix()` as `color(srgb r g b)` with 0 to 1 channels; parse both forms.
- **Before and after without a second worktree**: `probe-base.sh before` and `red.sh` copy main's stylesheets over the lane's for one run and restore them in an EXIT trap; vite's live server picks the swap up in about three seconds.
- **`chat/UiCardEntry.test.tsx`'s first test fails on main** (2026-10-13, `315001d09`): the card stays on its skeleton because the lazy cards chunk does not load inside `findByRole`'s default 1 s on the loaded dev box. Not a stylesheet matter; it failed the same way with main's CSS in place.
- **Room**: the lane changed no file in the cards chunk; the chunk measured 75,543 B gzip at the lane's head, 1,257 B under the 76,800 B gate.

## Current retrieval

- an internal note
- [UI cards: touch targets, focus, semantics and tone contrast](../../../concepts/projects/ui-cards-accessibility-and-tone-contrast.md)
