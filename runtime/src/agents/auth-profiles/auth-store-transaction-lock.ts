import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";

type AuthStoreTransactionLockOptions = {
  retries: {
    retries: number;
    factor: number;
    minTimeout: number;
    maxTimeout: number;
    randomize?: boolean;
  };
};

export type AuthStoreTransactionLockHandle = {
  lockPath: string;
  release: () => Promise<void>;
};

type SqliteBusyError = Error & {
  errcode?: number;
};

function isSqliteBusy(error: unknown): boolean {
  const candidate = error as SqliteBusyError;
  return candidate?.errcode === 5 || candidate?.errcode === 6;
}

function computeDelayMs(retries: AuthStoreTransactionLockOptions["retries"], attempt: number): number {
  const base = Math.min(
    retries.maxTimeout,
    Math.max(retries.minTimeout, retries.minTimeout * retries.factor ** attempt),
  );
  const jitter = retries.randomize ? 1 + Math.random() : 1;
  return Math.min(retries.maxTimeout, Math.round(base * jitter));
}

function closeDatabase(db: DatabaseSync): void {
  try {
    db.close();
  } catch {
    // Closing an already-closed connection is harmless during cleanup.
  }
}

function prepareLockDatabase(lockPath: string): void {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const fd = fs.openSync(lockPath, "a", 0o600);
  fs.closeSync(fd);
  try {
    fs.chmodSync(lockPath, 0o600);
  } catch {
    // Windows and unusual filesystems may not expose POSIX modes.
  }
}

/**
 * Acquire a crash-safe, cross-process mutex for one canonical auth store.
 *
 * SQLite owns the operating-system lock and releases it when the connection or
 * process dies. There is no stale file to guess about, delete, or accidentally
 * steal from a live token exchange. The database is dedicated to this mutex;
 * it never blocks Player One's application database.
 */
export async function acquireAuthStoreTransactionLock(
  canonicalAuthPath: string,
  options: AuthStoreTransactionLockOptions,
): Promise<AuthStoreTransactionLockHandle> {
  const lockPath = `${canonicalAuthPath}.lock.sqlite`;
  prepareLockDatabase(lockPath);
  const sqlite = requireNodeSqlite();
  const attempts = Math.max(1, options.retries.retries + 1);

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const db = new sqlite.DatabaseSync(lockPath);
    try {
      // DatabaseSync busy waits block the runtime event loop. Poll
      // asynchronously instead so unrelated runtime work keeps moving.
      db.exec("PRAGMA busy_timeout = 0;");
      db.exec("BEGIN IMMEDIATE;");
      let released = false;
      return {
        lockPath,
        release: async () => {
          if (released) {
            return;
          }
          released = true;
          try {
            // The transaction stores no data; rollback is the cheapest release.
            db.exec("ROLLBACK;");
          } catch {
            // close() below is the authoritative OS-lock release.
          } finally {
            closeDatabase(db);
          }
        },
      };
    } catch (error) {
      closeDatabase(db);
      if (!isSqliteBusy(error) || attempt >= attempts - 1) {
        if (isSqliteBusy(error)) {
          throw new Error(`auth store transaction lock timeout for ${canonicalAuthPath}`, {
            cause: error,
          });
        }
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, computeDelayMs(options.retries, attempt)));
    }
  }

  throw new Error(`auth store transaction lock timeout for ${canonicalAuthPath}`);
}

export async function withAuthStoreTransactionLock<T>(params: {
  canonicalAuthPath: string;
  options: AuthStoreTransactionLockOptions;
  task: () => Promise<T>;
}): Promise<T> {
  const lock = await acquireAuthStoreTransactionLock(params.canonicalAuthPath, params.options);
  try {
    return await params.task();
  } finally {
    await lock.release();
  }
}
