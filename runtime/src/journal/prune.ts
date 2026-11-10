import { registerMaintenanceJob } from "../gateway/maintenance-scheduler.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { JournalCursor } from "./fields.js";
import { createJournalStore, type JournalStore } from "./store.js";

/**
 * The arc journal's prune: entries beyond the cap go, oldest first, in small
 * batches through the write slot. Then the freed pages go back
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
 * A cap, not an age (Frank, 2026-11-10: "make it 50k if possible"). The
 * journal is for watching live work and for recovery, and the work itself
 * stays in the sessions' transcripts and the arc repository, so its newest
 * entries are what matter; a count bounds the file however hard the arcs
 * write. A journal under the cap is not touched, however old its entries.
 */

/** The journal's cap: its newest entries kept. About 1.1 KB each with files and indexes, so about 55 MB. */
export const JOURNAL_MAX_ENTRIES = 50_000;
/**
 * Beyond the cap each session's newest entry stays, so an arc woken months
 * later still shows where every position stood; past a year it goes too, so
 * one row per session ever cannot pile up (`prune-batch.ts`).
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
  store: Pick<JournalStore, "capBoundary" | "pruneBatch" | "reclaim">;
  now: () => number;
  /** The cap, JOURNAL_MAX_ENTRIES unless a test names a smaller one. */
  maxEntries?: number;
  batch?: number;
  maxBatches?: number;
};

export type JournalPruneResult = {
  removed: number;
  /** The oldest entry within the cap when the journal was over it; null when it was not, or the clock was unusable. */
  boundary: JournalCursor | null;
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
 * cap that is not a positive number is a mistake, so the default holds rather
 * than emptying the journal.
 */
export async function pruneJournal(deps: JournalPruneDeps): Promise<JournalPruneResult> {
  const now = deps.now();
  const maxEntries =
    typeof deps.maxEntries === "number" && Number.isFinite(deps.maxEntries) && deps.maxEntries >= 1
      ? Math.floor(deps.maxEntries)
      : JOURNAL_MAX_ENTRIES;
  const boundary = Number.isFinite(now) ? deps.store.capBoundary(maxEntries) : null;
  if (boundary === null) {
    return { removed: 0, boundary: null, complete: true, reclaimedPages: 0 };
  }
  const lastWordBeforeMs = now - JOURNAL_LAST_ENTRY_RETENTION_MS;
  const batch = deps.batch ?? JOURNAL_PRUNE_BATCH;
  let removed = 0;
  let complete = false;
  let after: JournalCursor | null = null;
  for (let round = 0; round < (deps.maxBatches ?? JOURNAL_PRUNE_MAX_BATCHES) && !complete; round += 1) {
    const result = await deps.store.pruneBatch({ boundary, lastWordBeforeMs, after, batch });
    await yieldToEventLoop();
    removed += result.deleted;
    after = result.last ?? after;
    complete = result.deleted < batch;
  }
  const reclaimedPages = removed > 0 ? await reclaimFreePages(deps.store) : 0;
  return { removed, boundary, complete, reclaimedPages };
}

function logPruned(result: JournalPruneResult): void {
  if (result.removed > 0 && result.boundary !== null) {
    log.info(
      `evt=journal-pruned removed=${result.removed} below=${new Date(result.boundary.at).toISOString()} complete=${result.complete} pages=${result.reclaimedPages}`,
    );
  }
}

/**
 * New entries between two checks of the cap. The daily prune alone would let
 * a busy arc run far past the cap between runs; every this many new entries
 * the same prune runs, so the journal runs at most about this far over.
 */
export const JOURNAL_CAP_CHECK_EVERY = 250;

export type JournalCapCheck = {
  /** Count one new entry; every `every`, start a prune unless one is running. Never waits. */
  noteWrite: () => void;
  /** The prune in flight, if any, for a test or a shutdown to await. */
  settled: () => Promise<void>;
};

export function createJournalCapCheck(params: {
  every?: number;
  prune: () => Promise<JournalPruneResult>;
}): JournalCapCheck {
  const every = Math.max(1, Math.floor(params.every ?? JOURNAL_CAP_CHECK_EVERY));
  let writes = 0;
  let running: Promise<void> | null = null;
  return {
    noteWrite: () => {
      writes += 1;
      // Off the write's path: the write that tips the count has already
      // returned by the time the first batch runs. A check that falls while
      // one is running waits for the next write after it settles.
      if (writes < every || running) {
        return;
      }
      writes = 0;
      running = params
        .prune()
        .then(logPruned, (error: unknown) =>
          log.warn(`evt=journal-prune-failed: ${error instanceof Error ? error.message : String(error)}`),
        )
        .finally(() => {
          running = null;
        });
    },
    settled: () => running ?? Promise.resolve(),
  };
}

// One check per process, whichever module graph writes. Nothing opens
// journal.db until the first prune runs.
const CAP_CHECK_SLOT = Symbol.for("player-one.journal.cap-check");

export function journalCapCheck(): JournalCapCheck {
  return resolveGlobalSingleton<JournalCapCheck>(CAP_CHECK_SLOT, () => {
    const store = createJournalStore();
    return createJournalCapCheck({ prune: () => pruneJournal({ store, now: Date.now }) });
  });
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
        "Keeps the arc journal to its newest 50,000 entries, deleting the oldest first and keeping each session's last entry for a year.",
      intervalMs: JOURNAL_PRUNE_INTERVAL_MS,
      initialDelayMs: JOURNAL_PRUNE_FIRST_DELAY_MS,
      run: async () => {
        const result = await pruneJournal({ ...deps, store, now: deps?.now ?? Date.now });
        logPruned(result);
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
