---
name: brand-mark
parent: brand-core
description: "Constructing the mark and its variant set so it survives optical reality, the real favicon stack, and recoloring — not the grid-and-golden-ratio theatre."
metadata: {"player-one": {"emoji": "✒️", "always": false}}
disable-model-invocation: true
---

# Mark construction & variant system

brand-core owns the reduction-test gate and the always-applies basics. This is the build layer: making the mark, the favicon stack, and the variants that actually ship.

## The grid is a finishing tool, not a generator
- Construction grids, "perfect circles," golden-ratio overlays are *presentation theatre* — the Apple/Fibonacci diagram is fabricated, and Google hand-cheated the "G" because a true compass arc looked top-heavy. Don't design *from* the grid; design by eye, then build a clean grid afterward for the guidelines doc.
- **Optical correction beats math, every time.** A triangle centered on its mathematical midpoint reads as sitting too low — nudge it up. Circles must overshoot square caps to look the same height. A symbol set beside a wordmark at "equal" measured spacing reads jammed; give curved/open shapes extra room. Thin strokes vanish faster than bold ones at the same size, so weight them heavier than feels right. If it measures correct but looks wrong, it *is* wrong.

## The favicon is an engineering deliverable, not an export
Ship the modern minimal stack, not one .ico:
- `icon.svg` (vector master), `favicon.ico` (32×32, not 16), `apple-touch-icon.png` (180×180), `icon-192/512.png` + a maskable `icon-512`, and a `manifest.webmanifest`.
- **Chrome bug:** without `sizes="32x32"` on the `.ico` link, Chrome picks the .ico over your superior SVG. Set it.
- **SVG favicon dark mode** lives inside the file: a `<style>` with `@media (prefers-color-scheme: dark)`. Gotcha — it follows the *OS* scheme, never the site's theme toggle, and Safari ignores the media query (give it a static `mask-icon`).
- **apple-touch-icon must be opaque with ~20px padding** (logo ≈140×140 inside 180): iOS auto-rounds the corners and shows no transparency, so a bleed-to-edge transparent PNG looks broken.
- **Maskable icon safe zone is a 409×409 center circle** inside the 512 — anything outside gets clipped by Android's mask. Validate on maskable.app.

## Variants: progressive reduction, not a zoo
Define a *reduction ladder* (Joe Harrison's model), each step the same identity with detail stripped for the size: full lockup → horizontal → stacked → symbol-only → favicon glyph. At the smallest step only the single most-recognizable feature survives (the swoosh, the interlock). Specify which step belongs to which context so nobody improvises. 4–5 steps, not twenty. Ship a knockout (reverse) variant too — backgrounds are dark half the time.

## Ship the master as a recolorable API
The SVG master is a developer interface: single-color marks use `fill="currentColor"` so one file recolors via CSS `color`; multi-color marks key parts to CSS custom properties defaulting to `currentColor`. No hardcoded hex baked into the shipped asset. Raster-only hand-off is incomplete.

## Distinctiveness is a build constraint, not just aesthetics
A bare letter-in-a-circle or generic geometric shape is both forgettable *and* legally weak — too undistinctive to register or defend. If the symbol could be anyone's, it has no equity. Push for a non-obvious structural idea before polishing.

Go deeper: Evil Martians, "How to Favicon" (current minimal stack + exact gotchas) · Joe Harrison, responsivelogos.co.uk (the reduction-ladder model in motion).
