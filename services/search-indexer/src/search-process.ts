// One search process (see search-runner.ts): opens the index read-only and answers one
// search at a time over IPC. The server kills it when a search runs past its deadline.
import { createRequire } from "node:module";
import type { Database } from "./db.js";
import { runSearchPass, type SearchRequest } from "./server.js";

const require = createRequire(import.meta.url);
const BetterSqlite3 = require("better-sqlite3") as new (path: string, options?: Record<string, unknown>) => Database;

const dbPath = process.argv[2];
if (!dbPath || !process.send) {
  console.error("[search-process] needs a database path and an IPC channel");
  process.exit(1);
}

const db = new BetterSqlite3(dbPath, { readonly: true, fileMustExist: true });
db.pragma("cache_size = -16384");
db.pragma("temp_store = MEMORY");

process.on("message", (message: { id: number; request: SearchRequest }) => {
  const fail = (error: unknown) =>
    process.send!({ id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) });
  try {
    const first = runSearchPass(db, message.request, "first");
    if (!first.fallbackBody) {
      process.send!({ id: message.id, ok: true, body: first.body });
      return;
    }
    process.send!({ id: message.id, fallback: first.fallbackBody }, (err) => {
      if (!err) {
        try {
          const second = runSearchPass(db, message.request, "or", first.vectorHits);
          process.send!({ id: message.id, ok: true, body: second.rowCount > first.rowCount ? second.body : first.body });
        } catch (error) {
          fail(error);
        }
      }
    });
  } catch (error) {
    fail(error);
  }
});

// Searches are handed over only after this: a booting process is never given one.
process.send!({ ready: true });

// The server is gone: nothing can ask for a search any more.
process.on("disconnect", () => process.exit(0));
