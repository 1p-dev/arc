import http from "node:http";
import https from "node:https";
import { loadConfig } from "./config.js";
import { openDatabase, ensureSchema, readIndexVersion, CURRENT_INDEX_VERSION } from "./db.js";
import { createFullSweepRetryScheduler, type FullSweepRetryScheduler } from "./full-sweep-retry.js";
import { createServer } from "./server.js";
import { SearchRunner } from "./search-runner.js";
import { hasPendingFullSessionReindex } from "./session-sync.js";
import { markInterruptedRuns, readMetaCursorValue } from "./tracking.js";
import { WORKSPACE_CONTENT_VERSION, WORKSPACE_CONTENT_VERSION_CURSOR } from "./sources/workspace-content.js";

// Nothing reconciles until the process has been up this long, health gate or not. A healthy
// runtime answers within seconds of boot, but the rest of the tenant -- plugins, channels,
// workspace sync -- is still settling then, and a full reindex landing on top of that
// competes for the same CPU the runtime needs to finish starting.
const SETTLE_DELAY_MS = 4 * 60 * 1000;
// Health-gate polling: probe this often, and proceed anyway after this long so a missing
// or misconfigured runtime can never block indexing forever.
const GATEWAY_PROBE_INTERVAL_MS = 10_000;
const GATEWAY_PROBE_MAX_WAIT_MS = 20 * 60 * 1000;
const FULL_REINDEX_RETRY_DELAYS_MS = [30_000, 2 * 60_000, 5 * 60_000] as const;
// Consecutive self-retries of a failed full sweep before handing the resume back to
// the hourly tick (#424). Past the cap, behaviour is exactly the pre-#424 one.
const FULL_SWEEP_RETRY_MAX_ATTEMPTS = 3;

async function main(): Promise<void> {
  const config = loadConfig();
  const db = openDatabase(config.dbPath);
  ensureSchema(db);

  // Nothing is running at boot (the active-run slot is in-memory), so rows still
  // 'running' were interrupted by the previous process and would otherwise sit as
  // phantoms forever now that pruning preserves running rows.
  const interrupted = markInterruptedRuns(db);
  if (interrupted > 0) {
    console.log(`[startup] marked ${interrupted} interrupted run(s) from a previous process as failed`);
  }

  // The scheduler needs the server (active-run and resume) and the server needs the
  // run-finished hook, so the hook forwards through this late-bound reference.
  let fullSweepRetry: FullSweepRetryScheduler | undefined;
  // Searches run in killable processes with a deadline below the gateway's own 10 s
  // wait, so a slow one answers an error instead of holding indexing and every caller.
  const searchRunner = new SearchRunner({
    dbPath: config.dbPath,
    timeoutMs: readPositiveInt("SEARCH_INDEXER_SEARCH_TIMEOUT_MS", 8_000),
    processes: readPositiveInt("SEARCH_INDEXER_SEARCH_PROCESSES", 2),
    maxQueued: readPositiveInt("SEARCH_INDEXER_SEARCH_MAX_QUEUED", 32),
  });
  // A search process stuck in a native call never sees the server leave; kill it on exit.
  process.on("exit", () => searchRunner.close());
  const server = createServer({
    config,
    db,
    searchRunner,
    onReindexRunFinished: (outcome) => fullSweepRetry?.onRunFinished(outcome),
  });
  fullSweepRetry = createFullSweepRetryScheduler({
    delayMs: config.fullSweepRetryDelayMs,
    maxAttempts: FULL_SWEEP_RETRY_MAX_ATTEMPTS,
    hasActiveRun: () => server.isReindexRunning(),
    hasPendingFullSweep: () =>
      hasPendingFullSessionReindex(db) || readIndexVersion(db) < CURRENT_INDEX_VERSION,
    probeGatewayHealthy: () =>
      config.gatewayHealthUrl ? probeGateway(config.gatewayHealthUrl) : Promise.resolve(true),
    resume: () => runReconcile(server, "delta", db),
    log: (line) => console.log(`[full-sweep-retry] ${line}`),
  });

  server.listen(config.port, () => {
    console.log(`search-indexer listening on :${config.port}`);
  });

  // Reconciliation (bootstrap + periodic delta sweep) is gated on runtime readiness so the
  // indexer never piles work onto a still-booting runtime. The HTTP server above is already
  // serving, so search/admin keep working while we wait.
  const bootedAt = Date.now();
  const afterSettle = () => {
    const remaining = SETTLE_DELAY_MS - (Date.now() - bootedAt);
    if (remaining <= 0) {
      void startReconciliation(server, config, db);
      return;
    }
    console.log(`[startup] settling for a further ${Math.round(remaining / 1000)}s before first reconcile`);
    setTimeout(() => void startReconciliation(server, config, db), remaining);
  };

  if (config.gatewayHealthUrl) {
    console.log(`[startup] waiting for gateway health at ${config.gatewayHealthUrl} before first reconcile`);
    void waitForGatewayHealthy(config.gatewayHealthUrl).then(afterSettle);
  } else {
    console.log(`[startup] no gateway health url configured; first reconcile in ${SETTLE_DELAY_MS / 60_000}m`);
    afterSettle();
  }
}

function startReconciliation(
  server: ReturnType<typeof createServer>,
  config: ReturnType<typeof loadConfig>,
  db: ReturnType<typeof openDatabase>,
): void {
  // Decide whether a full rebuild is needed:
  //  - empty index (first start or after a wipe), or
  //  - the index was built by an older document-shape version (self-healing v2+ upgrades:
  //    when the indexing logic changes, the stored version lags CURRENT_INDEX_VERSION, so
  //    we reprocess everything once with the new shape -- no manual reindex needed).
  // A full reindex reprocesses every scope (ignores the delta rev-skip), so it applies the
  // new shape and deletes documents the new logic no longer emits (e.g. tool results).
  const docCount = db.prepare("SELECT COUNT(*) AS n FROM search_documents WHERE title != ''").get() as { n: number } | undefined;
  const empty = !docCount || docCount.n === 0;
  const storedVersion = readIndexVersion(db);
  const versionStale = storedVersion < CURRENT_INDEX_VERSION;
  const needsFull = empty || versionStale;

  if (needsFull) {
    const why = empty ? "index empty" : `index v${storedVersion} < v${CURRENT_INDEX_VERSION}`;
    console.log(`[startup] ${why} -- triggering full reindex`);
    void runFullReconcileWithRetry(server, db);
  } else if (readMetaCursorValue(db, WORKSPACE_CONTENT_VERSION_CURSOR) !== String(WORKSPACE_CONTENT_VERSION)) {
    // Workspace docs predate content indexing (or its rules changed shape). Rebuild just
    // the workspace_file scopes from local disk -- deliberately NOT a full corpus sweep:
    // re-reading every session through the runtime to refresh 20k workspace docs is the
    // expensive hammer this scoped migration exists to avoid. A failure leaves the marker
    // unset, so the next boot retries.
    console.log(`[startup] workspace content v${WORKSPACE_CONTENT_VERSION} not yet applied -- triggering workspaces scope sweep`);
    server.runWorkspacesReindex().then(
      (result) => console.log(`[startup] workspace content sweep done: ${result.indexed} indexed, ${result.deleted} deleted`),
      (error) => console.error(`[startup] workspace content sweep failed: ${error instanceof Error ? error.message : String(error)}`),
    );
  }

  // Periodic delta reconciliation (default: hourly). Cheap: only sessions whose transcript
  // rev changed are parsed and reindexed, so memory stays flat regardless of instance size.
  if (config.reindexIntervalMs > 0) {
    const intervalHours = (config.reindexIntervalMs / 3_600_000).toFixed(1);
    console.log(`periodic delta reconciliation enabled: every ${intervalHours}h`);
    // A current, non-empty index gets an immediate first sweep; if we just kicked off a full
    // rebuild above, skip the immediate delta (the full covers it) and only schedule recurring.
    if (!needsFull) void runReconcile(server, "delta", db);
    setInterval(() => void runReconcile(server, "delta", db), config.reindexIntervalMs);
  }
}

async function runFullReconcileWithRetry(
  server: ReturnType<typeof createServer>,
  db: ReturnType<typeof openDatabase>,
): Promise<void> {
  if (await runReconcile(server, "full", db)) return;
  for (const delayMs of FULL_REINDEX_RETRY_DELAYS_MS) {
    console.warn(`[full-reindex] retrying incomplete index in ${delayMs / 1_000}s`);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (await runReconcile(server, "full", db)) return;
  }
  console.error("[full-reindex] bounded startup retries exhausted; periodic reconciliation will resume it");
}

function runReconcile(
  srv: ReturnType<typeof createServer>,
  mode: "full" | "delta",
  db: ReturnType<typeof openDatabase>,
): Promise<boolean> {
  const label = mode === "delta" ? "delta-reconcile" : "full-reindex";
  console.log(`[${label}] starting at ${new Date().toISOString()}`);
  const run = mode === "delta" ? srv.runDeltaReindex() : srv.runFullReindex();
  return run
    .then((result) => {
      if (result.skipped) {
        console.log(`[${label}] done: no changes detected`);
      } else {
        console.log(`[${label}] done: indexed=${result.indexed} deleted=${result.deleted}`);
      }
      // A run that moved past failures still finishes, so say what it did not
      // index: otherwise a gateway failing every read looks like a quiet hour.
      // Held-back sessions are listed under /admin/status failures.
      if (result.summary) console.warn(`[${label}] ${result.summary}`);
      // Release the heap high-water a reindex leaves behind. V8 holds onto memory grown
      // during the run (force-upsert / churn) and is slow to return it; a hint here, after
      // the infrequent reconcile, reclaims it without a hard heap cap. No-op unless started
      // with --expose-gc (see package.json start script).
      const gc = (globalThis as { gc?: () => void }).gc;
      if (typeof gc === "function") {
        gc();
        console.log(`[${label}] gc: rss=${Math.round(process.memoryUsage().rss / 1048576)}MB`);
      }
      return true;
    })
    .catch((err) => {
      console.error(`[${label}] failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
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

/** Poll the runtime health URL until healthy, or until the max wait elapses (then proceed). */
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

function readPositiveInt(envName: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[envName] ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
