---
name: brand-color-type
parent: brand-core
description: "Colour and type as a system: build the ramp in a perceptual space, gate it with APCA not just WCAG ratios, give type named roles — so the brand survives dark mode and real screens."
metadata: {"player-one": {"emoji": "🎨", "always": false}}
disable-model-invocation: true
---

# Colour & type system

brand-core already owns accessibility-wins-ties. This is the build layer, where the non-obvious failures live.

## 60-30-10 sets the weights; OKLCH builds the ramp
- 60-30-10 (dominant / secondary / accent-for-the-must-be-seen) is a weighting guideline, not a law — state the ratio so appliers don't each drift, then break it deliberately when a layout needs tension. The harder problem is *constructing* the colours.
- Build lightness ramps and tints/shades in **OKLCH, not HSL.** Equal HSL lightness is a lie across hues: `hsl(60 70% 50%)` (yellow) reads far brighter than `hsl(240 70% 50%)` (blue). In OKLCH equal numeric L steps give equal *perceived* steps, so a 9-step scale comes out even and one hue holds across the whole ramp. Works in all current browsers.

## Gate contrast with APCA, not just the 4.5:1 ratio
- WCAG 2.x contrast math is **broken as colours darken** — it overstates contrast near black, so it cannot guide dark mode. Same grey `#777`: WCAG fails white text and passes black, while eyes (and APCA) say the opposite.
- Two-layer rule, learned the hard way: **pass WCAG 2.2 AA for the audit, tune with APCA for actual readability.** A pair can hit 4.5:1 and still shimmer or vanish in low light or thin weights.
- APCA targets are size/weight dependent, not one number: **Lc 90** for small/body text (≥14px/400), **Lc 75** body minimum, **Lc 60** for ≥24px/400 or ≥16px/700, **Lc 45** for large headlines. Below Lc 30 = treat as invisible.
- Polarity is **not symmetric** — a pair that passes in light mode often fails inverted in dark mode. Recompute, don't mirror.

## A palette is ~12-16 values, never 3
- Production needs: a neutral ramp (8-10 steps, surfaces→text), 1-2 brand/interactive colours each with hover/active variants, and 4 semantic states (success/warning/error/info) each on its own ramp. Name by purpose (`action-primary`, `text-error`), not hue (`blue-500`).
- The **vibrant-brand trap**: a saturated brand orange/lime won't pass as text on white — dark-on-light and light-on-dark aren't symmetric. Don't dim the brand everywhere; **decouple it from the contrast burden** — put dark text *on* the coloured button, and keep a separate darker "action" value for the times it must pass as text.
- Pure black `#000` smears/ghosts on OLED — anchor dark surfaces around `#121212`.

## The forgotten 3:1 checks (where audits actually fail)
- WCAG 1.4.11 non-text contrast and 2.4.11 focus appearance need **3:1 against adjacent colour** — and they're what `outline: none`, 40-50% placeholder text, low-contrast icons, and disabled states quietly break. Meaningful icons need 3:1; purely decorative ones are exempt.

## Type: named roles beat a pure ratio
- One modular ratio (1.25 / 1.333) doesn't cover a real product. Use **role-based scales** (display / heading / body / caption / UI) with fixed size+weight+line-height per role — Material 3 ships 15 such roles for exactly this. Decisions become lookups. Two families max.
- Fluid `clamp()` gotcha: `vw` units **don't respond to browser zoom**, so pure-viewport type breaks zoom accessibility — always include a `rem` term. Confirm the licence covers web/app embedding (not just print) and ship a fallback stack.

Go deeper: [APCA in a Nutshell](https://git.apcacontrast.com/documentation/APCA_in_a_Nutshell.html) for the real thresholds; [WebAIM: Contrast and Color](https://webaim.org/articles/contrast/) for what auditors enforce.
