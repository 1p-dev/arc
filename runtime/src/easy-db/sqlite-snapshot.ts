// A consistent copy of a live SQLite database, taken off the event loop.
//
// `node:sqlite`'s `backup()` copies a database page by page while the runtime
// keeps writing it, and the copy is consistent on its own. Checking the copy
// (`PRAGMA quick_check`) is a synchronous walk of every page, which on a large
// `usage.db` would stop the gateway for seconds, so the whole job -- open,
// copy, check -- runs in a short-lived worker thread and the caller awaits it.
//
// The worker is started from source text (`eval`), not from a module path, so
// it runs the same from the TypeScript tree under test and from the bundled
// `dist`, where a separate worker entry would need its own build target. It
// may only `require` Node built-ins.
//
// `compactSqliteFile` rewrites such a copy as one self-contained, compacted
// file, again in a worker, since `VACUUM` is one long synchronous statement.
//
// Two callers: the vault's own snapshot (`vault/backup.ts`, for `easy backup
// create`) and the backup workbench's `instance` packer, which snapshots every
// database the census assigns to it (`backup/census.ts`).

import { Worker } from "node:worker_threads";

/** What a finished snapshot reports. */
export interface SqliteSnapshotResult {
  /** Pages the backup copied. */
  pages: number;
  /** `PRAGMA user_version` of the copy, so the store's own migrations run when the copy is opened. */
  userVersion: number;
}

export interface SqliteSnapshotOptions {
  /**
   * Pages per backup step. A step that another connection's write interrupts
   * starts the copy again, so the default copies in large steps; each step runs
   * on the libuv pool either way.
   */
  rate?: number;
  /** Message of the error thrown when the copy fails its integrity check. */
  integrityErrorMessage?: string;
}

const DEFAULT_RATE = 4096;

/**
 * The worker body. Plain CommonJS JavaScript: it runs as an `eval` worker and
 * reaches only Node built-ins.
 */
const SNAPSHOT_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs");
const sqlite = require("node:sqlite");

(async () => {
  const { sourcePath, destinationPath, rate } = workerData;
  let source;
  try {
    source = new sqlite.DatabaseSync(sourcePath, { readOnly: true, timeout: 5000 });
    const pages = await sqlite.backup(source, destinationPath, { rate });
    let check;
    let userVersion = 0;
    const copy = new sqlite.DatabaseSync(destinationPath, { readOnly: true, timeout: 5000 });
    try {
      check = copy.prepare("PRAGMA quick_check").get();
      const version = copy.prepare("PRAGMA user_version").get();
      userVersion = Number(version && version.user_version) || 0;
    } finally {
      copy.close();
    }
    if (!check || check.quick_check !== "ok") {
      parentPort.postMessage({ ok: false, integrity: true });
      return;
    }
    if (process.platform !== "win32") {
      fs.chmodSync(destinationPath, 0o600);
    }
    parentPort.postMessage({ ok: true, pages: Number(pages) || 0, userVersion });
  } catch (error) {
    parentPort.postMessage({ ok: false, message: String((error && error.message) || error) });
  } finally {
    if (source) {
      source.close();
    }
  }
})();
`;

/** The compaction worker: rollback-journal mode, then `VACUUM`, so the copy is one self-contained file with no free page left holding old values. */
const COMPACT_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const sqlite = require("node:sqlite");

let db;
try {
  db = new sqlite.DatabaseSync(workerData.path);
  db.exec("PRAGMA journal_mode = DELETE");
  db.exec("VACUUM");
  parentPort.postMessage({ ok: true });
} catch (error) {
  parentPort.postMessage({ ok: false, message: String((error && error.message) || error) });
} finally {
  if (db) {
    db.close();
  }
}
`;

type SnapshotWorkerReply =
  | { ok: true; pages: number; userVersion: number }
  | { ok: false; integrity?: boolean; message?: string };

/** Runs one `eval` worker to completion and returns the one message it posts. */
export function runEvalWorker<T>(source: string, workerData: unknown): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const worker = new Worker(source, { eval: true, workerData });
    let settled = false;
    worker.once("message", (message: T) => {
      settled = true;
      resolve(message);
    });
    worker.once("error", (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    worker.once("exit", (code) => {
      if (!settled) {
        settled = true;
        reject(new Error(`sqlite snapshot worker exited with code ${code} before replying`));
      }
    });
  });
}

/**
 * Compacts a PRIVATE copy made by `createSqliteSnapshot` (never a live store)
 * off the event loop: one self-contained file, no free pages.
 */
export async function compactSqliteFile(path: string): Promise<void> {
  const reply = await runEvalWorker<{ ok: boolean; message?: string }>(COMPACT_WORKER_SOURCE, { path });
  if (!reply.ok) {
    throw new Error(reply.message ?? "SQLite compaction failed");
  }
}

/**
 * Copies `sourcePath` to `destinationPath` consistently while the runtime keeps
 * it open, validates the copy and makes it private (mode 600). Throws when the
 * copy fails its integrity check.
 */
export async function createSqliteSnapshot(
  sourcePath: string,
  destinationPath: string,
  options: SqliteSnapshotOptions = {},
): Promise<SqliteSnapshotResult> {
  const reply = await runEvalWorker<SnapshotWorkerReply>(SNAPSHOT_WORKER_SOURCE, {
    sourcePath,
    destinationPath,
    rate: options.rate ?? DEFAULT_RATE,
  });
  if (reply.ok) {
    return { pages: reply.pages, userVersion: reply.userVersion };
  }
  if (reply.integrity) {
    throw new Error(options.integrityErrorMessage ?? "SQLite snapshot failed its integrity check");
  }
  throw new Error(reply.message ?? "SQLite snapshot failed");
}
