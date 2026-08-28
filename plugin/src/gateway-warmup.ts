/**
 * Gateway readiness marker + model-catalog warm-up.
 *
 * On boot the plugin lazily pre-compiles the model catalog so the first
 * chat message doesn't pay the compile cost. State is tracked on
 * globalThis so repeated hook evaluations share the same promise, and
 * mirrored to /tmp/gateway-ready* so external health checks can observe
 * it without touching the plugin.
 */

import fsSync from "node:fs";
import os from "node:os";
import * as nodePath from "node:path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { bootRecord, bootEmitNow } from "openclaw/plugin-sdk/easy-infra";
import { resolveOpenClawDistDir } from "./openclaw-dist-path.js";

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
    .sort();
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

export function persistGatewayWarmupState(state: GatewayWarmupState, api?: OpenClawPluginApi): void {
  // Readiness belongs to the gateway process. Default to no ownership so an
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

export function ensureGatewayWarmup(api: OpenClawPluginApi): Promise<void> {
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
      const distDir = resolveOpenClawDistDir(require.resolve, require.main?.filename);
      const cacheBefore = snapshotJitiCache(distDir);
      api.logger.info(
        `[warm-up] loading model catalog (jiti cache: ${cacheBefore.files.size} files in ${cacheBefore.dirs.join(", ") || "no cache dir yet"})...`,
      );
      const chunk = fsSync
        .readdirSync(distDir)
        .find((f: string) => f.startsWith("model-catalog.runtime"));
      if (!chunk) {
        throw new Error("model-catalog.runtime chunk not found in dist/");
      }

      const { loadModelCatalog } = require(nodePath.join(distDir, chunk));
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
      persistGatewayWarmupState({
        status: "ready",
        startedAt,
        finishedAt: new Date().toISOString(),
        elapsedMs: elapsed,
        jitiCache,
      }, api);
      api.logger.info("[warm-up] readiness marker written to /tmp/gateway-ready");
      // Gateway is now ready -- force the boot-timing report to emit so the
      // summary + JSON land by the time the gateway accepts traffic.
      bootEmitNow("ready");
    } catch (err: any) {
      const elapsed = Date.now() - t0;
      const error = err?.message ?? String(err);
      api.logger.warn(`[warm-up] failed (${elapsed}ms): ${error}`);
      recordWarmupSpan(elapsed, cpu0, rss0, "fail", error);
      g.__gatewayReady = false;
      persistGatewayWarmupState({
        status: "failed",
        startedAt,
        finishedAt: new Date().toISOString(),
        elapsedMs: elapsed,
        error,
      }, api);
      bootEmitNow("ready");
    } finally {
      delete g.__gatewayWarmupPromise;
    }
  })();

  g.__gatewayWarmupPromise = warmupPromise;
  return warmupPromise;
}
