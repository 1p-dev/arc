---
name: design-system
parent: design-core
description: "Tokens, component library, variants, docs, and the governance that stops fragmentation — built on the W3C DTCG spec and adoption signals, not vibes."
metadata: {"openclaw": {"emoji": "🧩", "always": false}}
disable-model-invocation: true
---

# Design system

The system is leverage: fix once, stop breaking everywhere. core already enforces system-first and accessibility-by-construction. This branch is the non-obvious mechanics — the token format that's now standard, the source-of-truth direction people get backwards, and the governance that actually holds.

## Tokens — the standard is settled, use it

- **Author to the W3C DTCG format (2025.10, first stable).** Files are `.tokens.json`; every token is `{ "$value": …, "$type": … }`; groups are objects without `$value`; aliases are `{group.token}` and resolve to the whole value. `$type` inherits from the parent group. Tooling (Figma, Tokens Studio, Style Dictionary, Terrazzo, Penpot) consumes this directly — don't invent a bespoke JSON shape.
- **Naming footguns the spec enforces:** names can't contain `.`, `{`, `}` or start with `$`; case-only differences (`Blue`/`blue`) are a silent collision. Pick one casing and lint it.
- **The spec does NOT define modes/theming/resolvers yet** — that's the common misread. Light/dark and multi-brand are handled *outside* the format, by swapping which primitive file feeds a fixed semantic layer. So the whole game is the semantic layer: get it solid and a 200-screen rebrand is a file swap; skip it and rebrand is a 3-month manual hunt.
- **Three tiers is the ceiling** (primitive → semantic → optional component). Four+ tiers make "where did this value come from" unanswerable. Component tokens are an *optional* escape hatch for genuine per-component needs, not a mandatory layer — adding them raises every contributor's learning curve. A primitive used directly in a screen (skipping semantic) is a defect: it means a semantic token is missing.

## Source of truth: code, syncing code → Figma

The drift everyone fights is four independent layers (tokens, components, tooling, governance) drifting separately. The fix is direction, not tooling: **tokens live as version-controlled JSON in the repo; changes flow code → Figma via import**, never Figma → code by export plugin. Export-from-Figma loses code review, commit history, and rollback, and depends on how each designer happened to structure their file. (Figma's own team found 280+ discrepancies the day they moved their colour system off a stale spreadsheet — designers had been building on wrong values for months.)

## Variants, states, governance

- **States live inside the component**, not as sibling screens — default/hover/focus/active/disabled/error/loading, plus roles and focus order. Fix-once only works if the fix has one home.
- **A central team is non-negotiable; fully-federated systems fail** — "everyone owns it" means no one does the unglamorous maintenance. Run hybrid: small core + ~25%-time embedded contributors.
- **Gate by contribution size, not one ceremony.** Fixes and small enhancements (add a colour to the palette) self-serve and ship fast; large enhancements and net-new components get scoped before any code. The friction that kills contribution isn't the review — it's work landing then sitting unreleased.
- **Watch detachment rate as the leading drift indicator** — but read it, don't panic. A rising detach trend means one of three things: a bug, a missing enhancement, or people composing existing parts in a way you didn't anticipate. Investigate which before "fixing." Target ~60–70% component coverage in year one; deprecate (`$deprecated`) on the data of what's unused, not opinion.

Go deeper: [DTCG Format Module 2025.10](https://www.designtokens.org/tr/2025.10/format/) (the actual spec) and Nathan Curtis, [Defining Design System Contributions](https://medium.com/eightshapes-llc/defining-design-system-contributions-eb48e00e8898).

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
