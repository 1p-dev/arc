import { registerMaintenanceJob, requestMaintenanceJobRun } from "../gateway/maintenance-scheduler.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { JournalCursor } from "./fields.js";
import { createJournalStore, type JournalStore } from "./store.js";

/**
 * The arc journal's prune: the journal is its newest JOURNAL_MAX_ENTRIES
 * entries, every session's counted (Frank, 2026-11-10: "make it 50k if
 * possible", and on the review, each session's last entry inside the 50,000
 * rather than kept beside it). A journal under the cap is not touched,
 * however old its entries.
 *
 * It runs in the background on the gateway's maintenance scheduler (Admin >
 * Background Tasks), the system that runs every comparable sweep (the input
 * receipts, the backup exports, the shares): daily as a floor, and on request
 * every JOURNAL_CAP_CHECK_EVERY new entries (Frank: "run it in background with
 * our tasking system"). A write only counts; it never prunes.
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
export const JOURNAL_MAX_ENTRIES = 50_000;
export const JOURNAL_PRUNE_INTERVAL_MS = 24 * 60 * 60_000;
/** Clear of boot, and short enough that an instance restarted daily still prunes. */
export const JOURNAL_PRUNE_FIRST_DELAY_MS = 15 * 60_000;
/** Entries one batch reads and deletes: a few milliseconds on a file (prune.gentle.test.ts). */
export const JOURNAL_PRUNE_BATCH = 100;
/** At most this many batches a run; a backlog past it goes on the next run. */
export const JOURNAL_PRUNE_MAX_BATCHES = 2_000;
/** A run's ceiling on the scheduler: it yields throughout, so this only reports one that runs long. */
export const JOURNAL_PRUNE_CEILING_MS = 5 * 60_000;
/** Pages one reclaim step hands back (256 KiB at SQLite's default page size), and the most steps a run takes. */
export const JOURNAL_RECLAIM_PAGES = 64;
export const JOURNAL_RECLAIM_MAX_STEPS = 256;
/** Below this many free pages the next inserts take them back, so nothing is reclaimed. */
export const JOURNAL_RECLAIM_MIN_FREE_PAGES = 1_024;
/** New entries between two requests for the background prune: the journal runs at most about this far over its cap. */
export const JOURNAL_CAP_CHECK_EVERY = 250;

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
 * than emptying the journal.
 */
export async function pruneJournal(deps: JournalPruneDeps): Promise<JournalPruneResult> {
  const maxEntries =
    typeof deps.maxEntries === "number" && Number.isFinite(deps.maxEntries) && deps.maxEntries >= 1
      ? Math.floor(deps.maxEntries)
      : JOURNAL_MAX_ENTRIES;
  const boundary = deps.store.capBoundary(maxEntries);
  if (boundary === null) {
    return { removed: 0, boundary: null, complete: true, reclaimedPages: 0 };
  }
  const batch = deps.batch ?? JOURNAL_PRUNE_BATCH;
  let removed = 0;
  let complete = false;
  for (let round = 0; round < (deps.maxBatches ?? JOURNAL_PRUNE_MAX_BATCHES) && !complete; round += 1) {
    const { deleted } = await deps.store.pruneBatch({ boundary, batch });
    await yieldToEventLoop();
    removed += deleted;
    complete = deleted < batch;
  }
  const reclaimedPages = removed > 0 ? await reclaimFreePages(deps.store) : 0;
  return { removed, boundary, complete, reclaimedPages };
}

/** The daily run says what it did at info; a run asked for after writes is routine, at debug. */
function logPruned(result: JournalPruneResult, requested: boolean): void {
  if (result.removed > 0 && result.boundary !== null) {
    const line = `evt=journal-pruned removed=${result.removed} below=${new Date(result.boundary.at).toISOString()} complete=${result.complete} pages=${result.reclaimedPages}`;
    if (requested) {
      log.debug(line);
    } else {
      log.info(line);
    }
  }
}

export type JournalCapCheck = {
  /** Count one new entry; every `every`, ask the scheduler for the prune. Never prunes itself. */
  noteWrite: () => void;
};

export function createJournalCapCheck(
  params: { every?: number; request?: (jobName: string) => unknown } = {},
): JournalCapCheck {
  const every = Math.max(1, Math.floor(params.every ?? JOURNAL_CAP_CHECK_EVERY));
  const request = params.request ?? requestMaintenanceJobRun;
  let writes = 0;
  return {
    noteWrite: () => {
      writes += 1;
      if (writes < every) {
        return;
      }
      writes = 0;
      // Queued on the scheduler, refused when a run is already queued or in
      // flight, or nothing when no scheduler runs here: each is fine, since a
      // run takes the cutoff as it finds it and the daily run is the floor.
      request(JOURNAL_PRUNE_JOB_NAME);
    },
  };
}

// One check per process, whichever module graph writes.
const CAP_CHECK_SLOT = Symbol.for("player-one.journal.cap-check");

export function journalCapCheck(): JournalCapCheck {
  return resolveGlobalSingleton<JournalCapCheck>(CAP_CHECK_SLOT, () => createJournalCapCheck());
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
      description: "Keeps the arc journal to its newest 50,000 entries, deleting the oldest a small batch at a time.",
      intervalMs: JOURNAL_PRUNE_INTERVAL_MS,
      initialDelayMs: JOURNAL_PRUNE_FIRST_DELAY_MS,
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
