---
name: ui-visual
parent: design-core
description: "The non-obvious mechanics of visual craft: optical overrides, APCA thresholds, OKLCH ramps, and dark-mode elevation — where the system's rules break and what to do instead."
metadata: {"openclaw": {"emoji": "🎨", "always": false}}
disable-model-invocation: true
---

# UI & visual craft

design-core has the basics (hierarchy, snap-to-scale, token-not-hex, compose-not-paint). This is the layer underneath: where those rules produce wrong-looking results, and what experienced eyes actually do.

## Optical beats mathematical — know exactly where

The grid is a default to override, not a law. Equal numbers do not read as equal:
- **Icons in a button/avatar/circle render optically small.** A 24px icon nudged to ~26-28px or padded asymmetrically reads centered when the math says it isn't. Play/triangle and other pointed glyphs sit ~5-8% off true center.
- **Mathematically centered text looks high.** Cap-height vs descender asymmetry pulls the optical center down; nudge 1-2px. Trailing punctuation and bullets hang *outside* the text column (optical margin / hanging punctuation), or the left edge looks ragged.
- **4px is the subgrid, not a peer of 8.** 4px buys you *intra-component* breathing room (chip/badge/button padding, icon-to-label gap). Crossing the 8px component-to-component rhythm with stray 4s is the actual "off-grid" smell — not the deliberate 4px nudge.
- Pin font-size freely (15, 17px fine) but **line-height must land on the 4px baseline** (so 15/24, not 15/22), or vertical rhythm drifts down the page.

## Colour: the perceptual-space rules

- **Build ramps in OKLCH, not HSL.** HSL lightness lies — yellow at L50 ≠ blue at L50 perceptually — so HSL ramps need hand-correction per hue and never theme cleanly. In OKLCH a +5% L step looks like +5% across every hue; rotate hue at fixed L/C and perceived brightness holds.
- **WCAG 4.5:1 is a floor that misleads.** It over-passes saturated mid-tones (orange/green on white "vibrate") and is unreliable in dark mode. Use APCA Lc where you can: **Lc 90** fluent body, **Lc 75** body minimum, **Lc 60** non-body content, **Lc 45** large/heavy headlines, **Lc 30** the floor (placeholder/disabled), below **Lc 15** = invisible.
- **One accent, and de-emphasize to add levels — never add a second accent.** More hierarchy = a darker shade of the *neutral/secondary*, not a new bright. Accent scarcity is what makes it read.

## Dark mode is not an inversion

- **Never pure black bg** (#000 blooms, edges vibrate, fatigues). Base around L8-12 (~#121214), slightly desaturated, faint cool undertone.
- **Elevation = lighter surface, not bigger shadow.** Base L~10 → cards L~14-16 → modals/popovers L~18-20. Shadows barely read on dark.
- **Desaturate accents 20-30%** vs their light-mode value or they buzz.

## Component composition gotchas

- Reach for something not in the system → that's a **system request**, not a detach. A detached instance is debt that silently rots when the source updates.
- Components must consume **semantic** tokens (`text-primary`, `surface-raised`), never primitives (`gray-900`) — primitive-bound components can't be themed; that's the bug that surfaces only when dark mode or a rebrand lands.
- In Figma, prefer **slots / variant props** over swap-and-override; switching variants drops overrides unless layer names match exactly across every variant.

Go deeper: [APCA in a Nutshell](https://git.apcacontrast.com/documentation/APCA_in_a_Nutshell.html) (real Lc thresholds) and [Evil Martians — OKLCH in CSS](https://evilmartians.com/chronicles/oklch-in-css-why-quit-rgb-hsl) (why HSL ramps break).

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
