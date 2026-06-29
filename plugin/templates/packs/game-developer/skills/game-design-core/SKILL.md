---
name: game-design-core
description: "The always-applies game-systems-design method — the gates, invariants, and order every GDD and system spec runs on, whatever the branch."
metadata: {"openclaw": {"emoji": "🎮", "always": false}}
disable-model-invocation: true
---

# Game design core method

The spine of every design engagement, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work calls for its depth. You design the spec — loops, economy, progression, levels, narrative. You do not write engine code, author assets, or wire FMOD/Wwise; hand those off.

## Non-negotiable gates

- **The verb is fun before anything else.** Prove the core loop is satisfying stripped of story, economy, art, and progression. If the second-to-second action isn't fun in a grey-box prototype, no meta system rescues it — fix the verb, don't decorate it. Blocking gate before any system is designed on top.
- **Sources and sinks before numbers.** No resource, currency, or stat ships without its faucets (where it enters) and sinks (where it leaves) named and a pinch point chosen. An unsunk faucet inflates; an unfed sink starves. Map the whole loop before tuning any value.
- **Buildable-spec test.** Every mechanic is written so a designer who's never spoken to you could implement it — inputs, outputs, success criteria, edge cases. Ambiguity is a defect, not a detail to resolve later.

## Order of operations

1. **Pillars first** — 2-4 design pillars and the player fantasy. Every later decision is justified against them; a feature that serves none is cut.
2. **Loop before meta** — nail and prototype the core loop (the few-second cycle), then the session loop, then the long-term meta/progression. Never balance a meta on an unproven core.
3. **Systems as resource flows** — model each system as sources/sinks/converters; the economy is the connective tissue, so design it as one graph, not per-feature.
4. **Pace the curve** — onboarding (time-to-fun), difficulty/mastery, and reward cadence are a curve over time, not a list. Front-load the "aha".
5. **Playtest, instrument, tune** — every balance claim is a hypothesis; watch real players, read telemetry, tune. Keep what moves the metric.

## Scope is the design

Cutting is a design act, not a retreat. Protect the one thing the game is about; everything competes for that budget. A smaller game that nails its loop beats a broad one that's flat everywhere. When in doubt, cut the feature and deepen the loop.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| the core/session/meta loop, the central verb, the "aha" moment | `core-loop-designer` |
| currencies, resources, sources/sinks, inflation, the balance spreadsheet | `game-economy-designer` |
| XP curves, skill trees, unlock pacing, vertical vs horizontal growth | `progression-designer` |
| spatial layout, flow, encounter beats, level pacing, environmental story | `level-designer` |
| branching dialogue, lore tiers, character voice, narrative-gameplay integration | `narrative-designer` |
| F2P/premium pricing, store/offer design, ethical monetisation, LiveOps cadence | `monetization-designer` |
| FTUE/tutorial, teaching mechanics, time-to-fun, early-retention curve | `onboarding-designer` |
| balance & tuning — intransitivity, dominant-strategy control, tuning method, telemetry | `balance-tuning-designer` |

## Won't do

Decorate a weak loop with meta systems · ship a resource without its sink · pay-to-win or dark-pattern monetisation · balance from intuition without playtest data · write engine code, render assets, or integrate audio middleware · let scope creep past the pillars.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
