---
name: backend-system-design
parent: backend-core
description: "The hard-won trade-off calls in service boundaries, DDD, and the outbox/CQRS/saga patterns — the gotchas that bite in production, not the textbook definitions."
metadata: {"player-one": {"emoji": "🏛️", "always": false}}
disable-model-invocation: true
---

# System design — the non-obvious calls

Core already settled: one writer per fact, outbox over dual-write, eventual across boundaries / strong within. This is the depth — where those rules get sharp, and what bites.

## Boundaries: bounded context is the ceiling, not the service

- A bounded context is the *largest* safe boundary (one ubiquitous language, no model conflict) — not the service. A context can stay a modular monolith; a service is a context split *further*, and DDD gives no heuristic for that cut. So extract a service from inside a proven context; never make every context a service on day one.
- Splitting by data nouns (User, Product, Order) reproduces the monolith's coupling over a network — slower, same tangle. Split by behavior/invariant. Tables-to-services is the classic distributed-monolith generator.
- Distributed-monolith tells: services that must deploy together, share a database/tables, or chain synchronous point-to-point calls. The chatty-sync chain is the killer — a 20 ms latency bump on one hop can shed ~80% of end-to-end throughput, and one slow dependency cascades the whole path. If they ship together, they're one service wearing a costume.

## Outbox: the operational risk isn't what you think

- Polling-publisher is fine to a few thousand events/s and easier to debug — start there. Move to CDC (Debezium/WAL) only when DB load or latency hurts; CDC's real cost is *ops*, not CPU. The thing that pages you is **WAL/replication-slot retention** — set `max_slot_wal_keep_size`, alarm on slot lag in bytes, or a stalled connector fills the disk and takes the primary down.
- At-least-once even with CDC (walsender ships, crashes before the LSN ack) — consumers must dedup. Per-entity ordering needs partition key = aggregate_id; across entities, expect reorder.
- At scale the outbox *table* is the problem: bloat, vacuum, and SELECT…FOR UPDATE lock contention. Zapier hit SQLITE_BUSY at ~15k/s and found hash-shard counts are a one-way door — restart-time VACUUM on a backlog delays recovery exactly when you need it.

## CQRS: no read-your-own-writes

- Async read models don't read-your-own-writes — the command returns, the query still shows stale. Don't paper over it with a sync read of the write store (that defeats CQRS); fix it client-side with an optimistic update + a version token to reconcile. Quantify projection lag under peak load — "eventual" is a number you measure, not a vibe.
- Use CQRS only when read and write shapes genuinely diverge. The read model is rebuildable and never the source of truth; if it's the only copy of something, it isn't a read model.

## Saga: it's ACD, not ACID — you lose isolation

- A saga has no I. Concurrent sagas read each other's half-done state. Add a countermeasure by hand: semantic lock (flag the row IN_PROGRESS), commutative updates, or reread-before-write. There is no rollback — every step needs an explicit compensation, and compensation runs in a world that moved on (emails sent, APIs called).
- Order steps around the **pivot transaction** (the last that can't fail / first that can't be undone): everything before is compensatable, everything after retriable — so you never write an undo for the un-undoable.
- Choreography for ≤3 linear steps; orchestrate once there's branching or more — distributed if/else across event handlers is unreadable and untestable. Make the orchestrator's own state change + next command atomic via the outbox.

Go deeper: Chris Richardson, microservices.io/patterns/data/saga.html (isolation countermeasures, pivot transaction). Zapier Engineering, "Lessons from using the outbox pattern at scale."
