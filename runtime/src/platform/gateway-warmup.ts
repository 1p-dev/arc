/**
 * Runtime readiness marker + model-catalog warm-up.
 *
 * On boot the model catalog is pre-compiled lazily so the first chat message
 * does not pay the compile cost. State is tracked on globalThis so repeated
 * evaluations share the same promise, and mirrored to /tmp/gateway-ready* so
 * external health checks can observe it without loading any of this
 * (`player-one-auth-http.ts` reads the JSON, and the Dockerfile's health probe reads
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
 *    expected them to. `resolvePlayerOneDistDir` has a second caller: it supplies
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
import { bootEmitNow, bootRecord, waitForBootStepsToClose } from "../infra/boot-profiler.js";
import { recordCoreBootMark } from "../infra/core-boot-marks.js";
import type { PlayerOnePluginApi } from "../plugins/types.js";
import { resolvePlayerOneDistDir } from "./dist-path.js";

/**
 * What the warm-up reads of its caller: whether the process owns the runtime
 * lifecycle, and a logger. The plugin api satisfies it; the runtime's own
 * `health.ready` handler passes a host that says so directly.
 */
export type GatewayWarmupHost = Pick<PlayerOnePluginApi, "logger"> & {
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
 * deployments differ (start.sh symlinked /tmp/jiti into the image layer until 0.3.247), so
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

/**
 * How long the model-catalogue load may run before "starting" is declared
 * stuck. The documented startup probe allows 300 s for a cold start
 * (ops/docs/gateway-readiness.md), so a load still running past that is not a
 * slow boot, it is a hung one. When the watchdog fires the state is written as
 * `failed` -- a distinct, alertable reading -- and the load is left to finish:
 * a late completion still writes `ready` over it (#716).
 */
export const GATEWAY_WARMUP_WATCHDOG_MS = 300_000;

type GatewayReadinessPaths = { markerPath: string; statusPath: string };

let readinessPaths: GatewayReadinessPaths = {
  markerPath: GATEWAY_READY_MARKER_PATH,
  statusPath: GATEWAY_READY_STATUS_PATH,
};

/**
 * The /tmp paths are a contract with `player-one-auth-http.ts` and the Dockerfile
 * probe, so a test that reaches the ready branch would clobber the real marker
 * on whatever machine ran it. This redirects both files for the test's
 * lifetime; pass null to restore the contract paths.
 */
export function setGatewayReadinessPathsForTests(paths: GatewayReadinessPaths | null): void {
  readinessPaths = paths ?? { markerPath: GATEWAY_READY_MARKER_PATH, statusPath: GATEWAY_READY_STATUS_PATH };
}

export function gatewayReadinessPaths(): GatewayReadinessPaths {
  return { ...readinessPaths };
}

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

type WarmupLogger = Pick<PlayerOnePluginApi["logger"], "info" | "warn">;

/**
 * Replace `target` with `content` in one step: write a sibling temp file and
 * rename it over the target. `writeFileSync` on the target itself truncates
 * first and fills afterwards, so a `/health` probe that reads between the two
 * sees an empty or half-written document and takes a healthy boot for a
 * broken file. A rename on the same filesystem is atomic: a reader sees the
 * previous document or the new one, never a partial one. Either file is
 * replaced this way, and the JSON goes first so the marker never says ready
 * ahead of the document `/health` reads.
 */
function replaceFileAtomically(target: string, content: string): void {
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    fsSync.writeFileSync(tmp, content);
    fsSync.renameSync(tmp, target);
  } catch (err) {
    try {
      fsSync.unlinkSync(tmp);
    } catch {
      // Nothing was left behind, or it cannot be removed; the caller logs the
      // write failure and the target is untouched either way.
    }
    throw err;
  }
}

/**
 * Mirror a state to the two /tmp files. Best effort, but no longer silent: a
 * marker that is cleared, or a write that fails, is exactly what a reader of
 * the logs needs to see when `/health` reports "starting" with nothing else
 * to go on (#716 ran 21 hours with no line to find).
 */
function writeReadinessFiles(state: GatewayWarmupState, logger: WarmupLogger | undefined): void {
  const { markerPath, statusPath } = readinessPaths;
  try {
    replaceFileAtomically(statusPath, JSON.stringify(state, null, 2));
  } catch (err) {
    logger?.warn(`[warm-up] could not write ${statusPath} (status=${state.status}): ${String(err)}`);
  }
  try {
    if (state.status === "ready") {
      replaceFileAtomically(markerPath, state.finishedAt ?? new Date().toISOString());
    } else if (fsSync.existsSync(markerPath)) {
      fsSync.unlinkSync(markerPath);
      logger?.info(`[warm-up] readiness marker ${markerPath} cleared (status=${state.status})`);
    }
  } catch (err) {
    logger?.warn(`[warm-up] could not update ${markerPath} (status=${state.status}): ${String(err)}`);
  }
}

export function persistGatewayWarmupState(state: GatewayWarmupState, api?: GatewayWarmupHost): void {
  // Readiness belongs to the runtime process. Default to no ownership so an
  // accidental utility-process call cannot alter either global or file state.
  if (api?.runtime.process?.isGateway !== true) {
    return;
  }

  const g = globalThis as Record<string, unknown>;
  g.__gatewayWarmupState = state;
  writeReadinessFiles(state, api.logger);
}

/**
 * Rewrite both readiness files from the in-process state, when that state is
 * `ready`. The self-heal `/health` and the restart path call when the file on
 * disk disagrees with the process that wrote it (#716). No ownership host is
 * needed: an in-memory `ready` can only have been written through
 * `persistGatewayWarmupState`, whose guard already proved this is the runtime
 * process. Returns false, and touches nothing, in any other state.
 */
export function repairGatewayReadinessFiles(reason: string, logger?: WarmupLogger): boolean {
  const current = getGatewayWarmupState();
  if (current.status !== "ready") {
    return false;
  }
  writeReadinessFiles(current, logger);
  logger?.info(
    `[warm-up] readiness files rewritten from in-process state (${reason}): ${readinessPaths.statusPath}, ${readinessPaths.markerPath}`,
  );
  return true;
}

class WarmupWatchdogError extends Error {
  constructor(
    limitMs: number,
    readonly pending: Promise<unknown>,
  ) {
    super(`model catalog load exceeded the ${Math.round(limitMs / 1000)}s warm-up watchdog`);
    this.name = "WarmupWatchdogError";
  }
}

/**
 * A timer that rejects with `WarmupWatchdogError` after `limitMs`, carrying
 * the promise it was racing so the late outcome can still be recorded. `unref`
 * so a process that is otherwise done does not wait five minutes on it.
 */
function createWarmupWatchdog(limitMs: number): {
  promise: Promise<never>;
  arm: (pending: Promise<unknown>) => void;
  clear: () => void;
} {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<unknown> = Promise.resolve();
  const promise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new WarmupWatchdogError(limitMs, pending)), limitMs);
    timer.unref?.();
  });
  // A rejection nobody raced against (the load won) must not surface as
  // unhandled once the timer is cleared; clearing it means it never fires.
  promise.catch(() => {});
  return {
    promise,
    arm: (p) => {
      pending = p;
      // The late continuation below owns this promise's outcome; without a
      // handler an eventual rejection of an abandoned load is unhandled.
      p.catch(() => {});
    },
    clear: () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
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

/**
 * Hold the readiness write until the boot's own steps have closed (#878).
 *
 * The marker is what `/health` and so the Kubernetes readiness probe read,
 * and it went out as soon as the catalogue loaded. On tenant-1a2b3c4e at 0.3.258
 * the boot steps ran on for 27 s after that, the loop blocked for 200 to
 * 1700 ms at a time, and both WebSocket connects routed in that window timed
 * out at 10 s. Yielding inside those steps would not have cleared it: the
 * blocks come from synchronous library code across six steps, not from one
 * loop that could be chunked, and a connect awaits a dozen pairing-store file
 * reads and writes before its hello, each delivered behind the steps' own
 * work however they are sliced. Waiting is one change in one place, and it
 * makes `ready` mean the boot is done. Bounded by `BOOT_STEPS_WAIT_CAP_MS`: a
 * step still open at the cap is named and readiness is written anyway. Never
 * throws, because a fault here must not cost readiness.
 */
async function holdReadinessForBootSteps(logger: WarmupLogger): Promise<void> {
  try {
    const wait = await waitForBootStepsToClose();
    if (wait.openAtStart.length === 0) {
      return;
    }
    if (wait.capped) {
      logger.warn(
        `[warm-up] boot steps still open after ${Math.round(wait.waitedMs / 1000)}s ` +
          `(${wait.stillOpen.join(", ")}); writing the readiness marker anyway`,
      );
      return;
    }
    logger.info(
      `[warm-up] readiness held ${wait.waitedMs}ms until the boot steps closed ` +
        `(open at catalogue load: ${wait.openAtStart.join(", ")})`,
    );
  } catch (err) {
    logger.warn(`[warm-up] boot step wait failed, writing the readiness marker now: ${String(err)}`);
  }
}

export function ensureGatewayWarmup(api: GatewayWarmupHost): Promise<void> {
  const gatewayOwned = api.runtime.process?.isGateway === true;
  if (!gatewayOwned) {
    return Promise.resolve();
  }

  const g = globalThis as Record<string, unknown>;
  const current = getGatewayWarmupState();
  if (current.status === "ready") {
    // An in-process restart (SIGUSR1) lands here: the global survived, the
    // catalogue is warm, and the only thing to do is make the files say so.
    // Both files, unconditionally. This used to repair the marker alone and
    // only when it was missing, and never re-read or rewrote the JSON --
    // which is the file `/health` reads -- so a JSON left saying anything but
    // `ready` was adopted for the life of the process (#716: 21 hours of
    // `starting` on a pod that was serving traffic).
    g.__gatewayReady = true;
    repairGatewayReadinessFiles("already ready on re-entry; in-process restart", api.logger);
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
    // "starting" is bounded. The load below is awaited with no ceiling of its
    // own, and a load that never settles left the state at `starting` with no
    // log line for as long as the process lived (#716). The watchdog writes
    // `failed` -- distinct, alertable, and what the startup probe's 300 s
    // budget already implies -- and rejects the race so the failure path
    // below records it. The load itself is NOT abandoned: a late completion
    // still reaches the ready write through its own continuation.
    const watchdog = createWarmupWatchdog(GATEWAY_WARMUP_WATCHDOG_MS);
    try {
      // Only the jiti instrument needs this now: it supplies the
      // `<dist>/../node_modules/.cache/jiti` candidate. It cannot throw
      // (`resolvePlayerOneDistDir` falls back rather than failing), and a wrong
      // answer costs a diagnostic candidate, not readiness.
      const distDir = resolvePlayerOneDistDir(cjsRequire.resolve, process.argv[1]);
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
      const load = loadModelCatalog();
      watchdog.arm(load);
      await Promise.race([load, watchdog.promise]);
      watchdog.clear();

      const elapsed = Date.now() - t0;
      const jitiCache = diffJitiCache(cacheBefore, snapshotJitiCache(distDir));
      const compileSummary =
        jitiCache.compiledDuringWarmup.length === 0
          ? "no runtime compile"
          : `jiti compiled ${jitiCache.compiledDuringWarmup.length} modules at runtime: ${jitiCache.compiledDuringWarmup.join(", ")}`;
      api.logger.info(`[warm-up] model catalog loaded in ${elapsed}ms (${compileSummary})`);
      // The boot's last two marks: the summary's `warm-up` and `boot-steps`
      // phases end at them (infra/boot-profiler.ts).
      recordCoreBootMark("catalogue-loaded");
      recordWarmupSpan(elapsed, cpu0, rss0, "ok");
      // The in-process flag flips now, as it always has: it releases the
      // deferred sweeps that wait on it (`infra/boot-window.ts`), and holding
      // it would move them past the marker, into the window this wait clears.
      g.__gatewayReady = true;
      await holdReadinessForBootSteps(api.logger);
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
      api.logger.info(`[warm-up] readiness marker written to ${readinessPaths.markerPath}`);
      recordCoreBootMark("ready");
      // Runtime is now ready -- force the boot-timing report to emit so the
      // summary + JSON land by the time the runtime accepts traffic.
      bootEmitNow("ready");
    } catch (err: any) {
      watchdog.clear();
      const elapsed = Date.now() - t0;
      const error = err?.message ?? String(err);
      if (err instanceof WarmupWatchdogError) {
        api.logger.warn(
          `[warm-up] model catalog load has not completed after ${Math.round(elapsed / 1000)}s; ` +
            "readiness is reported as failed until it does",
        );
        // The load is still running. When it settles, write the truth over
        // the watchdog verdict -- or its own failure, if that is what it was.
        void err.pending.then(
          () => {
            const late = Date.now() - t0;
            api.logger.info(`[warm-up] model catalog loaded in ${late}ms, after the watchdog had fired`);
            recordCoreBootMark("catalogue-loaded");
            g.__gatewayReady = true;
            persistGatewayWarmupState(
              { status: "ready", startedAt, finishedAt: new Date().toISOString(), elapsedMs: late },
              api,
            );
            api.logger.info(`[warm-up] readiness marker written to ${readinessPaths.markerPath}`);
            recordCoreBootMark("ready");
          },
          (lateErr: unknown) => {
            const late = Date.now() - t0;
            const lateError = (lateErr as Error)?.message ?? String(lateErr);
            api.logger.warn(
              `[warm-up] model catalog load failed after the watchdog had fired (${late}ms): ${lateError}`,
            );
            persistGatewayWarmupState(
              { status: "failed", startedAt, finishedAt: new Date().toISOString(), elapsedMs: late, error: lateError },
              api,
            );
          },
        );
      } else {
        api.logger.warn(`[warm-up] failed (${elapsed}ms): ${error}`);
      }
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
