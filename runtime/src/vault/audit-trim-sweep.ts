// Trims the vault's read and resolve audit rows once they are 72 hours old.
//
// Operator ruling (2026-10-03): a background schedule about every 6 hours,
// never in the boot path. The first pass waits until the gateway has been ready
// for at least 30 minutes, so an instance that restarts several times a day
// still trims, and each wait carries a jitter drawn afresh. Which rows go is
// `isVaultReadAudit` (types.ts); the deleting is `VaultStore.trimReadAuditBatch`.
//
// A pass must never stop the gateway or hold back a secret read. The first
// pass on mai deletes about two million rows; with secure_delete on, a delete
// costs about 40 microseconds a row on the dev box, so 5,000 rows held the
// event loop for 150 to 460 ms. A batch is therefore sized by time, about
// `VAULT_AUDIT_TRIM_BATCH_TARGET_MS` including its own WAL checkpoint, and the
// pass pauses between batches so the gateway's own work and the vault's readers
// go first. Measured on a synthetic copy of mai's shape (2.06 million rows,
// 481 MB): the first pass deleted 1.91 million rows in 4.7 minutes, batches
// p50 20 ms and p95 26 ms, the event loop's longest wait 125 ms.
//
// A pass with nothing to delete writes nothing. It walks the timestamp index
// from where the last completed pass stopped (kept in memory), so it reads
// only the rows that crossed the 72-hour line since: one indexed query. The
// first pass after a restart walks the older kept rows (writes, refusals) once.
//
// No new index: one on (action, outcome, timestamp) took 2.8 s to build over
// 2.06 million rows in one synchronous statement, the boot-time freeze this
// ruling avoids, and the walk above makes the idle pass cheap without it.
//
// Disk space: a vault file made before incremental auto-vacuum keeps its size
// however much is deleted. Operator ruling (2026-10-03): after a pass, such a
// file is turned over once, here and never at boot, when it is mostly free
// space (`VAULT_AUTO_VACUUM_CONVERSION`); from then on each pass gives freed
// pages back in steps.

import { gatewayReadySinceMs } from "../infra/boot-window.js";
import { runPeriodicTask } from "../infra/periodic-tasks.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { VaultAuditTrimCursor, VaultAutoVacuumConversion, VaultStore } from "./store.js";

const log = createSubsystemLogger("vault");

/** How long a read or resolve audit row is kept (`isVaultReadAudit`). */
export const VAULT_READ_AUDIT_RETENTION_MS = 72 * 60 * 60_000;

/** How long the gateway must have been ready before any pass, and the shortest first wait. */
export const VAULT_AUDIT_TRIM_READY_MS = 30 * 60_000;

/** The shortest time between two passes. */
export const VAULT_AUDIT_TRIM_INTERVAL_MS = 6 * 60 * 60_000;

/** Up to this much is added to every wait, drawn afresh each time. */
export const VAULT_AUDIT_TRIM_JITTER_MS = 30 * 60_000;

/** About how long one batch may hold the event loop and the vault database. */
export const VAULT_AUDIT_TRIM_BATCH_TARGET_MS = 20;

/** Rows read by the first batch of a pass, and the bounds later batches are sized within. */
export const VAULT_AUDIT_TRIM_BATCH_ROWS = { initial: 500, min: 50, max: 1000 } as const;

/** The pause between two batches. */
export const VAULT_AUDIT_TRIM_PAUSE_MS = 10;

/** Free pages given back per step on a vault with incremental auto-vacuum, and how many are kept for new rows. */
export const VAULT_AUDIT_TRIM_RECLAIM = { stepPages: 256, keepPages: 1024 } as const;

/**
 * When a vault file made before incremental auto-vacuum is turned over to it
 * (`VaultStore.convertToIncrementalAutoVacuum`, one `VACUUM`, once): at least
 * half the file and at least 50 MB free, and no more than 64 MB in use.
 *
 * The rewrite is synchronous and copies the pages in use, so its pause grows
 * with them: on the dev box 50 ms for 6 MB in use, 290 to 330 ms for a file
 * shaped like mai's after its first trim (481 MB, 46 MB in use), 380 to 490 ms
 * at 63 MB and 570 to 670 ms at 87 MB. 64 MB keeps the pause near half a
 * second, with room for a slower disk before it reaches one. The free-space
 * floor keeps a small or mostly full file from paying for a rewrite that
 * gives little back; its pages are reused by new rows instead.
 */
export const VAULT_AUTO_VACUUM_CONVERSION = {
  minFreeRatio: 0.5,
  minFreeBytes: 50 * 1024 * 1024,
  maxLiveBytes: 64 * 1024 * 1024,
} as const;

/** The wait before the next tick: 30 minutes before the first pass, 6 hours after one, plus a fresh draw of up to 30 minutes. */
export function vaultAuditTrimDelayMs(afterPass: boolean, random: () => number = Math.random): number {
  const draw = Math.min(Math.max(random(), 0), 1);
  const base = afterPass ? VAULT_AUDIT_TRIM_INTERVAL_MS : VAULT_AUDIT_TRIM_READY_MS;
  return base + Math.floor(draw * VAULT_AUDIT_TRIM_JITTER_MS);
}

export type VaultAuditTrimTarget = Pick<VaultStore, "trimReadAuditBatch" | "reclaimFreePages"> &
  Partial<Pick<VaultStore, "convertToIncrementalAutoVacuum">>;

export interface VaultAuditTrimOptions {
  store: VaultAuditTrimTarget;
  /** Where the last completed pass stopped; the walk starts at the oldest row without it. */
  after?: VaultAuditTrimCursor;
  now?: () => number;
  /** A monotonic clock for sizing batches. */
  clock?: () => number;
  /** The wait between two batches; the event loop runs in it. */
  pause?: () => Promise<void>;
  /** Checked before every batch: false ends the pass where it is (the gateway is stopping). */
  shouldContinue?: () => boolean;
  /** Free-page steps after a pass that deleted (`VAULT_AUDIT_TRIM_RECLAIM`). */
  reclaim?: { stepPages: number; keepPages: number };
  /** When to turn an older file over to incremental auto-vacuum after the pass, or false never (`VAULT_AUTO_VACUUM_CONVERSION`). */
  convert?: { minFreeRatio: number; minFreeBytes: number; maxLiveBytes: number } | false;
}

export interface VaultAuditTrimResult {
  deleted: number;
  scanned: number;
  batches: number;
  reclaimedPages: number;
  /** False when the pass was stopped before it had walked every row older than the cutoff. */
  complete: boolean;
  /** Where the next pass starts: the cutoff, once complete. */
  resumeFrom?: VaultAuditTrimCursor;
  /** The check for an older file after a complete pass; `failed` left the file as it was. */
  conversion?: VaultAutoVacuumConversion | { status: "failed"; error: string };
}

function pauseBetweenBatches(): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, VAULT_AUDIT_TRIM_PAUSE_MS);
    timer.unref?.();
  });
}

function nextBatchRows(rows: number, elapsedMs: number): number {
  const { min, max } = VAULT_AUDIT_TRIM_BATCH_ROWS;
  // Proportional to the time the last batch took, at most doubling at once.
  const scaled = Math.round((rows * VAULT_AUDIT_TRIM_BATCH_TARGET_MS) / Math.max(elapsedMs, 1));
  return Math.min(max, Math.max(min, Math.min(scaled, rows * 2)));
}

/**
 * One pass: deletes every read and resolve audit row older than 72 hours, in
 * batches of about `VAULT_AUDIT_TRIM_BATCH_TARGET_MS` with a pause between
 * them, then gives freed pages back where the database can. Writes nothing
 * when there is nothing to delete.
 */
export async function trimVaultReadAudit(options: VaultAuditTrimOptions): Promise<VaultAuditTrimResult> {
  const { store } = options;
  const now = options.now ?? Date.now;
  const clock = options.clock ?? (() => performance.now());
  const pause = options.pause ?? pauseBetweenBatches;
  const shouldContinue = options.shouldContinue ?? (() => true);
  const reclaim = options.reclaim ?? VAULT_AUDIT_TRIM_RECLAIM;
  const convert = options.convert ?? VAULT_AUTO_VACUUM_CONVERSION;
  const before = now() - VAULT_READ_AUDIT_RETENTION_MS;
  const result: VaultAuditTrimResult = {
    deleted: 0,
    scanned: 0,
    batches: 0,
    reclaimedPages: 0,
    complete: false,
  };
  let after = options.after;
  let rows: number = VAULT_AUDIT_TRIM_BATCH_ROWS.initial;
  for (;;) {
    if (!shouldContinue()) {
      return { ...result, resumeFrom: after };
    }
    const startedAt = clock();
    const batch = store.trimReadAuditBatch({ after, before, limit: rows });
    result.batches += 1;
    result.scanned += batch.scanned;
    result.deleted += batch.deleted;
    if (!batch.next) {
      break;
    }
    after = batch.next;
    rows = nextBatchRows(rows, clock() - startedAt);
    await pause();
  }
  result.complete = true;
  result.resumeFrom = { timestamp: before, rowid: Number.MIN_SAFE_INTEGER };
  if (result.deleted > 0) {
    while (shouldContinue()) {
      const step = store.reclaimFreePages({
        maxPages: reclaim.stepPages,
        keepPages: reclaim.keepPages,
      });
      result.reclaimedPages += step.reclaimedPages;
      if (step.reclaimedPages === 0) {
        break;
      }
      await pause();
    }
  }
  // An older file, once mostly free space after the trim, is rewritten once so
  // that later passes can give pages back. A few pragma reads when it is not.
  if (convert && store.convertToIncrementalAutoVacuum && shouldContinue()) {
    try {
      result.conversion = store.convertToIncrementalAutoVacuum(convert);
    } catch (error) {
      result.conversion = { status: "failed", error: String(error) };
    }
  }
  return result;
}

interface SweepSlot {
  timer: NodeJS.Timeout | null;
  running: boolean;
  /** Bumped by every stop: a pass started before it ends at its next batch. */
  generation: number;
  /** Where the last completed pass on this store stopped. */
  resume?: { store: VaultAuditTrimTarget; from: VaultAuditTrimCursor };
  /** Per store: its conversion failed (not tried again until a restart), or its skip was logged. */
  conversion: WeakMap<object, { failed?: boolean; skipLogged?: boolean }>;
}

const SLOT = Symbol.for("player-one.vault.audit-trim-sweep");

function slot(): SweepSlot {
  return resolveGlobalSingleton<SweepSlot>(SLOT, () => ({
    timer: null,
    running: false,
    generation: 0,
    conversion: new WeakMap(),
  }));
}

/**
 * The scheduled pass, on the vault the gateway already has open. Opens none:
 * a gateway that never touched its vault has nothing to trim, and opening one
 * here would create a database as a side effect.
 */
export async function runVaultAuditTrimSweep(): Promise<VaultAuditTrimResult | undefined> {
  const { getOpenVaultStoreForMaintenance } = await import("./runtime.js");
  const store = getOpenVaultStoreForMaintenance();
  if (!store) {
    return undefined;
  }
  const state = slot();
  const generation = state.generation;
  const notes = state.conversion.get(store) ?? {};
  state.conversion.set(store, notes);
  const startedAt = Date.now();
  const result = await trimVaultReadAudit({
    store,
    after: state.resume?.store === store ? state.resume.from : undefined,
    shouldContinue: () => state.generation === generation,
    convert: notes.failed ? false : VAULT_AUTO_VACUUM_CONVERSION,
  });
  if (result.complete && result.resumeFrom) {
    state.resume = { store, from: result.resumeFrom };
  }
  if (result.deleted > 0) {
    log.info(
      `trimmed ${result.deleted} read audit rows older than 72 hours in ${result.batches} batches ` +
        `(${Date.now() - startedAt} ms, ${result.reclaimedPages} pages given back)`,
    );
  }
  logConversion(result.conversion, notes);
  return result;
}

const MB = 1024 * 1024;
const mb = (bytes: number | undefined): string => (bytes === undefined ? "?" : (bytes / MB).toFixed(1));

function logConversion(
  conversion: VaultAuditTrimResult["conversion"],
  notes: { failed?: boolean; skipLogged?: boolean },
): void {
  if (conversion?.status === "converted") {
    const { before, after } = conversion;
    log.info(
      `vault file turned over to incremental auto-vacuum in ${conversion.durationMs} ms: ` +
        `${mb(before.fileBytes)} MB -> ${mb(after.fileBytes)} MB (${mb(before.liveBytes)} MB in use; ` +
        `on disk with its WAL ${mb(before.diskBytes)} MB -> ${mb(after.diskBytes)} MB until the WAL next restarts); ` +
        "later passes give freed pages back in steps",
    );
  } else if (conversion?.status === "failed") {
    // Not tried again in this process: a rewrite that failed once (disk full,
    // no temporary space) would fail the same way every 6 hours.
    notes.failed = true;
    log.warn(`vault file not turned over to incremental auto-vacuum, left as it was: ${conversion.error}`);
  } else if (conversion?.status === "skipped" && conversion.reason === "too_much_live" && !notes.skipLogged) {
    notes.skipLogged = true;
    log.info(
      `vault file keeps its free pages for new rows: ${mb(conversion.before.liveBytes)} MB in use is more than ` +
        `the ${mb(VAULT_AUTO_VACUUM_CONVERSION.maxLiveBytes)} MB a one-off VACUUM may rewrite ` +
        `(${mb(conversion.before.freeBytes)} MB free of ${mb(conversion.before.fileBytes)} MB)`,
    );
  }
}

export interface VaultAuditTrimSweepDeps {
  /** The jitter's draw, 0 to 1. */
  random?: () => number;
  /** When the gateway became ready, or null while it is not (`gatewayReadySinceMs`). */
  readySinceMs?: () => number | null;
  /** The pass itself (`runVaultAuditTrimSweep`). */
  sweep?: () => Promise<unknown>;
}

/**
 * Starts the sweep: a self-rescheduling timer, each wait drawn afresh, every
 * tick through the periodic seam so a slow one is named. Nothing runs at
 * start; a tick skips its pass until the gateway has been ready for at least
 * `VAULT_AUDIT_TRIM_READY_MS`. Idempotent, process-wide; the timer never holds
 * the process open. Returns how to stop it.
 */
export function startVaultAuditTrimSweep(deps: VaultAuditTrimSweepDeps = {}): () => void {
  const state = slot();
  const stop = (): void => {
    state.running = false;
    state.generation += 1;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
  };
  if (state.running) {
    return stop;
  }
  state.running = true;
  const random = deps.random ?? Math.random;
  const readySinceMs = deps.readySinceMs ?? gatewayReadySinceMs;
  const sweep = deps.sweep ?? runVaultAuditTrimSweep;
  const schedule = (afterPass: boolean): void => {
    if (!state.running) {
      return;
    }
    state.timer = setTimeout(
      () => {
        state.timer = null;
        const readySince = readySinceMs();
        if (readySince === null || Date.now() - readySince < VAULT_AUDIT_TRIM_READY_MS) {
          schedule(afterPass);
          return;
        }
        void runPeriodicTask("vault-audit-trim", sweep, (error) =>
          log.warn(`vault audit trim failed: ${String(error)}`),
        )
          .catch(() => undefined)
          .finally(() => schedule(true));
      },
      vaultAuditTrimDelayMs(afterPass, random),
    );
    state.timer.unref?.();
  };
  schedule(false);
  return stop;
}

/** Tests: stop the sweep and forget it was started and where it stopped. */
export function stopVaultAuditTrimSweepForTests(): void {
  const state = slot();
  state.running = false;
  state.generation += 1;
  state.resume = undefined;
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
}
