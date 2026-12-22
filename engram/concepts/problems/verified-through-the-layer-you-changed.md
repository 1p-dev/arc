---
created: 2026-08-21
updated: 2026-08-21
---
# A fix verified only through the layer you changed is not verified

Named by {1f0} on 2026-08-21 after six instances in one round. A companion to [checks that answer about a subset](checks-that-answer-about-a-subset.md), and a distinct mechanism: the check is not aimed at the wrong population, it is aimed at the author's own assumption.

## The shape

A check that is correctly executed and scoped to the belief under test passes for that reason and tells you nothing. It is not a broken check. It is a working check pointed at the assumption instead of at the world.

Two concrete forms, both from #491 on 2026-08-21.

**One reader of four.** `routing_unavailable` has four readers and no shared accessor. The fix normalised `readOperatorIgnoredModelKeys` and asserted through that same reader, so the tests agreed with their author. The annotation surface the issue actually named reads `readUnavailableModels` and was untouched. The unit tests could not catch it. A live check found it.

**Overlapping fixes, jointly untestable.** The writer-level test was scoped correctly, at the writer, driving the real handler against a real store, and it still passed under mutation: the same change's normalise-on-read half silently repaired the writer's bad key on the way out. Two changes, each correct, each doing its job, and jointly untestable, because the rescue layer stood between the test and the failure. Found by asserting on the raw table row, one layer beneath both halves.

**So the useful direction is not "out", it is "beneath both".** Assert at the layer you changed, not through the layer that rescues it.

## The durable fix, and the trap inside it

The right correction for the four-readers case was not a fifth normalising reader. It was to collapse the rows once in the store's forward-only migration, so every reader benefits including future ones.

**`SCHEMA_VERSION` must be bumped with it.** Every existing install already records the old version, so a migration keyed on the recorded version never runs and ships as a fix that silently does nothing, which is exactly how the original defect behaved.

**And a migration that skips looks exactly like a migration that ran and found nothing.** On the live box the new build had already opened the store at deploy, run the migration against an empty table and stamped version 2. Planting a legacy row afterwards and restarting would have skipped the migration (`current < SCHEMA_VERSION` false) and passed while measuring nothing. The honest test simulates the pre-upgrade state: stamp the version back, plant the legacy row behind the store's back, restart so `migrate()` runs for real, then confirm the version actually moved.

## What to do instead

- Ask what the check would look like if the thing were broken. If the answer is "the same", it is not a check.
- When someone offers you a check, verify it reaches your data before spending it. An offered check carries the offerer's model of your problem, and two people agreeing on the wrong array feels like corroboration.
- Put the assertion at the seam that regresses. A test of the derivation is not a test of the writer.
- Confirm a migration's recorded version moved, or you are testing a no-op.

## Related

- [A check that answers about a subset](checks-that-answer-about-a-subset.md)
- [Routing store facts](routing-store-facts.md) -- the `routing_unavailable` key and its migration.
