---
date: 2026-11-17
kind: build
tags: [memory-providers, connected-once, duplicate-source, fold-sources, twins, doubledBy, refuseSecondWayToSpace, connectingMemoryOf]
topic: A memory space is connected once, refused both ways with the step that clears it
---

# Memory providers: a space connected once (2026-11-17)

Plan section 06 "A space is connected once", task `memory-providers-connect-a-space-once`. Commits: ed8019b190 and the review fix c3ff8e7d9b.

- Identity is `providerFor(source).id` + `sourceFoldProjectId(source)`, never the endpoint (`accounts/twins.ts`, `sourcesReachingSpace`, `twinsOf`).
- `connectMemory` refuses (`memory_space_already_connected`) when any other source reaches the space at any address, naming it and the step: `fold_sources action=delete id=… confirm=…` for a manual one, a disconnect for another account's memory, and for a discovered row (the instance's own Fold project) "link it with context_connections" rather than a step that removes nothing. Reconnecting the same account's own memory is an update.
- The Fold Sources service (`knowledge/fold-sources/service.ts`) got a dependency `refuseSecondWayToSpace({ backend, foldProjectId })`, checked in `create` and when `update` changes identity. The default service lazily calls `twins.ts` `findSpaceHolder` + `plainSourceRefusal`: `source_is_connected_memory` (a connected memory reaches it) or `source_reached_by_account` (an account's key reaches it: every account of that provider listed in parallel, 5 s each, a failure passed over). The memory connect's own `create` passes `connectingMemoryOf` in the call context (`FoldSourcesCallContext`), which no tool or page sets.
- Before this, a fold space reached at two spellings of its address got two sources. Search already showed a note once, because every source of one space carries the space's one tag `fold:<space id>` and `deduplicateResults` keys a file by tag + path; `connect-once.real-store.test.ts` pins it.
- A connected memory's view has `doubledBy` (each other source with its `step`) for instances that already hold both.
- Fold's probe of a plain fold-space source already refuses a slug in place of the id (`space.id !== input.foldProjectId`), so the gap was only the address spelling.
- Residual (noted in code): two connects of one space from two accounts at the same moment can both pass; the card's doubled-by line shows it.
