import { loadConfig } from "./config.js";
import { openDatabase, ensureSchema } from "./db.js";
import { createServer } from "./server.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const db = openDatabase(config.dbPath);
  ensureSchema(db);

  const server = createServer({ config, db });

  server.listen(config.port, () => {
    console.log(`search-indexer listening on :${config.port}`);
  });

  // Periodic full reindex (default: every 12 hours)
  if (config.reindexIntervalMs > 0) {
    const intervalHours = (config.reindexIntervalMs / 3_600_000).toFixed(1);
    console.log(`periodic full reindex enabled: every ${intervalHours}h`);

    // Run initial reindex 60s after startup to let things settle
    setTimeout(() => {
      runPeriodicReindex(server);
      setInterval(() => runPeriodicReindex(server), config.reindexIntervalMs);
    }, 60_000);
  }

  // If the FTS index is empty, trigger an immediate reindex (first start after migration)
  const docCount = db.prepare("SELECT COUNT(*) AS n FROM search_documents WHERE title != ''").get() as { n: number } | undefined;
  if (!docCount || docCount.n === 0) {
    console.log("[startup] FTS index empty -- triggering immediate full reindex");
    runPeriodicReindex(server);
  }

  function runPeriodicReindex(srv: ReturnType<typeof createServer>): void {
    console.log(`[periodic-reindex] starting full reindex at ${new Date().toISOString()}`);
    srv.runFullReindex()
      .then((result) => {
        if (result.skipped) {
          console.log("[periodic-reindex] skipped (no changes detected)");
        } else {
          console.log(`[periodic-reindex] done: indexed=${result.indexed} deleted=${result.deleted}`);
        }
      })
      .catch((err) => {
        console.error(`[periodic-reindex] failed: ${err instanceof Error ? err.message : String(err)}`);
      });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
