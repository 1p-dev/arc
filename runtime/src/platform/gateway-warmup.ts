/**
 * Runtime readiness marker + model-catalog warm-up.
 *
 * On boot the model catalog is pre-compiled lazily so the first chat message
 * does not pay the compile cost. State is tracked on globalThis so repeated
 * evaluations share the same promise, and mirrored to /tmp/gateway-ready* so
 * external health checks can observe it without loading any of this
 * (`easy-auth-http.ts` reads the JSON, and the Dockerfile's health probe reads
 * the marker: both paths are a contract, deliberately not state-dir paths).
 *
 * Moved out of the plugin in plugin-migration chunk 14. The bodies are the
 * plugin's; the one thing that could not come across unchanged is `require`.
 * The plugin bundles to CommonJS, so it read `require.resolve` and `require()`
 * off the module scope; this is an ES module and has neither, so it builds one
 * with `createRequire(import.meta.url)`. That is the same resolver -- the load
 * of the dist chunk stays a synchronous CJS require of a built file, which is
 * what the warm-up is measuring.
 *
 * Chunk 11 collapsed the catalogue load (2026-08-29). It was a `readdirSync` of
 * the shipped dist directory for a file named `model-catalog.runtime*` followed
 * by a CommonJS `require()` of that built chunk; it is now an `await import` of
 * `../agents/model-catalog.runtime.js` -- the same specifier the request path
 * uses. What that buys, and what it does not:
 *
 *  - It warms the module instance the request path will actually get. The old
 *    form warmed whatever sat in `dist/`, which is the same artefact only when
 *    the process is itself running from that dist. In a source-alias runtime it
 *    compiled and evaluated a second copy that nothing would ever call.
 *  - The measurement stays honest. The warm-up's cost is ~80% module
 *    EVALUATION and ~20% compilation (measured 2026-06-14), and evaluation is
 *    exactly what is now shared with the request path instead of duplicated.
 *  - The jiti-cache diff still means what it meant: `snapshotJitiCache` /
 *    `diffJitiCache` watch the cache directories, not the loader, and the
 *    2026-07 blockage is still read off `compiledDuringWarmup`.
 *  - `dist-path.ts` and `createRequire` therefore do NOT go, which the hand-in
 *    expected them to. `resolveEasyDistDir` has a second caller: it supplies
 *    `snapshotJitiCache` with the `<dist>/../node_modules/.cache/jiti`
 *    candidate, which is the k8s shape where the cache lives in the image layer
 *    rather than in /tmp. Package RESOLUTION stays; module LOADING moved.
 *  - One failure mode is gone rather than hidden: "model-catalog.runtime chunk
 *    not found in dist/" cannot happen when the module system resolves the
 *    specifier. A missing dist directory now degrades the jiti DIAGNOSTIC and
 *    no longer fails readiness, which is the correct direction for a boot-
 *    critical fail-open path.
 */

import fsSync from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import * as nodePath from "node:path";
import { bootEmitNow, bootRecord } from "../infra/boot-profiler.js";
import type { EasyPluginApi } from "../plugins/types.js";
import { resolveEasyDistDir } from "./dist-path.js";

/**
 * What the warm-up reads of its caller: whether the process owns the runtime
 * lifecycle, and a logger. The plugin api satisfies it; the runtime's own
 * `health.ready` handler passes a host that says so directly.
 */
export type GatewayWarmupHost = Pick<EasyPluginApi, "logger"> & {
  runtime: { process?: { isGateway?: boolean } };
};

/**
 * A CommonJS resolver for this ES module, kept for `resolve` ALONE -- the
 * catalogue is no longer `require`d. `import.meta.resolve` would answer a URL
 * and this needs a path, and the package lookup is the one piece of the dist
 * probe the jiti instrument still depends on. `require.main` does not exist on
 * a `createRequire`d require, so the process entry point -- the fallback taken
 * when no package name resolves -- comes from `process.argv[1]`, which is what
 * `require.main?.filename` answered in the plugin's CJS bundle.
 */
const cjsRequire = createRequire(import.meta.url);

export type GatewayWarmupStatus = "idle" | "starting" | "ready" | "failed";

export type JitiCacheStats = {
  dirs: string[];
  preExisting: number;
  compiledDuringWarmup: string[];
};

export type GatewayWarmupState = {
  status: GatewayWarmupStatus;
  startedAt?: string;
  finishedAt?: string;
  elapsedMs?: number;
  error?: string;
  jitiCache?: JitiCacheStats;
};

type JitiCacheSnapshot = { dirs: string[]; files: Set<string> };

/**
 * Snapshot every plausible jiti fs-cache directory. Jiti writes to
 * node_modules/.cache/jiti when that directory exists, else {TMP}/jiti;
 * deployments differ (k8s symlinks /tmp/jiti into the image layer), so
 * scan all candidates and dedupe through realpath.
 */
export function snapshotJitiCache(distDir?: string): JitiCacheSnapshot {
  const candidates = new Set<string>([
    nodePath.join(os.tmpdir(), "jiti"),
    "/tmp/jiti",
    nodePath.resolve(process.cwd(), "node_modules", ".cache", "jiti"),
  ]);
  if (distDir) {
    candidates.add(nodePath.resolve(distDir, "..", "node_modules", ".cache", "jiti"));
  }
  const dirs: string[] = [];
  const seen = new Set<string>();
  const files = new Set<string>();
  for (const dir of candidates) {
    let real: string;
    try {
      real = fsSync.realpathSync(dir);
    } catch {
      continue;
    }
    if (seen.has(real)) {
      continue;
    }
    seen.add(real);
    let names: string[];
    try {
      names = fsSync.readdirSync(real);
    } catch {
      continue;
    }
    dirs.push(real);
    for (const name of names) {
      files.add(nodePath.join(real, name));
    }
  }
  return { dirs, files };
}

export function diffJitiCache(before: JitiCacheSnapshot, after: JitiCacheSnapshot): JitiCacheStats {
  const compiledDuringWarmup = [...after.files]
    .filter((f) => !before.files.has(f))
    .map((f) => nodePath.basename(f))
    .toSorted();
  return { dirs: after.dirs, preExisting: before.files.size, compiledDuringWarmup };
}

const GATEWAY_READY_MARKER_PATH = "/tmp/gateway-ready";
const GATEWAY_READY_STATUS_PATH = "/tmp/gateway-ready.json";

export function getGatewayWarmupState(): GatewayWarmupState {
  const g = globalThis as Record<string, unknown>;
  const existing = g.__gatewayWarmupState as GatewayWarmupState | undefined;
  if (existing) {
    return existing;
  }
  const initial: GatewayWarmupState = { status: "idle" };
  g.__gatewayWarmupState = initial;
  return initial;
}

export function persistGatewayWarmupState(state: GatewayWarmupState, api?: GatewayWarmupHost): void {
  // Readiness belongs to the runtime process. Default to no ownership so an
  // accidental utility-process call cannot alter either global or file state.
  if (api?.runtime.process?.isGateway !== true) {
    return;
  }

  const g = globalThis as Record<string, unknown>;
  g.__gatewayWarmupState = state;
  try {
    fsSync.writeFileSync(GATEWAY_READY_STATUS_PATH, JSON.stringify(state, null, 2));
  } catch {
    // best effort
  }
  try {
    if (state.status === "ready") {
      fsSync.writeFileSync(GATEWAY_READY_MARKER_PATH, state.finishedAt ?? new Date().toISOString());
    } else if (fsSync.existsSync(GATEWAY_READY_MARKER_PATH)) {
      fsSync.unlinkSync(GATEWAY_READY_MARKER_PATH);
    }
  } catch {
    // best effort
  }
}

function recordWarmupSpan(
  wallMs: number,
  cpu0: NodeJS.CpuUsage,
  rss0: number,
  status: "ok" | "fail",
  error?: string,
): void {
  const cpu = process.cpuUsage(cpu0);
  const mem = process.memoryUsage();
  const MB = 1024 * 1024;
  bootRecord({
    name: "warmup:model-catalog",
    wallMs,
    cpuMs: Math.round((cpu.user + cpu.system) / 1000),
    rssDeltaMb: Math.round(((mem.rss - rss0) / MB) * 10) / 10,
    rssAfterMb: Math.round((mem.rss / MB) * 10) / 10,
    status,
    error,
  });
}

export function ensureGatewayWarmup(api: GatewayWarmupHost): Promise<void> {
  const gatewayOwned = api.runtime.process?.isGateway === true;
  if (!gatewayOwned) {
    return Promise.resolve();
  }

  const g = globalThis as Record<string, unknown>;
  const current = getGatewayWarmupState();
  if (current.status === "ready") {
    g.__gatewayReady = true;
    if (!fsSync.existsSync(GATEWAY_READY_MARKER_PATH)) {
      persistGatewayWarmupState(current, api);
    }
    return Promise.resolve();
  }
  const existingPromise = g.__gatewayWarmupPromise as Promise<void> | undefined;
  if (existingPromise) {
    return existingPromise;
  }

  const startedAt = new Date().toISOString();
  persistGatewayWarmupState({ status: "starting", startedAt }, api);
  g.__gatewayReady = false;

  const warmupPromise = (async () => {
    const t0 = Date.now();
    const cpu0 = process.cpuUsage();
    const rss0 = process.memoryUsage().rss;
    try {
      // Only the jiti instrument needs this now: it supplies the
      // `<dist>/../node_modules/.cache/jiti` candidate. It cannot throw
      // (`resolveEasyDistDir` falls back rather than failing), and a wrong
      // answer costs a diagnostic candidate, not readiness.
      const distDir = resolveEasyDistDir(cjsRequire.resolve, process.argv[1]);
      const cacheBefore = snapshotJitiCache(distDir);
      api.logger.info(
        `[warm-up] loading model catalog (jiti cache: ${cacheBefore.files.size} files in ${cacheBefore.dirs.join(", ") || "no cache dir yet"})...`,
      );
      // The SAME specifier the request path uses (`agents/routing/router.ts`,
      // `auto-reply/reply/model-selection.ts`, `agents/providers/discovery-
      // cache.ts` all `await import` this module), so the warm-up evaluates the
      // module instance those callers will get rather than a second copy
      // reached by absolute path. `model-catalog.runtime.ts` exists as a real
      // lazy chunk boundary -- its wrappers are executable precisely so the
      // bundler cannot collapse it into `model-catalog`, which other entry
      // points import eagerly -- so this stays a dynamic import and the
      // catalogue stays off the boot graph.
      const { loadModelCatalog } = await import("../agents/model-catalog.runtime.js");
      await loadModelCatalog();

      const elapsed = Date.now() - t0;
      const jitiCache = diffJitiCache(cacheBefore, snapshotJitiCache(distDir));
      const compileSummary =
        jitiCache.compiledDuringWarmup.length === 0
          ? "no runtime compile, cache warm"
          : `jiti compiled ${jitiCache.compiledDuringWarmup.length} modules at runtime: ${jitiCache.compiledDuringWarmup.join(", ")}`;
      api.logger.info(`[warm-up] model catalog loaded in ${elapsed}ms (${compileSummary})`);
      recordWarmupSpan(elapsed, cpu0, rss0, "ok");
      g.__gatewayReady = true;
      persistGatewayWarmupState(
        {
          status: "ready",
          startedAt,
          finishedAt: new Date().toISOString(),
          elapsedMs: elapsed,
          jitiCache,
        },
        api,
      );
      api.logger.info("[warm-up] readiness marker written to /tmp/gateway-ready");
      // Runtime is now ready -- force the boot-timing report to emit so the
      // summary + JSON land by the time the runtime accepts traffic.
      bootEmitNow("ready");
    } catch (err: any) {
      const elapsed = Date.now() - t0;
      const error = err?.message ?? String(err);
      api.logger.warn(`[warm-up] failed (${elapsed}ms): ${error}`);
      recordWarmupSpan(elapsed, cpu0, rss0, "fail", error);
      g.__gatewayReady = false;
      persistGatewayWarmupState(
        {
          status: "failed",
          startedAt,
          finishedAt: new Date().toISOString(),
          elapsedMs: elapsed,
          error,
        },
        api,
      );
      bootEmitNow("ready");
    } finally {
      delete g.__gatewayWarmupPromise;
    }
  })();

  g.__gatewayWarmupPromise = warmupPromise;
  return warmupPromise;
}
