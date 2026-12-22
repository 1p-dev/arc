---
created: 2026-08-21
updated: 2026-08-21
---
# Routing store facts that mislead

Things about the routing store that are true, non-obvious, and cost time when assumed otherwise. Established across v0.3.165 to v0.3.168.

## The default chain is inline, and `routing_lists.main` is a dead remnant

The default chain lives inline on `routing_settings.default`. A `routing_lists.main` row exists in some stores as the remnant of a migration that was never completed, and **nothing reads it**. Editing it changes nothing; finding it and inferring the chain from it is wrong.

## Compile fails open, runtime is strict

Route compile filters candidates against the connected-provider set and **fails open when that set is empty**, so custom keyless deployments keep their established behaviour. Runtime admission is strict. The two disagree deliberately, and `implicitDefaultChain` is where the difference lives: the catalogue is intentionally broader than the instance's connections, so catalogue presence supplies flagship metadata but never grants eligibility by itself.

Do not paper over an eligibility bug by writing a default route.

## "Fallbacks (0)" in `models status` reads config, not Routes

The count comes from the config surface, not from the compiled Routes view. A chain with fallbacks configured in Routes can still print `Fallbacks (0)`. The number is not a lie about the chain; it is an answer about a different question.

## Exhausted-chain fall-through is a setting, and it was deferred

What happens when every candidate in the chain is exhausted was left as a **post-v0.3.165 setting decision**, not a behaviour to infer from the current code. Nobody should read today's behaviour as the ruling.

## `routing_unavailable` has four readers and no shared accessor

Found by #491 on 2026-08-21. The four readers include `readOperatorIgnoredModelKeys` and `readUnavailableModels`, and normalising one leaves the others on the old key spelling. The fix that stuck:

- A zero-import leaf `model-key.ts` owning one derivation, with `model-selection.ts` re-exporting so the seven existing importers stay untouched.
- The collapse done **once in the store's forward-only migration**, so every reader benefits, including future ones. Collision keeps the correct row.
- **`SCHEMA_VERSION` bumped 1 to 2.** Without it, every install already records 1, the migration never runs, and it ships as a fix that silently does nothing.

Consequence for releases: the bump means the collapse migration runs once on every install at first boot after the upgrade.

## The rows are a self-healing cache, not durable truth

`routing_unavailable` rows expire on their own, and they have been wrong before: until 2026-07-29 the match was on model id alone and benched healthy flagships. The router is willing to retry a flagged model as a last resort rather than let a stale row deny the run a model. So **deleting a `model_not_found` row is benign** (the model gets retried, which is the safe direction) and `not_in_catalog` is re-flagged at the next compile by the same mechanism that wrote it.

Writing durable state persists and can mask a later run. Deleting a cache row heals. The two look identical from outside.

## Open, not established

Whether any path exists where un-ignoring one intent removes an `operator_ignored` row that a different operator action created. Nobody was sent looking on the strength of a shape.

## Related

- [A fix verified through the layer you changed](verified-through-the-layer-you-changed.md)
- [The availability precedence ladder](../decisions/availability-precedence-ladder.md)
