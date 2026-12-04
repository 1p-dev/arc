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
// Two callers await it: the vault's own snapshot (`vault/backup.ts`, for `1p
// backup create`) and the backup workbench's `instance` packer, which snapshots
// every database the census assigns to it (`backup/census.ts`).
//
// One caller cannot await: the copy taken before a schema migration
// (`pre-migration-copy.ts`) runs inside the store's synchronous first open.
// 1p.db's is while modules are still loading; the journal, sessions, vault,
// phone lines, providers and routing stores open on first use, which can be
// while the gateway serves (`store-pre-migration-copy.ts`).
// `createSqliteSnapshotSync` is the same worker and the same checks, with the
// calling thread parked on a shared flag until the worker has replied. Nothing
// else may use it: it stops the event loop for as long as the copy takes, once
// per schema change.

import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";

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

// A caller that waits synchronously cannot hear parentPort: it gets the reply
// on a port it reads itself, and is woken through the shared flag.
const reply = (message) => {
  if (!workerData.replyPort) {
    parentPort.postMessage(message);
    return;
  }
  workerData.replyPort.postMessage(message);
  Atomics.store(workerData.done, 0, 1);
  Atomics.notify(workerData.done, 0);
};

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
      reply({ ok: false, integrity: true });
      return;
    }
    if (process.platform !== "win32") {
      fs.chmodSync(destinationPath, 0o600);
    }
    reply({ ok: true, pages: Number(pages) || 0, userVersion });
  } catch (error) {
    reply({ ok: false, message: String((error && error.message) || error) });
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
    // Plain CJS eval worker using only Node built-ins: clear execArgv so parent
    // flags such as --import tsx or --input-type=module are not inherited.
    const worker = new Worker(source, { eval: true, execArgv: [], workerData });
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
  return snapshotResultOf(reply, options);
}

function snapshotResultOf(reply: SnapshotWorkerReply, options: SqliteSnapshotOptions): SqliteSnapshotResult {
  if (reply.ok) {
    return { pages: reply.pages, userVersion: reply.userVersion };
  }
  if (reply.integrity) {
    throw new Error(options.integrityErrorMessage ?? "SQLite snapshot failed its integrity check");
  }
  throw new Error(reply.message ?? "SQLite snapshot failed");
}

/** How long the synchronous snapshot waits for its worker before it gives up: a backstop, never a budget. */
export const SQLITE_SNAPSHOT_SYNC_TIMEOUT_MS = 15 * 60_000;

/**
 * `createSqliteSnapshot` for a caller that cannot await: the same copy and the
 * same checks in the same worker, with this thread parked until the worker has
 * replied. Only for a store's first open, which migrates the file (see the
 * file header).
 */
export function createSqliteSnapshotSync(
  sourcePath: string,
  destinationPath: string,
  options: SqliteSnapshotOptions & { timeoutMs?: number } = {},
): SqliteSnapshotResult {
  const done = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const { port1: replies, port2: replyPort } = new MessageChannel();
  const timeoutMs = options.timeoutMs ?? SQLITE_SNAPSHOT_SYNC_TIMEOUT_MS;
  const worker = new Worker(SNAPSHOT_WORKER_SOURCE, {
    eval: true,
    // Plain CJS eval worker using only Node built-ins: clear execArgv so parent
    // flags such as --import tsx or --input-type=module are not inherited.
    execArgv: [],
    workerData: { sourcePath, destinationPath, rate: options.rate ?? DEFAULT_RATE, done, replyPort },
    transferList: [replyPort],
  });
  // The worker reports its own failures as a reply. A fault outside that (it
  // could not start) has no reply: wake the wait right away instead of parking
  // for the full timeout, and keep an error listener so it never becomes an
  // uncaught exception.
  const wakeOnFault = () => {
    if (Atomics.compareExchange(done, 0, 0, 1) === 0) {
      Atomics.notify(done, 0);
    }
  };
  worker.on("error", wakeOnFault);
  worker.on("exit", wakeOnFault);
  worker.unref();
  let reply: SnapshotWorkerReply | undefined;
  try {
    Atomics.wait(done, 0, 0, timeoutMs);
    reply = receiveMessageOnPort(replies)?.message as SnapshotWorkerReply | undefined;
  } finally {
    replies.close();
  }
  if (!reply) {
    void worker.terminate();
    throw new Error(`the SQLite snapshot did not finish within ${Math.round(timeoutMs / 1000)} seconds`);
  }
  return snapshotResultOf(reply, options);
}
