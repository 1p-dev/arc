import { loadConfig } from "./config.js";
import { createMySqlPool, ensureTrackingTables } from "./mysql.js";
import { createMeiliClient, ensureMeiliIndex } from "./meili.js";
import { createServer } from "./server.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = await createMySqlPool(config.mysqlUrl);
  await ensureTrackingTables(pool);

  const meili = createMeiliClient({
    url: config.meiliUrl,
    apiKey: config.meiliMasterKey,
  });
  await ensureMeiliIndex({
    client: meili,
    indexName: config.meiliIndex,
  });

  const server = createServer({
    config,
    pool,
    meili,
  });

  server.listen(config.port, () => {
    console.log(`search-indexer listening on :${config.port}`);
  });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
