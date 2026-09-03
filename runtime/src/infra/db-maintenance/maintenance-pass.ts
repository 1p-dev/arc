/**
 * The throttled maintenance pass for the orchestration store.
 *
 * One hourly pass that bounds the two tables that grow without one and then
 * reclaims the WAL those deletes generate. It is called from the job
 * orchestrator's 30s tick and self-limits, rather than owning a timer of its
 * own, so the runtime keeps one scheduler.
 *
 * Its own module rather than a function on the domain-event store: it is not a
 * domain-events concern. It prunes `domain_events` (this chunk's table) and
 * `sync_operations` (the workspaces domain's), and the WAL it truncates is the
 * whole file's. The domain-events store therefore owns `domain_events` and
 * nothing else.
 */

import { checkpointOrchestrationWal } from "../../easy-db/orchestration-store.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { pruneDomainEvents } from "../domain-events/store.js";
import { pruneSyncOperations } from "./sync-operations-retention.js";

/** Minimal structured-log shape both TaggedLogger and a console shim satisfy. */
type MaintenanceLogFields = { evt: string; [key: string]: unknown };
interface MaintenanceLogger {
  info(fields: MaintenanceLogFields, msg?: string): void;
  warn(fields: MaintenanceLogFields, msg?: string): void;
}

const MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000; // hourly

type DbMaintenanceState = { lastRunAt: number };

/**
 * The window is shared state on purpose, and through `resolveGlobalSingleton`
 * rather than a module `let`: the orchestrator's tick arrives every 30s, and
 * outside a dist runtime the plugin loader evaluates this module a second time
 * in a registry of its own, so a module-scoped stamp would let each graph run
 * its own hourly pass over the same file.
 */
const STATE_KEY = Symbol.for("easy.db-maintenance.state");
const state = resolveGlobalSingleton<DbMaintenanceState>(STATE_KEY, () => ({ lastRunAt: 0 }));

/**
 * One throttled DB maintenance pass: prune the two unbounded tables, then
 * truncate the WAL. Order matters -- the prunes generate WAL frames, the
 * truncate reclaims them. Best-effort: never throws.
 *
 * The two prunes deliberately use OPPOSITE predicates, and they must stay that
 * way. domain_events is a dispatched-and-done outbox where no old row carries
 * meaning, so a flat global cap is safe. sync_operations is not an outbox: its
 * old rows are baseline sentinels that decide whether the next bisync runs with
 * --resync, so it prunes per group with a never-delete floor. See
 * sync-operations-retention.ts for why an age cutoff there loses user data.
 */
export async function runDbMaintenance(log?: MaintenanceLogger): Promise<void> {
  const now = Date.now();
  if (now - state.lastRunAt < MAINTENANCE_INTERVAL_MS) {
    return;
  }
  // Claim the window up front so a concurrent tick does not also run it.
  state.lastRunAt = now;

  try {
    const deletedEvents = await pruneDomainEvents();
    const deletedSyncOperations = await pruneSyncOperations();
    checkpointOrchestrationWal();
    log?.info({ evt: "db-maintenance", deletedEvents, deletedSyncOperations, walTruncated: true });
  } catch (err) {
    log?.warn({ evt: "db-maintenance-error", error: String(err) });
  }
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
