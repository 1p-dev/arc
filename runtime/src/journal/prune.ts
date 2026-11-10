import { registerMaintenanceJob } from "../gateway/maintenance-scheduler.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { JournalCursor } from "./fields.js";
import { createJournalStore, type JournalStore } from "./store.js";

/**
 * The arc journal's daily prune: entries older than the retention go, oldest
 * first, in small batches through the write slot. Then the freed pages go back
 * to the file system in bounded steps (journal.db is `auto_vacuum =
 * INCREMENTAL`), so the file shrinks with the journal.
 *
 * Each batch and each step is synchronous SQLite on the gateway's event loop,
 * and a write-slot call nobody contends resolves at once, so awaiting it runs
 * only microtasks: a run of 200k entries in 5,000-entry batches held the loop
 * for 5.8 s with no timer firing (review of lane C, finding 1). So batches are
 * small (about 30 ms of work at the measured 29 µs an entry) and the prune
 * hands the loop back with `setImmediate` after every batch and every step,
 * letting timers, sockets and the readiness probe through.
 *
 * Thirty days. The journal is for watching live work and for recovery: a
 * manager checking on its branch reads minutes and hours, and a replacement
 * session reads how far its position had got. The work itself stays in the
 * sessions' transcripts and the arc repository, so nothing is lost with an old
 * status line. Arcs write a lot (a status every five minutes per session by
 * default), and thirty days of that is as much as a tenant's state disk should
 * carry for it.
 */

export const JOURNAL_RETENTION_MS = 30 * 24 * 60 * 60_000;
/**
 * Each session's newest entry outlives the thirty days, so an arc woken
 * months later still shows where every position stood; past a year it goes
 * too, so one row per session ever cannot pile up (`prune-batch.ts`).
 */
export const JOURNAL_LAST_ENTRY_RETENTION_MS = 365 * 24 * 60 * 60_000;
export const JOURNAL_PRUNE_INTERVAL_MS = 24 * 60 * 60_000;
/** Clear of boot, and short enough that an instance restarted daily still prunes. */
export const JOURNAL_PRUNE_FIRST_DELAY_MS = 15 * 60_000;
export const JOURNAL_PRUNE_BATCH = 1_000;
/** At most this many batches a run; whatever is left goes the next day. */
export const JOURNAL_PRUNE_MAX_BATCHES = 200;
/** Pages one reclaim step hands back (1 MiB at SQLite's default page size), and the most steps a run takes. */
export const JOURNAL_RECLAIM_PAGES = 256;
export const JOURNAL_RECLAIM_MAX_STEPS = 64;

export const JOURNAL_PRUNE_JOB_NAME = "journal-prune";

const log = createSubsystemLogger("journal");

/** One turn of the event loop: timers and I/O run before the prune goes on. */
const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export type JournalPruneDeps = {
  store: Pick<JournalStore, "pruneBatch" | "reclaim">;
  now: () => number;
  retentionMs?: number;
  batch?: number;
  maxBatches?: number;
};

export type JournalPruneResult = {
  removed: number;
  beforeMs: number | null;
  complete: boolean;
  /** Free pages handed back to the file system. */
  reclaimedPages: number;
};

async function reclaimFreePages(store: Pick<JournalStore, "reclaim">): Promise<number> {
  let reclaimed = 0;
  for (let step = 0; step < JOURNAL_RECLAIM_MAX_STEPS; step += 1) {
    const free = await store.reclaim(JOURNAL_RECLAIM_PAGES);
    await yieldToEventLoop();
    reclaimed += Math.min(free, JOURNAL_RECLAIM_PAGES);
    if (free <= JOURNAL_RECLAIM_PAGES) {
      break;
    }
  }
  return reclaimed;
}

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
    return { removed: 0, beforeMs: null, complete: false, reclaimedPages: 0 };
  }
  const beforeMs = now - retention;
  const lastWordBeforeMs = now - Math.max(retention, JOURNAL_LAST_ENTRY_RETENTION_MS);
  const batch = deps.batch ?? JOURNAL_PRUNE_BATCH;
  let removed = 0;
  let complete = false;
  let after: JournalCursor | null = null;
  for (let round = 0; round < (deps.maxBatches ?? JOURNAL_PRUNE_MAX_BATCHES) && !complete; round += 1) {
    const result = await deps.store.pruneBatch({ beforeMs, lastWordBeforeMs, after, batch });
    await yieldToEventLoop();
    removed += result.deleted;
    after = result.last ?? after;
    complete = result.deleted < batch;
  }
  const reclaimedPages = removed > 0 ? await reclaimFreePages(deps.store) : 0;
  return { removed, beforeMs, complete, reclaimedPages };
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
      description:
        "Deletes arc journal entries older than 30 days, oldest first, keeping each session's last entry for a year.",
      intervalMs: JOURNAL_PRUNE_INTERVAL_MS,
      initialDelayMs: JOURNAL_PRUNE_FIRST_DELAY_MS,
      run: async () => {
        const result = await pruneJournal({ ...deps, store, now: deps?.now ?? Date.now });
        if (result.removed > 0 && result.beforeMs !== null) {
          log.info(
            `evt=journal-pruned removed=${result.removed} before=${new Date(result.beforeMs).toISOString()} complete=${result.complete} pages=${result.reclaimedPages}`,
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
