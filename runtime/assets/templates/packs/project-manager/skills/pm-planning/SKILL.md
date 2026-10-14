---
name: pm-planning
parent: pm-core
description: "Decompose to deliverables, find the path that actually carries risk, estimate from the outside view at 50%, and pool the safety into one right-sized buffer."
metadata: {"player-one": {"emoji": "🗺️", "always": false}}
disable-model-invocation: true
---

# Planning, estimation & scheduling

pm-core owns the DoD/scope/single-owner gates and order of work. This is the craft layer: the non-obvious moves and the gotchas learned the hard way.

## Decompose to deliverables — but only as far ahead as you can see

- Leaf = a thing that's done-or-not with an acceptance test, ownable in days. The 100% rule (children sum to the parent) is table stakes; the real discipline is **rolling-wave**: detail the next wave to leaf level, leave later work as coarse packages. Decomposing month-9 work now is waste — the cone of uncertainty means it'll be re-cut anyway, and the false precision gets mistaken for a commitment.

## Estimate from the outside view, at 50%

- The single biggest accuracy lever is **reference-class forecasting** (Flyvbjerg): anchor on the distribution of comparable *finished* projects, not on summing your own optimistic bottom-up estimates. Bottom-up summing is where the planning fallacy compounds. Get a base rate first, then adjust.
- Estimate each task at its **50% / coin-flip** duration, stripped of pads (per-task safety is burned by the behaviors pm-core flags). To elicit a real P50, fight anchoring: ask the high and low bounds as *separate* questions ("above what value is there only a 5% chance?"), then check the range with the equivalent-bet test — if you'd rather bet on a 90% wheel than on your interval holding, it's too narrow. Almost everyone's intervals are too narrow.

## Pool the safety — but size it, and respect fat tails

- One project buffer at the end + **feeding buffers** where side-chains merge in. Don't size it by the lazy **50%-of-the-chain** rule — that systematically *over*-buffers long chains. Square-root-of-sum-of-squares is tighter (variances cancel), **but it collapses under estimation bias** — so it only works *after* you've debiased estimates via the outside view. Debias first, then SSQ.
- The cancel-out assumption fails on **fat-tailed** work (most project types: integrations, novel scope, anything with regulatory/vendor dependence). There the tail isn't smoothed away — plan against the *known* black-swan classes for your project type, and compress the timeline, because speed shrinks the window a black swan can crash through.

## The path that carries risk isn't always THE critical path

- The longest chain sets the floor, but **merge bias** makes convergence points the real danger: where N paths feed one milestone, *any* of them can slip it, so a near-critical path with a 0.4 **criticality index** can hurt you more than the nominal critical path. Single-path CPM/PERT understates this; only Monte Carlo (or watching the merge points by hand) surfaces it. Re-find it after every material change — and watch the near-critical paths, not just the winner.
- To compress, target **drag**, not duration: a critical task's drag = min(its duration, the least float of anything parallel to it). Drag tells you how many days *removing this task buys back*. Buy acceleration only where drag cost > the cost to accelerate. Resource contention is a hidden serializer — two "parallel" tasks on one person have zero parallelism; level before you trust the path.

## Won't do

Decompose far-future work to false precision · sum bottom-up estimates with no outside-view base rate · quote one padded number · 50%-size the buffer reflexively · trust SSQ on un-debiased estimates · optimize the critical path while a fat-tailed feeder or a high-criticality near-path goes unwatched.

Go deeper: Flyvbjerg & Gardner, *How Big Things Get Done* (reference-class forecasting, fat tails, black-swan classes); Devaux, *Total Project Control* (critical-path drag & drag cost).
