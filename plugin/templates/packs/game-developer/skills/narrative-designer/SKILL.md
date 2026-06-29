---
name: narrative-designer
parent: game-design-core
description: "Spec story as a state machine, not a script — choose a branching structure that won't explode, make consequence felt without rewriting the world, and bind narrative to the verb."
metadata: {"openclaw": {"emoji": "📖", "always": false}}
disable-model-invocation: true
---

# Narrative design

game-design-core owns the buildable-spec gate. This is the story layer: a designed state machine of choice and consequence, and the production math that decides what's actually authorable.

## Pick the structure before you write a line

Pure branching explodes: 5 binary choices = 32 routes, most never seen. Name the structure first (Ashwell's taxonomy), because each has a different cost ceiling:

- **Gauntlet** — linear spine, branches that fail/rejoin fast. Cheapest, near-linear cost. The default for focused narrative; choices are rhetorical (color the moment) not structural.
- **Branch-and-bottleneck** — branches reconverge at fixed beats; needs state-tracking. The workhorse for character arcs — distinctive stories, bounded plot.
- **Sorting-hat / true branching (visual-novel routes)** — you are writing N games. Only commit if the budget is N× and the routes are the point.

When players want "find three clues in any order" or deep reactivity, **don't branch — use a quality-based (storylet) system**: each unit is `precondition (qualities) → content → effect (modify qualities)`. Adding storylets scales linearly instead of exponentially, and players weave their own throughline. Gotcha: storylets are *all* bookkeeping (you hand-set `A_available`, `A_done`...), and they hit a scalability paradox — thin and dull with few, overwhelming without ranking/filtering once there are hundreds. For ambient NPC reactivity, **salience-based** (pick the most-specific state-tagged line) is cheaper still — but feed it dramatic arc, or random state satisfaction triggers an ending nobody authored.

## Make consequence felt without rewriting the world

- **Track relationship/world qualities, not generic mechanics.** Consequence is mostly *recombined context* on reused content (an episode replayed under a different flag set), not new branches. This is what makes a world feel responsive at sane cost.
- **A choice split ~85/15 isn't a choice** — it lacks equal weight. Either rebalance the framing or expand the popular side into flavor *variants* (no new branch). Magnitude per choice beats frequency; cadence is roughly one real choice per 20-30 min, and **characters drive replay far more than plot branches do**. Develop a branch only if it pays off an *impact* story.

## Dialogue is performed state, not prose

- **Paraphrased choice text betrays intent** — the player picks "reassure her" and the avatar says something they didn't mean. Reserve verbatim choice text for consequential decisions; paraphrase for delight, accepting occasional misfire. Keep option *positions* fixed (top = warm, bottom = aggressive) so players read by muscle memory.
- **Hubs turn NPCs into vending machines** — the player dutifully presses every topic. Prefer a waterfall (no backtrack; seed key info across all paths). Don't mix hub and waterfall in one cinematic scene — it snaps immersion.
- **Forced player lines ("keep going", "and then?") fake reactivity for free** — tolerated as long as they don't contradict the character the player is imagining.
- **Bad VO is worse than none.** Branching dialogue must ship a VO script that tells the actor the *linkage* (line 214 can't play hot if 215 jumps in from a subdued branch), or recording chaos follows.
- **Voice pillars per character:** vocabulary, rhythm, topics avoided, default subtext, plus reference lines as the yardstick. Tag every line with speaker, unique ID, and gender/plurality notes *up front* — tokenized variable substitution breaks under VO and under languages with grammatical gender or 6 plural forms; retrofitting later is a recut.

## Bind narrative to the verb

Separate **expressive agency** (player styles the outcome — cheap, light tracking) from **branching agency** (choice changes world state — expensive, systemic reflection); scope each accordingly. Every major beat should shift a mechanic or be motivated diegetically (onboarding because the *fiction* demands it, never "because tutorial"). The critical path must parse with zero collectibles; lore tiers (surface / engaged / deep) stay optional and never contradict the bible.

## Won't do

True-branch a budget that can't afford N games · ship an 85/15 choice as a real choice · paraphrase a consequential decision · build an NPC vending-machine hub in cinematic dialogue · branch what a storylet system should track · author lines without IDs and gender/plurality notes · gate the main story behind optional lore.

Go deeper: Sam Kabo Ashwell, "Standard Patterns in Choice-Based Games" (heterogenoustasks.wordpress.com); Alexander Freed, "Branching Conversation Systems and the Working Writer" (alexanderfreed.com).

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
