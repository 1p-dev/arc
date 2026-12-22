# The SQLite write census: closing the busy_timeout class

Lane `fix-loop-writes-census`, 2026-09-06. Follows
`fix-event-loop-block-193`, `-194`, `fix-run-path-audit-followups`, `-195`,
which each found one instance of this defect from one shakedown.

## The defect, restated

Every writable SQLite connection in the runtime but one opens with a non-zero
`PRAGMA busy_timeout`. That pragma is a sleep-retry loop inside the C call, on
the thread that runs the event loop. A synchronous write on such a connection
stops the whole process -- no timers, no I/O callbacks, no readiness probe --
for as long as another writer holds the file's WAL lock.

## The correction that matters most

**Each of these database files has exactly ONE writable connection inside the
runtime process, and a single thread cannot contend with itself.** So the
pragma can only fire when another PROCESS holds the lock. Which processes those
are had never been checked; all four preceding lanes reason from the same
unverified sentence ("a CLI invocation, a sandboxed runtime principal, an
`player-one-vault` wrapper").

Checked here with a `node:sqlite` interposer loaded into the built CLI with
`--require`, against an isolated state dir:

- `1p gateway call` **opens no database at all** -- it talks to the gateway
  over the socket. The 0.3.195 lane's attribution of its holder to that command
  does not hold. Its fix is still right (an off-loop wait is strictly better),
  but the holder on `orchestration.db` is asserted, not observed.
- The routine CLI open is a **reader**. `CREATE TABLE IF NOT EXISTS` on an
  existing table costs 0 ms and takes no write lock: measured, a 3000 ms holder
  on `providers.db` did not delay `1p skills list` at all (1.87 s against a
  1.79 s uncontended control). "Every CLI invocation is a holder" is false.
- Genuine cross-process writers, observed: `1p models list` writes
  `routing.db` and `providers.db`; `1p memory search` rebuilds the memory
  index (16 statements, through a tmp file) and agents run it from sandboxes.
- `services/search-indexer` opens `orchestration.db` read-write but only reads,
  so it takes no writer lock. `scripts/probes/debug/wipe-session-index.sh` is a
  real cross-process writer on it, and operator-driven.
- **`player-one-vault` does not open `vault.db`.** `write-slot.ts` names "an
  `player-one-vault` wrapper opening the same file" as a holder; the wrapper is a
  **Go binary** (`services/vault/cmd/player-one-vault`) that reaches the broker over a
  unix socket, and the whole Go tree imports no SQLite driver.
- So the honest classes are: **observed** -- `providers.db`, `routing.db`, the
  memory store, the auth-profile lock; **by design** -- `orchestration.db`
  alone, via an operator debug probe; **gateway-only** -- everything else,
  including all three stores the preceding lanes converted (`1p.db`,
  `sessions.db`, `orchestration.db`'s siblings) plus `vault.db`, `usage.db` and
  `phone-lines.db`. `recordUsageEvent` is the fattest per-turn transaction in
  the census -- `BEGIN IMMEDIATE` plus two statements on every model call -- and
  nothing in this repository can make its pragma fire.

## Two corrections to the 0.3.193 record

Its nine stores were "1p.db, orchestration.db, sessions-db, usage-db,
routing, providers, vault, telephony lines, qmd". The count is right, one
member is wrong:

- **qmd is opened `readOnly`** and never writes. It is not in the class.
- The ninth is the **memory store** (`memory/manager-sync-ops.ts`), which that
  grep could not reach: it builds the connection as
  `new (requireNodeSqlite().DatabaseSync)(file)`, not `new DatabaseSync(`.
  The same spelling hides `agents/team-chat/thread-store.ts`, an eleventh
  connection nobody had counted.

Two connections carry **no** `busy_timeout` (`team-chat.db`, `history.db`): a
contended write there throws at once rather than blocking. A different defect
-- a dropped row rather than a stopped loop -- and not this class.

## What a write must satisfy to reach the slot

`runSqliteWrite` retries `run` after a busy failure, so `run` must take the
write lock as its first act and have written nothing when it can fail. Three
shapes fail that test and are the reason several hot writes stay synchronous:

1. **A DEFERRED `BEGIN`** -- `sessions-db.ts::dbDeleteKeys` (the 0.3.194 lane's
   reason, still right), `routing.db::writeRoutingTable`,
   `providers.db::setProviderOrder`.
2. **Two statements outside a transaction** -- `sessionIndexAddTokens`, which
   runs on every model call. Giving it a `BEGIN IMMEDIATE` would make it
   eligible, but that is an atomicity change on cumulative token counters and
   belongs in its own lane with its own test.
3. **A synchronous caller contract.** `turn-stamping.ts` runs inside the
   monkey-patched `SessionManager.appendMessage`, a synchronous pi API
   returning a message id; `readHistoryPage` is synchronous end to end;
   `getRouteActivation` sits under a synchronous `resolveRoute`. These are not
   convertible without changing a contract, which is not a behaviour-preserving
   move.

## The open question of the class

None of this makes the four preceding fixes wrong: waiting off the loop costs
nothing (the slot's first attempt is still synchronous on the caller's stack) and
removes a five-second stall the moment a holder appears. But **the tenant's
holder has never been identified, and it is not in this repository.** The 0.3.195
capture is unambiguous that one existed -- a single `INSERT` into `domain_events`
spanning a 3250 ms block cannot be the statement's own cost.

The candidates a repository scan cannot see are an operator at a shell, a backup
tool, and -- the one to look at first -- **two runtime processes overlapping on
one volume during a rolling restart**, which is the default k8s strategy and
would produce exactly this shape: multi-second contention on every store at once,
around a deploy. Nobody with the manifest has checked.

`gateway-only` in the census means "nothing in this repository", not "nothing".

## Converted here

- `1p.db` -- `recordExternalUserActivity`, the unconditional per-turn upsert
  every inbound external-user message makes. The 0.3.194 lane named it in the
  same sentence as the `sessions.db` writes it did convert, and left it.
  1489 ms of blocked loop -> 2 ms.
- `routing.db` -- the periodic maintenance pass (which ends in
  `PRAGMA wal_checkpoint(TRUNCATE)`, a checkpoint on a `setInterval` nothing
  waits for), `setSessionRoute`, `deleteSessionRoutingRows`. 1483 ms -> 7 ms,
  1476 ms -> 3 ms.

## The guard

`runtime/src/player-one-db/sqlite-write-census.test.ts` holds the census as data and
checks it against a live scan: a new connection cannot appear undeclared, a
busy timeout cannot change silently, a new writing module cannot appear
undeclared, and a module recorded as routed through the slot cannot quietly
stop. Shaped after `migrations/marker-writers.test.ts`; the list can only
shrink.

It works per module, not per statement, and says so. Statement-level routing is
held by the `*.contended.test.ts` suites, which measure the event loop against
a real cross-process holder rather than reading source.

## Left, with the reason recorded

`vault.db` (112 write sites, three writes per secret-using tool call, two of
them hidden inside methods that read, and a synchronous `#audit` with about
forty callers); the memory store (36 write sites, all inside `async` methods,
so tractable but large); `providers.db`'s three per-request operator writes;
and every `orchestration.db` writer outside the outbox. Each is a lane.
