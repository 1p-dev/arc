// One search process (see search-runner.ts): opens the index read-only and answers one
// search at a time over IPC. The server kills it when a search runs past its deadline.
import { createRequire } from "node:module";
import type { Database } from "./db.js";
import { runSearchQuery, type SearchRequest } from "./server.js";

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
  try {
    process.send!({ id: message.id, ok: true, body: runSearchQuery(db, message.request) });
  } catch (error) {
    process.send!({ id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) });
  }
});

// Searches are handed over only after this: a booting process is never given one.
process.send!({ ready: true });

// The server is gone: nothing can ask for a search any more.
process.on("disconnect", () => process.exit(0));
