import { registerMaintenanceJob } from "../gateway/maintenance-scheduler.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { createJournalStore, type JournalStore } from "./store.js";

/**
 * The arc journal's daily prune: entries older than the retention go, oldest
 * first, in bounded batches through the write slot, so the write lock is held
 * for one batch at a time and the event loop runs between them.
 *
 * Thirty days. The journal is for watching live work and for recovery: a
 * manager checking on its branch reads minutes and hours, and a replacement
 * session reads how far its position had got. The work itself stays in the
 * sessions' transcripts and the arc repository, so nothing is lost with an old
 * status line. Arcs write a lot (a status every five minutes per session by
 * default), and thirty days of that is the most 1p.db should carry.
 */

export const JOURNAL_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const JOURNAL_PRUNE_INTERVAL_MS = 24 * 60 * 60_000;
/** Clear of boot, and short enough that an instance restarted daily still prunes. */
export const JOURNAL_PRUNE_FIRST_DELAY_MS = 15 * 60_000;
export const JOURNAL_PRUNE_BATCH = 5_000;
/** At most this many batches a run; whatever is left goes the next day. */
export const JOURNAL_PRUNE_MAX_BATCHES = 40;

export const JOURNAL_PRUNE_JOB_NAME = "journal-prune";

const log = createSubsystemLogger("journal");

export type JournalPruneDeps = {
  store: Pick<JournalStore, "pruneBatch">;
  now: () => number;
  retentionMs?: number;
  batch?: number;
  maxBatches?: number;
};

export type JournalPruneResult = { removed: number; beforeMs: number | null; complete: boolean };

/**
 * One pass. Fails closed: a clock that is not a number removes nothing, and a
 * retention that is not a positive number is a mistake, so the default holds.
 */
export async function pruneJournal(deps: JournalPruneDeps): Promise<JournalPruneResult> {
  const now = deps.now();
  const retention =
    typeof deps.retentionMs === "number" && Number.isFinite(deps.retentionMs) && deps.retentionMs > 0
      ? deps.retentionMs
      : JOURNAL_RETENTION_MS;
  if (!Number.isFinite(now)) {
    return { removed: 0, beforeMs: null, complete: false };
  }
  const beforeMs = now - retention;
  const batch = deps.batch ?? JOURNAL_PRUNE_BATCH;
  let removed = 0;
  for (let round = 0; round < (deps.maxBatches ?? JOURNAL_PRUNE_MAX_BATCHES); round += 1) {
    const deleted = await deps.store.pruneBatch(beforeMs, batch);
    removed += deleted;
    if (deleted < batch) {
      return { removed, beforeMs, complete: true };
    }
  }
  return { removed, beforeMs, complete: false };
}

type PruneSlot = { unregister: (() => void) | null };

// One registration per process, whichever module graph starts it.
const PRUNE_SLOT = Symbol.for("player-one.journal.prune");

/** Put the prune on the gateway's maintenance scheduler. Idempotent; returns the call that takes it off. */
export function startJournalPrune(deps?: Partial<JournalPruneDeps>): () => void {
  const slot = resolveGlobalSingleton<PruneSlot>(PRUNE_SLOT, () => ({ unregister: null }));
  if (!slot.unregister) {
    const store = deps?.store ?? createJournalStore();
    const unregister = registerMaintenanceJob({
      name: JOURNAL_PRUNE_JOB_NAME,
      label: "Journal pruning",
      description: "Deletes arc journal entries older than 30 days, oldest first, a batch at a time.",
      intervalMs: JOURNAL_PRUNE_INTERVAL_MS,
      initialDelayMs: JOURNAL_PRUNE_FIRST_DELAY_MS,
      run: async () => {
        const result = await pruneJournal({ ...deps, store, now: deps?.now ?? Date.now });
        if (result.removed > 0 && result.beforeMs !== null) {
          log.info(
            `evt=journal-pruned removed=${result.removed} before=${new Date(result.beforeMs).toISOString()} complete=${result.complete}`,
          );
        }
      },
      onError: (error) =>
        log.warn(`evt=journal-prune-failed: ${error instanceof Error ? error.message : String(error)}`),
    });
    slot.unregister = unregister;
  }
  return () => {
    slot.unregister?.();
    slot.unregister = null;
  };
}
