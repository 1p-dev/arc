import { registerMaintenanceJob } from "../gateway/maintenance-scheduler.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { JournalCursor } from "./fields.js";
import { createJournalStore, type JournalStore } from "./store.js";

/**
 * The arc journal's prune: the journal is its newest JOURNAL_MAX_ENTRIES
 * entries, every session's counted (Frank, 2026-11-10: "make it 50k if
 * possible", raised on 2026-11-13: "i think we'll increase that to 100k"; and on
 * the review, each session's last entry inside the cap rather than kept
 * beside it). A journal under the cap is not touched,
 * however old its entries.
 *
 * It runs in the background on the gateway's maintenance scheduler (Admin >
 * Background Tasks), the system that runs every comparable sweep (the input
 * receipts, the backup exports, the shares), every ten minutes (Frank: "run it
 * in background with our tasking system"). No write prunes, and a pause on
 * Background Tasks holds it as it holds any task there.
 *
 * And it runs gently (Frank: "done in batches or at least gently"). The cutoff
 * is read once; each batch reads and deletes at most JOURNAL_PRUNE_BATCH of the
 * oldest entries, a few milliseconds of synchronous SQLite; the loop hands the
 * event loop back with `setImmediate` after every batch (a 200k-entry run once
 * held it for 5.8 s with no timer firing: review of lane C, finding 1). Then,
 * when enough pages are free to be worth it, the file gives them back in small
 * incremental-vacuum steps, yielding between them too.
 */

/**
 * The journal's cap: its newest entries kept. About 1.1 KB each with files and
 * indexes for a typical entry, so about 55 MB; that is typical, not a bound:
 * an entry at the field limits (a 1,000-character note, 20 paths of 512
 * characters) takes about 25 KB.
 */
export const JOURNAL_MAX_ENTRIES = 100_000;
/**
 * Ten minutes, and the first run ten minutes after the scheduler takes it. At
 * 100 sessions on the five-minute pace the journal runs about 200 entries over
 * its cap between two runs; a run under the cap costs one indexed read.
 */
export const JOURNAL_PRUNE_INTERVAL_MS = 10 * 60_000;
/** Entries one batch reads and deletes: a few milliseconds on a file. */
export const JOURNAL_PRUNE_BATCH = 100;
/**
 * At most this many batches a run: 30,000 entries, about 1.4 s on a file. A
 * backlog past it (an upgrade from a build that let the journal grow) drains
 * over the next runs rather than holding the scheduler's queue for seconds.
 */
export const JOURNAL_PRUNE_MAX_BATCHES = 300;
/** A run's ceiling on the scheduler: it yields throughout, so this only reports one that runs long. */
export const JOURNAL_PRUNE_CEILING_MS = 5 * 60_000;
/** Pages one reclaim step hands back (256 KiB at SQLite's default page size), and the most steps a run takes. */
export const JOURNAL_RECLAIM_PAGES = 64;
export const JOURNAL_RECLAIM_MAX_STEPS = 256;
/** Below this many free pages the next inserts take them back, so nothing is reclaimed. */
export const JOURNAL_RECLAIM_MIN_FREE_PAGES = 1_024;

export const JOURNAL_PRUNE_JOB_NAME = "journal-prune";

const log = createSubsystemLogger("journal");

/** One turn of the event loop: timers and I/O run before the prune goes on. */
const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export type JournalPruneDeps = {
  store: Pick<JournalStore, "capBoundary" | "pruneBatch" | "reclaim" | "freePages">;
  /** The cap, JOURNAL_MAX_ENTRIES unless a test names a smaller one. */
  maxEntries?: number;
  batch?: number;
  maxBatches?: number;
};

export type JournalPruneResult = {
  removed: number;
  /** The oldest entry within the cap when the journal was over it; null when it was not. */
  boundary: JournalCursor | null;
  complete: boolean;
  /** Free pages handed back to the file system. */
  reclaimedPages: number;
};

async function reclaimFreePages(store: JournalPruneDeps["store"]): Promise<number> {
  if (store.freePages() < JOURNAL_RECLAIM_MIN_FREE_PAGES) {
    return 0;
  }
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
 * One pass: read the cutoff once, then delete past it in small batches. A cap
 * that is not a positive number is a mistake, so the default holds rather
 * than emptying the journal. Free pages go back whenever enough are free, on
 * a run that removed nothing too: a run reclaims a bounded amount, and what a
 * backlog leaves must not wait for new writes.
 */
export async function pruneJournal(deps: JournalPruneDeps): Promise<JournalPruneResult> {
  const maxEntries =
    typeof deps.maxEntries === "number" && Number.isFinite(deps.maxEntries) && deps.maxEntries >= 1
      ? Math.floor(deps.maxEntries)
      : JOURNAL_MAX_ENTRIES;
  const boundary = deps.store.capBoundary(maxEntries);
  const batch = deps.batch ?? JOURNAL_PRUNE_BATCH;
  let removed = 0;
  let complete = boundary === null;
  for (let round = 0; boundary && round < (deps.maxBatches ?? JOURNAL_PRUNE_MAX_BATCHES) && !complete; round += 1) {
    const { deleted } = await deps.store.pruneBatch({ boundary, batch });
    await yieldToEventLoop();
    removed += deleted;
    complete = deleted < batch;
  }
  const reclaimedPages = await reclaimFreePages(deps.store);
  return { removed, boundary, complete, reclaimedPages };
}

/**
 * A run every ten minutes is routine, so it says what it did at debug; the
 * operator's Run now, or a run that left a backlog for the next, says it at info.
 */
function logPruned(result: JournalPruneResult, requested: boolean): void {
  if (result.removed > 0 && result.boundary !== null) {
    const line = `evt=journal-pruned removed=${result.removed} below=${new Date(result.boundary.at).toISOString()} complete=${result.complete} pages=${result.reclaimedPages}`;
    if (requested || !result.complete) {
      log.info(line);
    } else {
      log.debug(line);
    }
  }
}

type PruneSlot = { unregister: (() => void) | null };

// One registration per process, whichever module graph starts it.
const PRUNE_SLOT = Symbol.for("player-one.journal.prune");

/** Put the prune on the gateway's maintenance scheduler. Idempotent; returns the call that takes it off. */
export function startJournalPrune(deps?: Partial<JournalPruneDeps>): () => void {
  const slot = resolveGlobalSingleton<PruneSlot>(PRUNE_SLOT, () => ({ unregister: null }));
  if (!slot.unregister) {
    const store = deps?.store ?? createJournalStore();
    slot.unregister = registerMaintenanceJob({
      name: JOURNAL_PRUNE_JOB_NAME,
      label: "Journal pruning",
      description: "Keeps the arc journal to its newest 100,000 entries, deleting the oldest a small batch at a time.",
      intervalMs: JOURNAL_PRUNE_INTERVAL_MS,
      ceilingMs: JOURNAL_PRUNE_CEILING_MS,
      run: async (context) => {
        logPruned(await pruneJournal({ ...deps, store }), context.requested);
      },
      onError: (error) =>
        log.warn(`evt=journal-prune-failed: ${error instanceof Error ? error.message : String(error)}`),
    });
  }
  return () => {
    slot.unregister?.();
    slot.unregister = null;
  };
}
