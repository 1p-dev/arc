import http from "node:http";
import https from "node:https";
import { loadConfig } from "./config.js";
import { openDatabase, ensureSchema } from "./db.js";
import { createServer } from "./server.js";

// Fallback startup delay used only when no gateway health URL is configured.
const FIRST_SWEEP_DELAY_MS = 10 * 60 * 1000;
// Health-gate polling: probe this often, and proceed anyway after this long so a missing
// or misconfigured gateway can never block indexing forever.
const GATEWAY_PROBE_INTERVAL_MS = 10_000;
const GATEWAY_PROBE_MAX_WAIT_MS = 20 * 60 * 1000;

async function main(): Promise<void> {
  const config = loadConfig();
  const db = openDatabase(config.dbPath);
  ensureSchema(db);

  const server = createServer({ config, db });

  server.listen(config.port, () => {
    console.log(`search-indexer listening on :${config.port}`);
  });

  // Reconciliation (bootstrap + periodic delta sweep) is gated on gateway readiness so the
  // indexer never piles work onto a still-booting gateway. The HTTP server above is already
  // serving, so search/admin keep working while we wait.
  if (config.gatewayHealthUrl) {
    console.log(`[startup] waiting for gateway health at ${config.gatewayHealthUrl} before first reconcile`);
    void waitForGatewayHealthy(config.gatewayHealthUrl).then(() => startReconciliation(server, config, db));
  } else {
    console.log(`[startup] no gateway health url configured; first reconcile in ${FIRST_SWEEP_DELAY_MS / 60_000}m`);
    setTimeout(() => void startReconciliation(server, config, db), FIRST_SWEEP_DELAY_MS);
  }
}

function startReconciliation(
  server: ReturnType<typeof createServer>,
  config: ReturnType<typeof loadConfig>,
  db: ReturnType<typeof openDatabase>,
): void {
  // First start (or after an index wipe): the index is empty, so do one streaming full
  // rebuild. It is bounded per-scope and commits as it goes, so a restart resumes safely.
  const docCount = db.prepare("SELECT COUNT(*) AS n FROM search_documents WHERE title != ''").get() as { n: number } | undefined;
  const empty = !docCount || docCount.n === 0;
  if (empty) {
    console.log("[startup] FTS index empty -- triggering full reindex");
    runReconcile(server, "full");
  }

  // Periodic delta reconciliation (default: hourly). Cheap: only sessions whose transcript
  // rev changed are parsed and reindexed, so memory stays flat regardless of instance size.
  if (config.reindexIntervalMs > 0) {
    const intervalHours = (config.reindexIntervalMs / 3_600_000).toFixed(1);
    console.log(`periodic delta reconciliation enabled: every ${intervalHours}h`);
    // A non-empty index gets an immediate first sweep; an empty one was just fully rebuilt
    // above, so we only schedule the recurring sweeps.
    if (!empty) runReconcile(server, "delta");
    setInterval(() => runReconcile(server, "delta"), config.reindexIntervalMs);
  }
}

function runReconcile(srv: ReturnType<typeof createServer>, mode: "full" | "delta"): void {
  const label = mode === "delta" ? "delta-reconcile" : "full-reindex";
  console.log(`[${label}] starting at ${new Date().toISOString()}`);
  const run = mode === "delta" ? srv.runDeltaReindex() : srv.runFullReindex();
  run
    .then((result) => {
      if (result.skipped) {
        console.log(`[${label}] done: no changes detected`);
      } else {
        console.log(`[${label}] done: indexed=${result.indexed} deleted=${result.deleted}`);
      }
    })
    .catch((err) => {
      console.error(`[${label}] failed: ${err instanceof Error ? err.message : String(err)}`);
    });
}

/** One health probe: resolves true on a 2xx response, false on anything else. */
function probeGateway(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const lib = url.startsWith("https:") ? https : http;
      const req = lib.get(url, { timeout: 5_000 }, (res) => {
        const status = res.statusCode ?? 0;
        res.resume();
        resolve(status >= 200 && status < 300);
      });
      req.on("error", () => resolve(false));
      req.on("timeout", () => {
        req.destroy();
        resolve(false);
      });
    } catch {
      resolve(false);
    }
  });
}

/** Poll the gateway health URL until healthy, or until the max wait elapses (then proceed). */
async function waitForGatewayHealthy(url: string): Promise<void> {
  const deadline = Date.now() + GATEWAY_PROBE_MAX_WAIT_MS;
  let attempts = 0;
  for (;;) {
    if (await probeGateway(url)) {
      console.log(`[startup] gateway healthy after ${attempts} check(s)`);
      return;
    }
    attempts++;
    if (Date.now() >= deadline) {
      console.warn(`[startup] gateway health gate timed out after ${GATEWAY_PROBE_MAX_WAIT_MS / 60_000}m; proceeding anyway`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, GATEWAY_PROBE_INTERVAL_MS));
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
