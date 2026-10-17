/**
 * The throttled maintenance pass: the runtime's one periodic sweep.
 *
 * One hourly pass that bounds the tables that grow without one and then
 * reclaims the WAL those deletes generate. It runs as its own hourly job,
 * `db-maintenance`, on the gateway's maintenance scheduler (#13), registered by
 * the job orchestrator's service, so it never shares a tick with another
 * maintenance job -- and so a domain that needs sweeping has somewhere to be
 * swept from without minting a timer of its own. It still self-limits to once
 * an hour, which is what keeps an in-process restart from running it again
 * early: the window outlives the service that registers the job.
 *
 * Its own module rather than a function on the domain-event store: it is not a
 * domain-events concern. It prunes `domain_events` (that chunk's table) and
 * `sync_operations` (the workspaces domain's) in `orchestration.db`, and the
 * A2A pairing leftovers in `1p.db`. The WAL it truncates is the orchestration
 * file's. The domain-events store therefore owns `domain_events` and nothing
 * else.
 */

import { pruneA2aLateSendMarks } from "../../a2a/store/contexts.js";
import { pruneExpiredA2aPairingRequests } from "../../a2a/store/pairing-requests.js";
import { checkpointOrchestrationWal } from "../../player-one-db/orchestration-store.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { pruneDomainEvents } from "../domain-events/store.js";
import { pruneSyncOperations } from "./sync-operations-retention.js";

/** Minimal structured-log shape both TaggedLogger and a console shim satisfy. */
type MaintenanceLogFields = { evt: string; [key: string]: unknown };
interface MaintenanceLogger {
  info(fields: MaintenanceLogFields, msg?: string): void;
  warn(fields: MaintenanceLogFields, msg?: string): void;
}

/** How often the pass runs: the interval of its job, and the window it keeps. */
export const DB_MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000;

/**
 * How early the window opens. The job is timed on the monotonic clock and the
 * window on the wall clock, so a wall clock running a few milliseconds slow
 * would find each hourly run just inside the hour and skip it, and the pass
 * would run every two hours.
 */
const WINDOW_SLACK_MS = 60_000;

type DbMaintenanceState = { lastRunAt: number };

/**
 * The window is shared state on purpose, and through `resolveGlobalSingleton`
 * rather than a module `let`: it has to outlive an in-process restart, and
 * outside a dist runtime the plugin loader evaluates this module a second time
 * in a registry of its own, so a module-scoped stamp would let each graph run
 * its own hourly pass over the same file.
 */
const STATE_KEY = Symbol.for("1p.db-maintenance.state");
const state = resolveGlobalSingleton<DbMaintenanceState>(STATE_KEY, () => ({ lastRunAt: 0 }));

/**
 * One throttled DB maintenance pass: prune the unbounded tables, then truncate
 * the WAL. Order matters -- the prunes generate WAL frames, the truncate
 * reclaims them. A failure of the pass is thrown on, so the maintenance
 * scheduler counts it and Background Tasks shows it (#69), and the job's
 * `onError` logs it; it used to be caught and logged here as
 * `db-maintenance-error`, so the page showed every failed pass as OK.
 *
 * `force` is the operator's Run now: the pass runs inside the hour as well, and
 * the hour starts again from it.
 *
 * The two orchestration prunes deliberately use OPPOSITE predicates, and they
 * must stay that way. domain_events is a dispatched-and-done outbox where no
 * old row carries meaning, so a flat global cap is safe. sync_operations is not
 * an outbox: its old rows are baseline sentinels that decide whether the next
 * bisync runs with --resync, so it prunes per group with a never-delete floor.
 * See sync-operations-retention.ts for why an age cutoff there loses user data.
 *
 * The A2A prune is third and has a catch of its own, for two reasons. It writes
 * a DIFFERENT file (`1p.db`), so a failure there is unrelated to the WAL
 * being reclaimed here and must not cost the others an hour; and its tables are
 * only there once the A2A migration has run, which on an instance mid-upgrade
 * is not a fault worth a warn on the whole pass. What it removes is pairing
 * requests past their expiry and the peer rows they stranded -- the rows an
 * unauthenticated caller can make this instance write. Expiry itself is a
 * read-time filter in the store; this is what reclaims. It also empties the
 * late-send marks of conversations that ended or went quiet a week ago
 * (`pruneA2aLateSendMarks`): columns on rows that already exist, read by a
 * partial index that holds only the rows carrying one.
 */
export async function runDbMaintenance(log?: MaintenanceLogger, opts: { force?: boolean } = {}): Promise<void> {
  const now = Date.now();
  if (!opts.force && now - state.lastRunAt < DB_MAINTENANCE_INTERVAL_MS - WINDOW_SLACK_MS) {
    return;
  }
  // Claim the window up front so a concurrent tick does not also run it.
  state.lastRunAt = now;

  const deletedEvents = await pruneDomainEvents();
  const deletedSyncOperations = await pruneSyncOperations();
  checkpointOrchestrationWal();
  const pairing = await pruneA2aPairingLeftovers(log);
  const lateSendMarks = await pruneA2aLateSendLeftovers(log);
  log?.info({
    evt: "db-maintenance",
    deletedEvents,
    deletedSyncOperations,
    walTruncated: true,
    deletedPairingRequests: pairing.requests,
    deletedPairingPeers: pairing.peers,
    clearedLateSendMarks: lateSendMarks,
  });
}

/** The A2A half, kept from costing the rest of the pass an hour if it fails. */
async function pruneA2aPairingLeftovers(log?: MaintenanceLogger): Promise<{ requests: number; peers: number }> {
  try {
    return await pruneExpiredA2aPairingRequests();
  } catch (err) {
    log?.warn({ evt: "db-maintenance-a2a-error", error: String(err) });
    return { requests: 0, peers: 0 };
  }
}

/** The late-send marks, on their own catch so neither A2A prune costs the other. */
async function pruneA2aLateSendLeftovers(log?: MaintenanceLogger): Promise<number> {
  try {
    return await pruneA2aLateSendMarks();
  } catch (err) {
    log?.warn({ evt: "db-maintenance-a2a-late-send-error", error: String(err) });
    return 0;
  }
}

/**
 * How long until the hour since the last pass is up: 0 when it already is. The
 * first run of the hourly job waits this long, so a service started again in the
 * same process keeps the pass's cadence instead of starting the hour over.
 */
export function dbMaintenanceDueInMs(now: number = Date.now()): number {
  const dueInMs = state.lastRunAt + DB_MAINTENANCE_INTERVAL_MS - now;
  return Number.isFinite(dueInMs) && dueInMs > 0 ? Math.min(dueInMs, DB_MAINTENANCE_INTERVAL_MS) : 0;
}

/**
 * Test-only: forget the last run so the next call is not throttled, or set it
 * to a past instant to simulate the window elapsing. Production never calls it.
 * The window lives on `globalThis`, so it survives `vi.resetModules()` and
 * persists across cases within a vitest fork.
 */
export function setDbMaintenanceLastRunForTests(lastRunAt: number): void {
  state.lastRunAt = lastRunAt;
}

/** Test-only: read the claimed window, to assert it is taken before the work. */
export function dbMaintenanceLastRunForTests(): number {
  return state.lastRunAt;
}
