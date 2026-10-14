---
name: accessibility
parent: design-core
description: "WCAG 2.2 AA by construction — the 2.2-specific gotchas, the contrast math that lies in dark mode, and the focus/name traps that pass audits but break real users."
metadata: {"player-one": {"emoji": "♿", "always": false}}
disable-model-invocation: true
---

# Accessibility

design-core already covers the always-on basics (contrast targets, visible focus, keyboard, semantics, no-colour-alone, fix-at-source). This is the non-obvious layer: where those rules have sharp edges or are quietly wrong.

## The leverage point

The WebAIM Million 2025 found six error types cause ~96% of all detected failures: low-contrast text (79% of pages), missing alt, missing form labels, empty links, buttons with no text, missing page language. None are exotic. Spend your budget here before anything clever — and note automated tools catch only ~40% of WCAG 2.2 issues, so passing axe/Lighthouse is a floor, not a pass.

## Contrast math lies in dark mode

WCAG 2.x's 4.5:1 ratio is a luminance ratio with no polarity term, so it *systematically overstates* contrast when both colours are dark. The classic trap: reuse light-mode grey `#9E9E9E` on `#212121` — WCAG says 4.5:1 (pass), but it reads as muddy because light-on-dark is perceived differently. Use APCA (Lc value, polarity-aware, perceptually uniform; ~Lc 60 ≈ body-text legible) to *design* dark palettes, then confirm WCAG 2.2 numbers for the compliance record. Treat WCAG-pass-but-feels-grey as a real defect, not a false positive.

## WCAG 2.2's new AA criteria have non-obvious mechanics

- **Target Size 2.5.8 (24×24px):** the spacing exception isn't "24px apart." A 24px-*diameter* circle centred on each undersized target's bounding box must not intersect another target's circle — so two 16px icons need ~24px *centre-to-centre*, and a concave/clipped shape can have its circle centre fall outside the visible target. Inline links in a sentence are exempt; native `<input type=date>` is exempt (user-agent control).
- **Focus Not Obscured 2.4.11:** a focused control can't be *fully* hidden by author content. Sticky headers/footers and non-modal dialogs are the usual culprits. Fix at token level with `scroll-padding-top`/`-bottom` sized to your sticky bars so keyboard focus never lands underneath.
- **Dragging Movements 2.5.7:** every drag interaction needs a single-pointer alternative (click-to-pick / click-to-place). Keyboard support does *not* satisfy this — it's pointer-specific.

## Focus indicators that survive the real world

`outline: none` plus a `box-shadow` ring is a common pattern that *vanishes in Windows High Contrast / forced-colors mode* because box-shadow is stripped there. Keep a real `outline` and make it transparent (`outline: 2px solid transparent`) so forced-colors mode substitutes a system colour and your ring still shows. Drive focus from `:focus-visible` (keyboard) not `:focus` (which also fires on mouse click).

## aria-label silently breaks voice control

`aria-label`/`aria-labelledby` *override* visible text in the accessible name. A button reading "Submit" with `aria-label="Send form"` fails 2.5.3 Label in Name — and a Dragon/Voice-Control user saying "click Submit" gets nothing. Rule: the accessible name must *contain* the visible label string. For extra context use `aria-describedby` (announced after the name, doesn't replace it), never `aria-label`. And the first rule of ARIA: native HTML first — pages with ARIA average ~41% *more* errors, because bad ARIA is worse than none.

Go deeper: [WCAG 2.2 Understanding docs](https://www.w3.org/WAI/WCAG22/Understanding/) for the normative edge cases; [WebAIM Million 2025](https://webaim.org/projects/million/2025) for where failures actually concentrate.
