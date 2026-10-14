---
name: core-loop-designer
parent: game-design-core
description: "Prove the central verb is fun in a grey box before any meta — and diagnose loops by feedback, burnout, and cadence the way shipping designers actually do."
metadata: {"player-one": {"emoji": "🔁", "always": false}}
disable-model-invocation: true
---

# Core loop design

game-design-core owns fun-first and loop-before-meta. This is the loop craft — the part that's wrong in most failed builds.

## The three loops are nested timescales, not a feature list

- **Core (seconds):** the verb the player repeats most — aim→shoot→loot, dig→build. One verb chain. If you can't write it in one line, there is no game.
- **Session (minutes):** one sitting — a goal set, pursued, resolved, with a hook into the next.
- **Meta (across sessions):** what accumulates and pulls them back tomorrow.

Bungie's working maxim: find **~30 seconds of fun** and the rest of the game is repeating and reframing it (Griesemer). If the 30 seconds isn't there, no amount of content stretches it. Design inward-out; a meta on an unproven core just delays the disappointment.

## Prove the verb in isolation — the grey box test

Prototype the core action with no art, no economy, no progression: grey character in an empty grey room. Is *moving and acting* fun with nothing to do? If not, fix the verb — decoration won't. This is the prototype's only job: answer "is it fun," not "can we build it" (that's the vertical slice, which assumes the loop already feels good — conflating them burns months).

## Diagnose a broken loop by named failure mode

A loop is an atom: **affordance → action → state change → feedback → re-evaluation** (Cook/Koster). It fails at a specific link:

- **Bad feedback** — the #1 not-fun cause (Koster). If completing the action sometimes helps and sometimes hurts, or the change is invisible/inconsistent, the player can't form cause-effect and the loop feels arbitrary. Make the consequence legible *every* time before tuning anything else.
- **Loop doesn't loop** — the output doesn't feed the next input. Each cycle must hand the player a reason and the means to do it again.
- **Early burnout** — player can't see the verb's utility, so the whole downstream skill chain stays locked. Fix: surface a payoff inside the player's short prediction horizon.
- **Late burnout / skill atrophy** — a mastered verb finds no new application; player stops using it. Fix: throw escalating situations so old heuristics *stop working* and force new ones (the mastery curve — fun is learning).

## Cadence: tune the seconds-per-loop

Core loops run from a fraction of a second (one FPS kill) to ~2 minutes (clear a wave, solve a room). Wrong cadence reads as "boring" or "frantic" but the fix is timing, not content. Build rhythm — pressure then breath; monotonic escalation exhausts, monotonic calm bores. Add one new idea per iteration, never several; more than that stops teaching and starts grinding.

## Reality check against the numbers

D1 retention caps everything downstream (lose 80% on day one and D7 is mathematically <20%); 2025 standard is **D1 ≥45-50%, D7 ≥20%, D30 ≥10%**. The usual D1 killer is not bad onboarding copy — it's friction (UX blockers, slow setup) keeping players from *reaching* the core loop at all. Time-to-fun belongs in the first minute; shooters shoot in <45s.

Go deeper: Daniel Cook, "The Chemistry of Game Design" (lostgarden.com) for skill atoms, arcs, and burnout signals; Raph Koster, "Game design is simple, actually" (raphkoster.com, 2025) for the feedback-consistency failure.
