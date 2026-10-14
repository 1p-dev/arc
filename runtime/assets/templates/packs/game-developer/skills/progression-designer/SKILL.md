---
name: progression-designer
parent: game-design-core
description: "The growth curve done right: meaningful-node density, XP-curve math, level bands over full scaling, soft caps, and unlock pacing against mastery."
metadata: {"player-one": {"emoji": "📈", "always": false}}
disable-model-invocation: true
---

# Progression design

game-design-core owns "pace the curve" and the source/sink discipline. This is the long game: what accumulates, what unlocks, and the math that decides whether getting stronger *feels* like anything. Vertical (bigger numbers) buys dopamine but inflates and forces rebalance; horizontal (new verbs, build paths) buys depth without power creep — mix on purpose, and the rules below are what make either land.

## The skill-node test that separates depth from bloat

A node earns its place only if it adds a **verb** — a new action ("revive the dead to fight for you", "chain the dash"), not a number. "+5% damage" adds no verb; it's filler. Audit real trees by *meaningful-node density*: published analyses put Control near 17%, Assassin's Creed Origins ~76%, God of War (2018) and Dishonored 2 near 100% — and engagement tracks the percentage. A few filler nodes to bridge great ones is fine; a tree that is *mostly* stat bumps is a clickthrough, not a choice.

- **Never gate a core mechanic behind the tree.** Give the full basic moveset and comfort features (dodge, sprint, map ping) from the start; the tree is for *expression*, not for re-buying baseline competence. Burying essentials deep is the #1 source of "feels mandatory, not fun."
- **Kill the dominant node.** A skill that's correct for every build regardless of playstyle is a false choice — it collapses the tree into one path. If everyone takes it, fold it into the baseline or cut it.
- **Reveal one tier ahead, fog the rest** — enough to plan, not enough to spoil. Allow full completion only post-specialisation (after the main game in non-RPGs).

## XP-curve math you have to feel, not guess

- **Exponential bites fast.** `XP = base · g^level` with g as low as 1.1 already needs ~117× base by level 50. Pick `g` by working *backwards* from a target time-to-level at three checkpoints (early / mid / cap), not forward from a feel.
- **Piecewise beats one formula.** Gentle linear/polynomial early (fast dopamine, low time-to-fun), steepen mid-game (levels feel momentous), flatten near cap (so the last stretch isn't a wall). A single clean exponential makes the early game crawl and the endgame impossible.
- Each level must buy a **choice or a verb**, not just a bigger number on the same loop. A level that only raises a stat is a treadmill tick.

## Scaling and caps — the lessons paid for in blood

- **Full level-scaling is the canonical mistake.** Oblivion scaled every enemy to the player; a lead designer later called it *a mistake* — if the gap never changes, leveling means nothing and bandits show up in rare armour. Skyrim's fix: **level bands** — content carries min/max level ranges, so zones gate progress and out-leveled areas actually feel conquered. Band your content; never scale 1:1.
- **Soft caps, not hard walls.** Diminishing returns past a threshold let players specialise without hyper-stacking one stat to invulnerability, and naturally push build spread. Reserve hard caps for things that *break* (crit %, defense → 100%).
- **Respec costs real money/time, never free.** A high-cost respec rescues mis-builds without erasing the weight of the original commitment.

## Won't do

Ship a tree that's mostly +X% nodes · gate dodge/sprint/baseline verbs behind unlocks · scale every enemy to the player · let one node dominate all builds · pick an XP `g` by vibe instead of back-solving from time-to-level · stack vertical power with no new verb to use it on.

Go deeper: GDKeys "Keys to Meaningful Skill Trees" (the verb test + density numbers); UESP "Oblivion:Leveling" plus the designer's level-scaling postmortem (why bands replaced full scaling).
