import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveCronStorePath } from "./store.js";

// Durable per-watch state store (gap G4). An isolated cron run is stateless, so a
// naive poll-watcher cannot tell "the value changed" from "the value is the same"
// -- it would re-announce every fire. This store gives each cron job a tiny,
// durable slot holding the *hash* of the last observed selector (never the whole
// payload), so a poll can do: fetch -> hash -> compare -> deliver+update on
// change, else exit quietly.
//
// It lives as a sibling of the cron job store (`<cron-dir>/watch-state.json`) so
// it survives an image roll (only ~/.openclaw and /data/state are on the PVC) and
// keeps the cron job schema clean -- the hot scheduler state (CronJobState) is
// rewritten after every run, so co-locating watch state there would invite
// clobbering. Keyed by job id, with an optional sub-key for jobs that watch more
// than one thing.

export type WatchStateEntry = {
  hash: string;
  updatedAtMs: number;
};

type WatchStateFile = {
  version: 1;
  jobs: Record<string, Record<string, WatchStateEntry>>;
};

export type WatchStateCompareResult = {
  changed: boolean;
  previousHash?: string;
  currentHash: string;
  updatedAtMs?: number;
  /** `true` when there was no prior recorded value for this job/key. */
  firstObservation: boolean;
};

const DEFAULT_WATCH_KEY = "default";

/** Serialize read-modify-write per file path so concurrent jobs do not race. */
const writeQueues = new Map<string, Promise<unknown>>();

export function resolveCronWatchStatePath(storePathOverride?: string): string {
  const storePath = resolveCronStorePath(storePathOverride);
  return path.join(path.dirname(storePath), "watch-state.json");
}

export function hashSelector(value: string): string {
  return createHash("sha256").update(value, "utf-8").digest("hex");
}

function normalizeKey(key: string | undefined): string {
  const trimmed = (key ?? "").trim();
  return trimmed ? trimmed : DEFAULT_WATCH_KEY;
}

async function loadWatchStateFile(filePath: string): Promise<WatchStateFile> {
  let raw: string;
  try {
    raw = await fs.promises.readFile(filePath, "utf-8");
  } catch (err) {
    if ((err as { code?: unknown })?.code === "ENOENT") {
      return { version: 1, jobs: {} };
    }
    // A real filesystem error (EACCES/EIO/...) is not something we should
    // silently paper over -- surface it.
    throw err;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof (parsed as { jobs?: unknown }).jobs === "object" &&
      (parsed as { jobs?: unknown }).jobs !== null
    ) {
      return {
        version: 1,
        jobs: (parsed as WatchStateFile).jobs,
      };
    }
    return { version: 1, jobs: {} };
  } catch {
    // Corrupt/partial JSON (e.g. a torn write via the non-atomic Windows
    // copyFile fallback). Self-heal: treat it as empty so the next
    // compare-and-update rewrites a clean file, rather than throwing on every
    // poll and bricking every watcher until someone deletes the file by hand.
    return { version: 1, jobs: {} };
  }
}

async function saveWatchStateFile(filePath: string, file: WatchStateFile): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const json = JSON.stringify(file, null, 2);
  const tmp = `${filePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  await fs.promises.writeFile(tmp, json, { encoding: "utf-8", mode: 0o600 });
  try {
    await fs.promises.rename(tmp, filePath);
  } catch (err) {
    const code = (err as { code?: string }).code;
    // Windows cannot always atomically replace an existing file via rename.
    if (code === "EPERM" || code === "EEXIST") {
      await fs.promises.copyFile(tmp, filePath);
      await fs.promises.unlink(tmp).catch(() => {});
    } else {
      await fs.promises.unlink(tmp).catch(() => {});
      throw err;
    }
  }
  await fs.promises.chmod(filePath, 0o600).catch(() => undefined);
}

function enqueue<T>(filePath: string, task: () => Promise<T>): Promise<T> {
  const prior = writeQueues.get(filePath) ?? Promise.resolve();
  const next = prior.then(task, task);
  writeQueues.set(
    filePath,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

/**
 * Compare the current selector value against the last recorded one for this job,
 * and (by default) update the store to the new value. Returns whether it changed.
 * Only the hash is stored, never the raw value.
 */
export function compareAndUpdateWatchState(params: {
  filePath: string;
  jobId: string;
  key?: string;
  value: string;
  update?: boolean;
  nowMs?: number;
}): Promise<WatchStateCompareResult> {
  const key = normalizeKey(params.key);
  const update = params.update !== false;
  const currentHash = hashSelector(params.value);
  return enqueue(params.filePath, async () => {
    const file = await loadWatchStateFile(params.filePath);
    const previous = file.jobs[params.jobId]?.[key];
    const previousHash = previous?.hash;
    const firstObservation = previousHash === undefined;
    const changed = previousHash !== currentHash;
    let updatedAtMs = previous?.updatedAtMs;
    if (update && changed) {
      updatedAtMs = params.nowMs ?? Date.now();
      const jobEntry = file.jobs[params.jobId] ?? {};
      jobEntry[key] = { hash: currentHash, updatedAtMs };
      file.jobs[params.jobId] = jobEntry;
      await saveWatchStateFile(params.filePath, file);
    }
    return { changed, previousHash, currentHash, updatedAtMs, firstObservation };
  });
}

/** Read the recorded hash for a job/key without mutating it. */
export function readWatchState(params: {
  filePath: string;
  jobId: string;
  key?: string;
}): Promise<WatchStateEntry | undefined> {
  const key = normalizeKey(params.key);
  return enqueue(params.filePath, async () => {
    const file = await loadWatchStateFile(params.filePath);
    return file.jobs[params.jobId]?.[key];
  });
}

/** Drop all recorded watch state for a job (e.g. when the job is removed). */
export function clearWatchState(params: { filePath: string; jobId: string }): Promise<void> {
  return enqueue(params.filePath, async () => {
    const file = await loadWatchStateFile(params.filePath);
    if (file.jobs[params.jobId]) {
      delete file.jobs[params.jobId];
      await saveWatchStateFile(params.filePath, file);
    }
  });
}
