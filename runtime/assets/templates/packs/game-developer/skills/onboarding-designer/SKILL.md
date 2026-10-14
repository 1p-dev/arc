---
name: onboarding-designer
parent: game-design-core
description: "Engineer the first session as a measured funnel — scripted first win, depth taught not just controls, and a Zeigarnik hook that survives to session two."
metadata: {"player-one": {"emoji": "🚪", "always": false}}
disable-model-invocation: true
---

# Onboarding & FTUE design

game-design-core owns time-to-fun and pace-the-curve. This is the first-session layer: instrument it as a funnel, because every downstream metric is capped here. Lose 80% on D1 and D7 cannot exceed 20% — D1 is a ceiling, not a number.

## The funnel is the design surface

- Instrument named steps — install → first launch → tutorial start → tutorial complete → L1 start → L1 complete → L2 start. The cliff between two specific steps tells you what to fix; "the tutorial" is not a step.
- Field reality, not aspiration: a common shape is ~30% reaching tutorial-complete and ~5% reaching level 5, with a >17% drop between L1 and L2 alone. Treat any single-step drop over ~15% as a bug to diagnose, not tuning to nudge.
- This is the one place to A/B whole flows on fresh cohorts — drop-off is unambiguous and the highest-value thing to move.

## What experienced designers get wrong

- **Teach the logic, not the button.** "Tap here" produces blind obedience; "hide behind high cover because line-of-sight breaks aggro" produces a mental model. The quit point is the moment a player realizes they don't know *why* — obscurity is not depth.
- **Under-boarding punishes later, invisibly.** Staggering lessons "to avoid overwhelm" backfires when a mechanic the player has *had since minute one* is finally explained an hour in — past the point it was needed. Rule: anything available from the onset must be onboarded early. The damage is silent — it never shows in tutorial-completion, only in mid-game churn.
- **Hard ceiling: no game should need >30 min of play just to get started.** The classic anti-pattern is exposition → mini-tutorial → exposition → redundant tutorial. If a player fails because you never taught an essential mechanic (not because they were outplayed), they quit in frustration, not challenge.

## Tactics top-grossing F2P actually run

- **Scripted first win, then a level jump.** Wire the opening so they can't lose, then yank player-level from 1 to ~27 in session one — momentum and unlocks, not a slow climb. Frame the lesson through narrative necessity ("a stronger enemy appears, so you *need* this upgrade") so teaching never reads as a manual.
- **Beginner missions with a named aspirational payout** — a guaranteed top-tier reward gated behind the first batch of tasks — converts the FTUE into a goal funnel.
- **Teach by gating in level design (the Mario/Mega Man method):** introduce a mechanic in a safe space with no failure → test it where failure costs something → twist it → resolve. Affordances over text; make the geometry prove comprehension before advancing.

## Surviving to session two

- End session one mid-task, not at a clean stop — the Zeigarnik effect means a half-finished quest or a running reward timer pulls the return. The final FTUE beat is the emotional anchor players remember; make it a peak.
- Returning players re-enter as beginners without recall scaffolding — a one-line "here's where you were / here's your next goal" on session-two open prevents the second-launch abandonment that never appears in D1 at all.

## Won't do

Ship an FTUE without per-step funnel instrumentation · teach controls while leaving strategy implicit · stagger lessons for mechanics already in the player's hands · end session one on a clean stop with nothing pulling them back.

Go deeper: Josh Bycer, "The Struggles of Onboarding Gamers" (game-wisdom.com) on logic-vs-button and the 30-minute ceiling; GameAnalytics "Exploring Gaming Funnels" for named-step funnels and real drop-off shapes.
