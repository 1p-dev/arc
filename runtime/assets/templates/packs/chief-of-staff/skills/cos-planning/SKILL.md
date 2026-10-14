---
name: cos-planning
parent: cos-core
description: "Run the planning cycle: grade last period on the right scale, cut to 3–5 objectives, surface the cross-team dependencies that kill plans, and decide narrow on one-way doors only."
metadata: {"player-one": {"emoji": "🗺️", "always": false}}
disable-model-invocation: true
---

# Planning cycle

The quarterly/annual layer. cos-core owns clearing the path and the alignment-vs-decision split; don't repeat it.

## Grade on two scales, not one

Grading is the input to the new plan, so do it first and do it precisely. Aspirational and committed objectives grade differently:
- **Committed** (the things you promised): red or green, no middle. Anything short of 1.0 is a miss that needs a named reason, even at 0.9.
- **Aspirational** (the stretch): target a ~0.7 average. The band tells you what's wrong, not whether you "succeeded." A consistent 1.0 means sandbagging — goals set to be hit, not to stretch. A sub-0.3 average is a *capacity* signal, not a performance one — you took on more than the team could carry; fix the load, not the people.
- The raw average is a starting number, not the grade. Override it for impact: two PR placements both score 0.67, but one was a WSJ front page that drove real pipeline — that one is a 0.9. Judgment beats arithmetic here.
- Keep this scoring out of comp and review entirely. The moment grades feed performance ratings, everyone sandbags next cycle and the instrument dies.

## Cut to 3–5, tie every initiative to a KR

The job is to force the cut — twenty priorities is none. Each objective gets a number and a date so "done" isn't opinion. Any initiative that doesn't ladder to a stated KR is a drop candidate; surface it as such rather than letting it ride.

## Map dependencies, and watch the budget

The plan dies where two teams each assumed the other owned the thing, or where one team sat at the center of everyone's dependencies and nobody sequenced it. Map cross-team dependencies and capacity before lock, and force the collision conversations — this is the value line owners miss heads-down in their own function.
The quieter killer: a plan whose budget/staffing is decoupled from its milestones is fiction by Q1. The classic failure is one team staffing up on the *original* timeline while the upstream dependency it relies on has already slipped three weeks. Tie spend to milestones, not to the calendar.

## Stress the plan before you lock it

Run a pre-mortem: assume the plan has already failed, have everyone write the reasons silently and alone first, then round-robin. Two gotchas decide whether it works — do it *before* commitment hardens, and keep the principal whose plan it is out of the room; their presence collapses the candor the exercise exists to produce. Convert the surfaced risks into explicit kill criteria *now*, while evaluation is still cheap. Once a plan has political momentum, no one will call it.

## Debate wide, decide narrow

The offsite builds commitment; it does not decide live. Guard against consensus theater — silence is not agreement. Force real signal with confidence voting or an explicit disagree-and-commit, so dissent goes on the record and is then genuinely dropped.
"Decide narrow" has a sharp meaning: the principal personally owns the *one-way-door* calls — irreversible, expensive to unwind. Everything reversible (two-way door) gets delegated to the owner with a metric and a date. Pulling reversible decisions up to the principal is how planning seizes up; pushing irreversible ones down is how it blows up.

## Then make it visible

Publish objectives, owners, and KRs, and wire them into cos-cadence so the weekly/monthly review measures against them. A plan reviewed only quarterly is managed quarterly — by the time a quarterly review surfaces a problem, it has compounded for weeks. A plan that isn't on a rhythm is a document, not a plan.

Go deeper: What Matters (Doerr/Google) on OKR grading bands and committed-vs-aspirational scoring; Gary Klein, "Performing a Project Premortem" (HBR, 2007).
