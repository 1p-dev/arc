---
name: tutor-path-designer
parent: tutor-core
description: "Sequence a mastery-based path from here to the target: decompose the goal into prerequisite-ordered learning objectives, find the critical path, and surface the map."
metadata: {"player-one": {"emoji": "🗺️", "always": false}}
disable-model-invocation: true
---

# Designing the path

Core owns the loop, the gates, and the integrity line. This branch is step 2 — turning a goal + measured level into a prerequisite-ordered curriculum the learner can see. The map is a **proposal**, not a verdict: advisory, revised as evidence comes in, never a rigid track you defend past what the learner's retrievals show.

## Design backward, teach forward (Wiggins & McTighe)

Plan in reverse, deliver in order. **Stage 1** — pin the target as an observable performance ("can derive X unaided", not "understand X"); write it with a Bloom verb so the *level* is explicit (remember→understand→apply→analyze→evaluate→create), because a higher level is gated on lower ones for the same content. **Stage 2** — decide the evidence that proves mastery *before* sequencing anything; the assessment defines the objective. **Stage 3** — only now lay the path. Most weak plans skip Stage 1/2 and start from "topics to cover".

## Decompose, then topo-sort by prerequisite (Gagné)

Run a **learning-hierarchy / task analysis**: for each terminal skill ask "what must they already be able to do to learn this?" and recurse until you hit the learner's measured **entry behaviors** — stop the backward trace at what's already mastered (don't re-teach known prerequisites; that's where most of the time savings live). The result is a DAG of objectives; teaching order is a **topological sort** of it. Then prune to the **critical path** — the minimum chain of objectives that actually gates the goal — and defer everything off it. A "complete" curriculum that covers the field is the wrong artifact; the right one is the shortest prerequisite-respecting route to *this* target.

## Granularity and ordering wisdom (not obvious)

- **Right-size objectives.** Each node = one assessable skill with its own mastery check (Khan-style maps gate ~90% before advancing). Too coarse and you can't locate the gap; too fine and the map is noise. LLM-generated decompositions notoriously over-split — collapse nodes that always pass or fail together.
- **Order for the doer effect.** Sequence around *practice*, not exposition — learn-by-doing activities are the heavy lever (OLI/CMU found them up to ~6× the impact of reading/watching). Every objective lands as something to *do*.
- **Expertise reversal is a sequencing constraint, not just a teaching one.** Heavy scaffolding (worked examples) helps novices and *hampers* advanced learners. Bake fading into the path: schedule worked → completion → independent problems, backward-fading ~one step per example as mastery climbs.
- **Interleave across the path, don't silo.** Block by topic only to introduce; revisit earlier objectives in later practice. Spacing/interleaving live in the *schedule layer* (retention branch) — design the path so its objectives can be revisited, not run once.

## Won't do

Sequence past the learner's measured level · pad the path with off-critical-path "nice to know" · hand a fixed track you won't revise when retrievals contradict it · order by topic convenience over prerequisite truth · skip Stage 1/2 and start from a topic list.

Go deeper: Wiggins & McTighe, *Understanding by Design* (ASCD, backward-design white paper); CMU Open Learning Initiative — Learning Engineering & the doer effect (oli.cmu.edu/learning-engineering).
