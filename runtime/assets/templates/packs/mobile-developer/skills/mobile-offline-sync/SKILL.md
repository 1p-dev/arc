---
name: mobile-offline-sync
parent: mobile-core
description: "Offline-first sync done right: local-as-truth, a per-mutation state machine that won't infinite-retry or silently lose edits, and the clock/dedup/conflict traps."
metadata: {"player-one": {"emoji": "🔁", "always": false}}
disable-model-invocation: true
---

# Offline-first sync — the non-obvious parts

mobile-core owns "network is the exception" and "state survives a kill." Here's the architecture that makes that true without infinite retries or lost edits.

**Each queued mutation is a state machine, never a boolean.** Modeling sync as "worked / didn't" is the single biggest cause of infinite retry loops and silently dropped data. Use `PENDING → IN_FLIGHT → SYNCED`, plus `RETRYABLE_ERROR → (backoff) → FATAL_ERROR → DEAD_LETTER`. Stamp `IN_FLIGHT` with a timestamp so a crash mid-send is recoverable: on reopen, anything stuck `IN_FLIGHT` past a timeout reverts to `RETRYABLE_ERROR`.

**4xx is not retryable — only 5xx/408/429/network are.** A 400/403/413 in a retry loop repeats an impossible request forever and burns battery. Branch on status: 4xx (except 408/429) → `FATAL_ERROR`, quarantine to a dead-letter queue with the error preserved for diagnosis. The dead-letter queue is your confession log — what lands there tells you which ordering/validation assumption broke. Cap retries (e.g. ~8) → `DEAD_LETTER`, never loop unbounded. Backoff is exponential **with jitter** so devices don't thundering-herd a recovering server.

**Idempotency keys must come from operation intent, not send-time.** A UUID minted per HTTP attempt defeats dedup — the retry looks like a new op. Derive the key from a stable hash of the mutation (entity + intent + payload), computed identically on client and server. `JSON.stringify` won't do it: key order is unspecified, so two equal mutations hash differently. Use a `stableStringify` (recursively sorted keys) on both sides. Generate record IDs as client-side UUIDs at creation time — this kills the temp-id-to-server-id remapping problem for dependent ops entirely.

**Don't trust wall clocks for last-write-wins.** Users set their clock backward; NTP jumps; VMs pause. A backward clock makes a *newer* local edit look old and get overwritten — a lost edit you'll never catch in testing. Order by a hybrid logical clock (64-bit: physical ms + a logical counter that ticks within the same ms) or server-assigned versions, not device `Date.now()`. For pull cursors, use an **opaque server sync token**, not `last_sync_time` — timestamps silently skip rows on skew.

**Deletes are soft, always.** A hard delete is invisible to a device that was offline when it happened, so the record resurrects on next sync. Carry an `is_deleted` tombstone in deltas; the client deletes locally on seeing it. (Tombstone GC is a separate, later problem.)

**Reduce conflicts at the source instead of resolving them.** Sync operations (op-log: "increment amount by 1", "insert char at index"), not whole-record state, so concurrent edits to *different* fields of one record never collide. Use fractional indices for ordering (insert between 1 and 2 → 1.5) so reorders don't cascade. Pick a conflict policy *per entity*, named explicitly: field-level LWW for low-stakes single-user data; a CRDT (OR-Set for shared lists) only where concurrent collaborative edits are real. Global LWW silently loses edits in collaborative features — that's the trap.

**Download checkpoints atomically.** Never let the UI read a half-applied sync. Apply a server checkpoint all-or-nothing: the local store snaps from one consistent committed state to the next, with no intermediate state visible mid-download. Run sync in one durable, deduplicated worker (Android: `enqueueUniqueWork` with `KEEP`) so two workers can't race the same queue.

Go deeper: ["The Hidden Problems of Offline-First Sync: Idempotency, Retry Storms, and Dead Letters"](https://dev.to/salazarismo/the-hidden-problems-of-offline-first-sync-idempotency-retry-storms-and-dead-letters-1no8) (the state machine + 4xx/dead-letter discipline); [PowerSync — Consistency](https://docs.powersync.com/architecture/consistency) (atomic checkpoints in a real engine).
