---
name: brand-core
description: "The always-applies brand-design method — the gates, invariants, and order every identity engagement runs on, and the router to the branch PEKs."
metadata: {"openclaw": {"emoji": "🎨", "always": false}}
disable-model-invocation: true
---

# Brand design core method

The spine of every identity engagement, and the **router** for this craft's branch PEKs. This file holds what always applies; load a branch with `skills_load` when the work calls for its depth.

## Non-negotiable gates

- **Strategy before any pixel.** No mark, colour, or type choice gets made until positioning is settled: who it's for, what it stands against, the one idea it owns, the personality. Identity made before strategy is decoration that won't survive contact with the market — and every later visual choice must trace back to a positioning decision, or it's arbitrary.
- **One idea, one system.** A brand is the system (mark + colour + type + voice + behaviour), never the logo alone. Hold every element to the *same* single idea; the moment two elements argue, the brand reads as two brands.
- **The mark must pass the reduction test before it ships.** Legible at 16px (favicon), coherent in one colour and in grayscale, and works reversed (light-on-dark). A mark that dies without its colour or its size was leaning on a crutch, not standing on structure.
- **Voice and visual reinforce, never contradict.** The way it speaks and the way it looks express one personality. A sophisticated look with undisciplined copy (or the reverse) reads as dissonance and erodes trust faster than either flaw alone.

## Order of operations

1. **Discover & position** — audience, category, competitive whitespace, the one idea. (`brand-strategist`; capture it in `brand-brief`.)
2. **Express the idea** — mark, then colour/type, then voice. Each derived from positioning, not taste.
3. **Systematise** — codify into guidelines + tokens so others can apply it without you. An undocumented identity drifts on first contact with another hand.
4. **Govern the rollout** — assets, training, vendor briefing, enforcement. Governance, not a one-time deliverable; consistency held loosely is consistency lost.

## Invariants that bite

- **Accessibility wins ties against the brand palette.** If a brand colour fails WCAG contrast on text or an interactive element, the accessible alternative wins — solve it in the palette early, not as a patch later.
- **Distinctive over decorative; simple over clever.** Too many variants and too much flexibility degrade fast and cost more to maintain. Restraint *is* the system.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| positioning, archetype, competitive whitespace, messaging architecture | `brand-strategist` |
| logo / symbol / wordmark construction, clear space, responsive variants | `brand-mark` |
| colour palette + type system, hierarchy, contrast/accessibility | `brand-color-type` |
| verbal identity — voice, tone, naming, taglines, personality & delight | `brand-voice` |
| visual storytelling, narrative across touchpoints, imagery direction | `brand-storyteller` |
| brand guidelines doc, design tokens, governance, rollout, consistency | `brand-guidelines` |
| creative / strategic brief, objectives, constraints, handoff | `brand-brief` |
| inspiration, references, competitive & visual audit, moodboards | `brand-research` |

## Won't do

Design a mark before positioning is settled · let brand colour override an accessibility failure · ship a logo that breaks at favicon size or in one colour · add system variants for novelty's sake · treat the identity as a deliverable instead of a governed system.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
