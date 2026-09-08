import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expandHomePrefix } from "../infra/home-dir.js";
import { createServiceLogger, type ServiceLogger } from "../logging.js";
import { CONFIG_DIR } from "../utils.js";
import { parseJsonWithJson5Fallback } from "../utils/parse-json-compat.js";
import type { CronStoreFile } from "./types.js";

export const DEFAULT_CRON_DIR = path.join(CONFIG_DIR, "cron");
export const DEFAULT_CRON_STORE_PATH = path.join(DEFAULT_CRON_DIR, "jobs.json");
const serializedStoreCache = new Map<string, string>();

function stripRuntimeOnlyCronFields(store: CronStoreFile): unknown {
  return {
    version: store.version,
    jobs: store.jobs.map((job) => {
      const { state: _state, updatedAtMs: _updatedAtMs, ...rest } = job;
      return rest;
    }),
  };
}

function parseCronStoreForBackupComparison(raw: string): CronStoreFile | null {
  try {
    const parsed = parseJsonWithJson5Fallback(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const version = (parsed as { version?: unknown }).version;
    const jobs = (parsed as { jobs?: unknown }).jobs;
    if (version !== 1 || !Array.isArray(jobs)) {
      return null;
    }
    return {
      version: 1,
      jobs: jobs.filter(Boolean) as CronStoreFile["jobs"],
    };
  } catch {
    return null;
  }
}

function shouldSkipCronBackupForRuntimeOnlyChanges(previousRaw: string | null, nextStore: CronStoreFile): boolean {
  if (previousRaw === null) {
    return false;
  }
  const previous = parseCronStoreForBackupComparison(previousRaw);
  if (!previous) {
    return false;
  }
  return JSON.stringify(stripRuntimeOnlyCronFields(previous)) === JSON.stringify(stripRuntimeOnlyCronFields(nextStore));
}

export function resolveCronStorePath(storePath?: string) {
  if (storePath?.trim()) {
    const raw = storePath.trim();
    if (raw.startsWith("~")) {
      return path.resolve(expandHomePrefix(raw));
    }
    return path.resolve(raw);
  }
  return DEFAULT_CRON_STORE_PATH;
}

/**
 * Atomic-write temporaries left behind by a writer that never finished.
 *
 * `saveCronStore` writes `<store>.<pid>.<hex>.tmp` and renames it over the
 * store, so a process killed between the two leaves the temp file behind for
 * ever -- nothing has ever removed one. mai's cron directory held 82 of them,
 * all 0 bytes, all from one dead pid on a single morning in June, sitting
 * beside the scheduler's only durable state (0.3.206 integration-4,
 * abnormality 7).
 *
 * The sweep runs once per store path per process, on load, and only removes a
 * file it can prove nobody is writing: the pid in the name is gone, or the file
 * has not been touched for a day (a pid number is reused eventually). The store
 * itself and its `.bak` cannot match the pattern, which requires both a pid
 * segment and the `.tmp` suffix.
 */
const CRON_TEMP_FILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const sweptCronTempDirs = new Set<string>();
// Made on first use, not at module load: the store is reached through the
// plugin SDK's config-runtime barrel from inside the logging module's own
// import cycle on some entry paths (the 0.3.207 battery's commands lane), and a
// module-level call there ran before createServiceLogger existed.
let cronStoreLogInstance: ServiceLogger | undefined;
function cronStoreLog(): ServiceLogger {
  cronStoreLogInstance ??= createServiceLogger({ subsystem: "cron-store" });
  return cronStoreLogInstance;
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the pid exists and belongs to somebody else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function sweepOrphanedCronStoreTempFiles(storePath: string, opts?: { nowMs?: number }): Promise<number> {
  const dir = path.dirname(storePath);
  const pattern = new RegExp(`^${escapeRegExpLiteral(path.basename(storePath))}\\.(\\d+)\\.[0-9a-fA-F-]+\\.tmp$`);
  let entries: string[];
  try {
    entries = await fs.promises.readdir(dir);
  } catch {
    return 0;
  }
  const nowMs = opts?.nowMs ?? Date.now();
  let removed = 0;
  for (const entry of entries) {
    const match = pattern.exec(entry);
    if (!match) {
      continue;
    }
    const fullPath = path.join(dir, entry);
    if (isProcessAlive(Number(match[1]))) {
      let mtimeMs: number;
      try {
        mtimeMs = (await fs.promises.stat(fullPath)).mtimeMs;
      } catch {
        continue;
      }
      if (nowMs - mtimeMs <= CRON_TEMP_FILE_MAX_AGE_MS) {
        continue;
      }
    }
    try {
      await fs.promises.rm(fullPath, { force: true });
      removed += 1;
    } catch {
      // Another sweeper, or a permission we do not have: leave it.
    }
  }
  return removed;
}

async function sweepOrphanedCronStoreTempFilesOnce(storePath: string): Promise<void> {
  if (sweptCronTempDirs.has(storePath)) {
    return;
  }
  sweptCronTempDirs.add(storePath);
  try {
    const removed = await sweepOrphanedCronStoreTempFiles(storePath);
    if (removed > 0) {
      cronStoreLog().info({ storePath, removed }, `cron: removed ${removed} orphaned store temp file(s)`);
    }
  } catch {
    // Housekeeping never blocks a load.
  }
}

export const __testingCronStoreSweep = {
  reset: () => sweptCronTempDirs.clear(),
};

export async function loadCronStore(storePath: string): Promise<CronStoreFile> {
  await sweepOrphanedCronStoreTempFilesOnce(storePath);
  try {
    const raw = await fs.promises.readFile(storePath, "utf-8");
    let parsed: unknown;
    try {
      parsed = parseJsonWithJson5Fallback(raw);
    } catch (err) {
      throw new Error(`Failed to parse cron store at ${storePath}: ${String(err)}`, {
        cause: err,
      });
    }
    const parsedRecord =
      parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    const jobs = Array.isArray(parsedRecord.jobs) ? (parsedRecord.jobs as never[]) : [];
    const store = {
      version: 1 as const,
      jobs: jobs.filter(Boolean) as never as CronStoreFile["jobs"],
    };
    serializedStoreCache.set(storePath, JSON.stringify(store, null, 2));
    return store;
  } catch (err) {
    if ((err as { code?: unknown })?.code === "ENOENT") {
      serializedStoreCache.delete(storePath);
      return { version: 1, jobs: [] };
    }
    throw err;
  }
}

type SaveCronStoreOptions = {
  skipBackup?: boolean;
};

async function setSecureFileMode(filePath: string): Promise<void> {
  await fs.promises.chmod(filePath, 0o600).catch(() => undefined);
}

export async function saveCronStore(storePath: string, store: CronStoreFile, opts?: SaveCronStoreOptions) {
  const storeDir = path.dirname(storePath);
  await fs.promises.mkdir(storeDir, { recursive: true, mode: 0o700 });
  await fs.promises.chmod(storeDir, 0o700).catch(() => undefined);
  const json = JSON.stringify(store, null, 2);
  const cached = serializedStoreCache.get(storePath);
  if (cached === json) {
    return;
  }

  let previous: string | null = cached ?? null;
  if (previous === null) {
    try {
      previous = await fs.promises.readFile(storePath, "utf-8");
    } catch (err) {
      if ((err as { code?: unknown }).code !== "ENOENT") {
        throw err;
      }
    }
  }
  if (previous === json) {
    serializedStoreCache.set(storePath, json);
    return;
  }
  const skipBackup = opts?.skipBackup === true || shouldSkipCronBackupForRuntimeOnlyChanges(previous, store);
  const tmp = `${storePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    await fs.promises.writeFile(tmp, json, { encoding: "utf-8", mode: 0o600 });
    await setSecureFileMode(tmp);
    if (previous !== null && !skipBackup) {
      try {
        const backupPath = `${storePath}.bak`;
        await fs.promises.copyFile(storePath, backupPath);
        await setSecureFileMode(backupPath);
      } catch {
        // best-effort
      }
    }
    await renameWithRetry(tmp, storePath);
  } catch (err) {
    // A failed write took its temp file with it, rather than adding to the
    // pile the sweep above exists to clear.
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
  await setSecureFileMode(storePath);
  serializedStoreCache.set(storePath, json);
}

const RENAME_MAX_RETRIES = 3;
const RENAME_BASE_DELAY_MS = 50;

async function renameWithRetry(src: string, dest: string): Promise<void> {
  for (let attempt = 0; attempt <= RENAME_MAX_RETRIES; attempt++) {
    try {
      await fs.promises.rename(src, dest);
      return;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "EBUSY" && attempt < RENAME_MAX_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, RENAME_BASE_DELAY_MS * 2 ** attempt));
        continue;
      }
      // Windows doesn't reliably support atomic replace via rename when dest exists.
      if (code === "EPERM" || code === "EEXIST") {
        await fs.promises.copyFile(src, dest);
        await fs.promises.unlink(src).catch(() => {});
        return;
      }
      throw err;
    }
  }
}
