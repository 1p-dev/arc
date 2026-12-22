---
created: 2026-08-21
updated: 2026-08-21
---
# Made stale by a neighbour's change, with no diff to point at

Two lanes in the 2026-08-19 round hit the same defect from opposite ends. {11d} put the shape best: neither the parameter nor the check was wrong when it was written, and nothing about either changed. What changed was the world around them. **That is why they survive review: there is no diff to point at.**

## The instances

**Constants sized when the work was worthless (#527).** The orphan chat-index sweep had one production call site, inside `readHistoryPage`. Before #522, dropping a stale row bought nothing: the row was re-read every pass whether or not the sweep removed its header. After #522, that drop is exactly what converts a re-reading session into a skipping one. The sweep's batch size and interval were sized while it was worthless and still trusted once it was valuable. Tuning them was tuning a dial on a machine that was switched off.

**A guard answering "unknown" on a true-when-written premise (#519).** The fault injector's mask check refused provider and model entities outright, commented "Only accounts have a durable operator disable today (PLAN 3.6: provider-level disable is unruled)". True when written. Then #488 ruled and enforced provider-level disable, and model intent landed in `routing_unavailable`. The comment stayed. For an entire round the check that exists to stop a drill passing vacuously answered "unknown" for two of three entity kinds.

**A docblock describing a future that had already arrived (#519, same file).** "until the canon availability fact lands there is no one to ask" -- it had landed the day before. A lane read the docblock, believed the class was unwired, and it cost a round. The same file misled the same reader in the opposite direction hours later.

## Why review does not catch it

Every defence we have is diff-shaped. Review reads changes. Tests assert behaviour that was specified. Blame shows a line last touched when it was correct. A mechanism that becomes wrong because its neighbour changed produces no artefact for any of those to catch, and the commit that broke it is in a different file and is itself correct.

The docblock case is the worst of the three, because prose is load-bearing here and nothing checks it. A stale comment is not inert: it is a confident, specific, wrong answer delivered to whoever is trying hardest to understand the system before touching it.

## The defence

**When a fix changes what a neighbouring mechanism is worth, that mechanism's parameters and premises become stale by that act, and somebody has to go and look.** It is a duty created by the change, not by the calendar. At the end of a fix, ask:

- What did this make valuable that was previously worthless, or vice versa? Those constants were sized under the old economics.
- What did this make knowable that previously was not? Anything answering "unknown", "unruled" or "not wired yet" about this area is now suspect.
- Which comments assert a state of the world rather than describing code? Grep the area for "today", "until ... lands", "not yet", "for now".

## Related

- [A check that answers about a subset](checks-that-answer-about-a-subset.md) -- there the check is aimed at the wrong subject; here it is aimed correctly and the ground moved.
- [The orphan index sweep and the workspace rebuild](orphan-sweep-and-workspace-rebuild.md) -- the #527 economics inversion in full.
