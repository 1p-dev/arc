/**
 * The throttled maintenance pass: the runtime's one periodic sweep.
 *
 * One hourly pass that bounds the tables that grow without one and then
 * reclaims the WAL those deletes generate. It is called from the job
 * orchestrator's 30s tick and self-limits, rather than owning a timer of its
 * own, so the runtime keeps one scheduler -- and so a domain that needs
 * sweeping has somewhere to be swept from without minting a second timer.
 *
 * Its own module rather than a function on the domain-event store: it is not a
 * domain-events concern. It prunes `domain_events` (that chunk's table) and
 * `sync_operations` (the workspaces domain's) in `orchestration.db`, and the
 * A2A pairing leftovers and expired content grants in `easy.db`. It also sweeps
 * the inbound file partials nothing can finish, which are on disk rather than in
 * a table and which the managed temp reaper structurally cannot see. The WAL it
 * truncates is the orchestration file's. The domain-events store therefore owns
 * `domain_events` and nothing else.
 */

import { reapAbandonedA2aPartials, reapExpiredA2aContentGrants } from "../../a2a/files/reaper.js";
import { pruneExpiredA2aPairingRequests } from "../../a2a/store/pairing-requests.js";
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
 * One throttled DB maintenance pass: prune the unbounded tables, then truncate
 * the WAL. Order matters -- the prunes generate WAL frames, the truncate
 * reclaims them. Best-effort: never throws.
 *
 * The two orchestration prunes deliberately use OPPOSITE predicates, and they
 * must stay that way. domain_events is a dispatched-and-done outbox where no
 * old row carries meaning, so a flat global cap is safe. sync_operations is not
 * an outbox: its old rows are baseline sentinels that decide whether the next
 * bisync runs with --resync, so it prunes per group with a never-delete floor.
 * See sync-operations-retention.ts for why an age cutoff there loses user data.
 *
 * The A2A prune is third and has a catch of its own, for two reasons. It writes
 * a DIFFERENT file (`easy.db`), so a failure there is unrelated to the WAL
 * being reclaimed here and must not cost the others an hour; and its tables are
 * only there once the A2A migration has run, which on an instance mid-upgrade
 * is not a fault worth a warn on the whole pass. What it removes is pairing
 * requests past their expiry and the peer rows they stranded -- the rows an
 * unauthenticated caller can make this instance write. Expiry itself is a
 * read-time filter in the store; this is what reclaims.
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
    const pairing = await pruneA2aPairingLeftovers(log);
    const content = await reapA2aContentGrants(log);
    const partials = await reapA2aInboundPartials(log);
    log?.info({
      evt: "db-maintenance",
      deletedEvents,
      deletedSyncOperations,
      walTruncated: true,
      deletedPairingRequests: pairing.requests,
      deletedPairingPeers: pairing.peers,
      deletedContentGrants: content.grants,
      deletedContentTempFiles: content.tempFiles,
      skippedContentTempFiles: content.skippedTempFiles,
      deletedInboundPartials: partials.removed,
      failedInboundPartials: partials.failed,
    });
  } catch (err) {
    log?.warn({ evt: "db-maintenance-error", error: String(err) });
  }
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

/**
 * The expired shares, and the temporary files this runtime owns behind them.
 *
 * Isolated from the rest of the pass for the same reason the pairing prune is:
 * a fault reclaiming a share must not cost the WAL checkpoint its hour. It
 * never touches a user's own file -- `files/reaper.ts` is the owner of that
 * rule and of the guard behind it.
 */
async function reapA2aContentGrants(
  log?: MaintenanceLogger,
): Promise<{ grants: number; tempFiles: number; skippedTempFiles: number }> {
  try {
    return await reapExpiredA2aContentGrants(
      log ? { log: { warn: (message: string) => log.warn({ evt: "db-maintenance-a2a-content", message }) } } : {},
    );
  } catch (err) {
    log?.warn({ evt: "db-maintenance-a2a-content-error", error: String(err) });
    return { grants: 0, tempFiles: 0, skippedTempFiles: 0 };
  }
}

/**
 * The partials of transfers that will never finish.
 *
 * ISOLATED LIKE THE TWO ABOVE, and for one more reason of its own: it is the
 * only arm of this pass that touches the filesystem rather than a table, so a
 * fault in it must not cost the WAL checkpoint its hour either.
 *
 * It exists because the managed temp reaper cannot see these. That sweep walks
 * DIRECT CHILDREN of the managed root and skips anything whose newest identity
 * time is inside seven days; `a2a-inbound` is the direct child and every
 * transfer refreshes its mtime, so neither the directory nor anything in it is
 * ever a candidate. `a2a/files/reaper.ts` owns the rule and the guards.
 */
async function reapA2aInboundPartials(log?: MaintenanceLogger): Promise<{ removed: number; failed: number }> {
  try {
    const result = await reapAbandonedA2aPartials();
    if (result.truncated) {
      log?.info({ evt: "db-maintenance-a2a-partials-truncated" });
    }
    return { removed: result.removed, failed: result.failed };
  } catch (err) {
    log?.warn({ evt: "db-maintenance-a2a-partials-error", error: String(err) });
    return { removed: 0, failed: 0 };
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
