import fs from "node:fs";
import { normalizeStoredCronJobs } from "../store-migration.js";
import { loadCronStore, saveCronStore } from "../store.js";
import type { CronJob } from "../types.js";
import { recomputeNextRunsForMaintenance } from "./jobs.js";
import type { CronServiceState, CronStoreFileMeta } from "./state.js";

/**
 * Coarse-mtime racy-clean guard (1.5 s): if the store file was modified within
 * this window of wall-clock time, forceReload still re-reads so a same-second,
 * same-size external edit on a 1 s mtime filesystem is never missed. Steady-
 * state ticks (up to 60 s apart) sit well outside this window and skip the
 * read+parse completely when stat metadata matches.
 */
const RACY_MTIME_WINDOW_MS = 1_500;

async function getFileMeta(path: string): Promise<CronStoreFileMeta | null> {
  try {
    const stats = await fs.promises.stat(path);
    return {
      mtimeMs: stats.mtimeMs,
      size: stats.size,
      ctimeMs: stats.ctimeMs,
      ino: stats.ino,
    };
  } catch {
    return null;
  }
}

function fileMetaMatches(a: CronStoreFileMeta | null | undefined, b: CronStoreFileMeta | null): boolean {
  if (!a || !b) {
    return false;
  }
  return a.mtimeMs === b.mtimeMs && a.size === b.size && a.ctimeMs === b.ctimeMs && a.ino === b.ino;
}

export async function ensureLoaded(
  state: CronServiceState,
  opts?: {
    forceReload?: boolean;
    /** Skip recomputing nextRunAtMs after load so the caller can run due
     *  jobs against the persisted values first (see onTimer). */
    skipRecompute?: boolean;
  },
) {
  // Fast path: store is already in memory. Other callers (add, list, run, …)
  // trust the in-memory copy to avoid a stat syscall on every operation.
  if (state.store && !opts?.forceReload) {
    return;
  }

  const fileMeta = await getFileMeta(state.deps.storePath);
  if (
    state.store &&
    opts?.forceReload &&
    ((fileMeta !== null &&
      state.storeFileMtimeMs === fileMeta.mtimeMs &&
      fileMetaMatches(state.storeFileMeta, fileMeta) &&
      Date.now() - fileMeta.mtimeMs >= RACY_MTIME_WINDOW_MS) ||
      (fileMeta === null &&
        state.storeFileMtimeMs === null &&
        state.storeFileMeta === null &&
        state.store.jobs.length === 0))
  ) {
    if (!opts?.skipRecompute) {
      recomputeNextRunsForMaintenance(state);
    }
    return;
  }

  const loaded = await loadCronStore(state.deps.storePath);
  const jobs = (loaded.jobs ?? []) as unknown as Array<Record<string, unknown>>;
  const { mutated } = normalizeStoredCronJobs(jobs);
  state.store = { version: 1, jobs: jobs as unknown as CronJob[] };
  state.storeLoadedAtMs = state.deps.nowMs();
  state.storeFileMtimeMs = fileMeta?.mtimeMs ?? null;
  state.storeFileMeta = fileMeta;

  if (!opts?.skipRecompute) {
    recomputeNextRunsForMaintenance(state);
  }

  if (mutated) {
    await persist(state, { skipBackup: true });
  }
}

export function warnIfDisabled(state: CronServiceState, action: string) {
  if (state.deps.cronEnabled) {
    return;
  }
  if (state.warnedDisabled) {
    return;
  }
  state.warnedDisabled = true;
  state.deps.log.warn(
    { enabled: false, action, storePath: state.deps.storePath },
    "cron: scheduler disabled; jobs will not run automatically",
  );
}

export async function persist(state: CronServiceState, opts?: { skipBackup?: boolean }) {
  if (!state.store) {
    return;
  }
  await saveCronStore(state.deps.storePath, state.store, opts);
  // Update file stat metadata after save to prevent immediate reload
  const fileMeta = await getFileMeta(state.deps.storePath);
  state.storeFileMtimeMs = fileMeta?.mtimeMs ?? null;
  state.storeFileMeta = fileMeta;
}
