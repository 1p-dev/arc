import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { curatedAutoModelRows } from "../../catalog/curated-models.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { loadAuthProfileStore, saveAuthProfileStore } from "../auth-profiles.js";
import { setProvidersDbPathForTests } from "../providers/store.js";
import {
  flagModelUnavailable,
  readUnavailableModelKeys,
  setRoutingDbPathForTests,
  writeRoutingTable,
} from "./store.js";

const loadModelCatalog = vi.fn();
const resetModelCatalogCache = vi.fn();

vi.mock("../model-catalog.runtime.js", () => ({
  loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args),
  resetModelCatalogCache: () => resetModelCatalogCache(),
}));

const {
  _routerInternals,
  cancelScheduledRouterCatalogReprime,
  flushRouterCaches,
  getPrimedContextWindow,
  primeRouterCatalog,
  resolveRoute,
  scheduleRouterCatalogReprime,
} = await import("./router.js");

const EVENT_TIMEOUT_MS = 15_000;
// Generous thread-CPU cap for a 500-model catalogue re-prime (real cost is a
// few ms of CPU): catches a re-prime cost blow-up without flaking on host CPU
// preemption under runner-host load.
const REPRIME_500_MODELS_CPU_CAP_MS = 250;

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function waitForEvent<T>(promise: Promise<T>, label: string, timeoutMs = EVENT_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function waitForReprimeCount(expectedCount: number): Promise<void> {
  await vi.waitFor(() => expect(_routerInternals.reprimeRunCount).toBe(expectedCount), {
    timeout: EVENT_TIMEOUT_MS,
    interval: 10,
  });
}

/** Thread CPU time (user + system, milliseconds) spent by an async run; immune to OS descheduling under load. */
async function threadCpuMs(run: () => Promise<unknown>): Promise<number> {
  const before = process.threadCpuUsage();
  await run();
  const after = process.threadCpuUsage();
  return (after.user - before.user + (after.system - before.system)) / 1_000;
}

/** Warm up once, then return the median thread CPU time (ms) across `rounds` samples. */
async function medianThreadCpuMs(run: (round: number) => Promise<unknown>, rounds = 5): Promise<number> {
  await run(-1);
  const samples: number[] = [];
  for (let i = 0; i < rounds; i += 1) {
    samples.push(await threadCpuMs(() => run(i)));
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
}

function makeLargeCatalog(count: number, tag: string) {
  return Array.from({ length: count }, (_, i) => ({
    id: i === count - 1 ? `model-${i}-${tag}` : `model-${i}`,
    provider: i % 2 === 0 ? "cliproxy" : "anthropic",
    contextWindow: 128_000 + i,
    recommended: i === 0,
  }));
}

describe("scheduleRouterCatalogReprime (T-1212)", () => {
  let scratch = "";

  beforeEach(() => {
    setLoggerOverride({ level: "silent" });
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "router-reprime-"));
    setRoutingDbPathForTests(path.join(scratch, "routing.db"));
    setProvidersDbPathForTests(path.join(scratch, "providers.db"));
    loadModelCatalog.mockReset();
    flushRouterCaches();
    _routerInternals.resetReprimeStatsForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    cancelScheduledRouterCatalogReprime();
    _routerInternals.primedCatalogForTests = null;
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    fs.rmSync(scratch, { recursive: true, force: true });
    setLoggerOverride(null);
    resetLogger();
  });

  it("coalesces a burst of catalogue changes into one off-tick re-prime while keeping the prior prime live", async () => {
    const initialRows = [{ id: "claude-sonnet-5-5", provider: "anthropic", contextWindow: 200_000 }];
    loadModelCatalog.mockResolvedValueOnce(initialRows);
    await primeRouterCatalog();
    expect(getPrimedContextWindow("anthropic", "claude-sonnet-5-5")).toBe(200_000);

    const nextStarted = deferred<void>();
    const nextCatalog = deferred<unknown[]>();
    loadModelCatalog.mockImplementation(() => {
      nextStarted.resolve();
      return nextCatalog.promise;
    });

    const immediateSpy = vi.spyOn(globalThis, "setImmediate");
    try {
      // Burst of 10 rapid catalog changes (e.g. connect + discovery + confirmPlaces).
      for (let i = 0; i < 10; i += 1) {
        scheduleRouterCatalogReprime({ cfg: () => ({}), debounceMs: 25, reason: `burst-${i}` });
      }
      // Must not execute synchronously on-tick.
      expect(loadModelCatalog).toHaveBeenCalledTimes(1);

      // Await the debounce + setImmediate starting loadModelCatalog.
      await waitForEvent(nextStarted.promise, "coalesced re-prime to start loadModelCatalog");
      expect(immediateSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(loadModelCatalog).toHaveBeenCalledTimes(2);

      // While the async re-prime is in flight, the previous primedCatalog MUST remain live.
      expect(_routerInternals.primedCatalog).not.toBeNull();
      expect(getPrimedContextWindow("anthropic", "claude-sonnet-5-5")).toBe(200_000);

      // Finish loading the refreshed catalogue containing newly discovered router models.
      nextCatalog.resolve([...initialRows, { id: "claude-haiku-5-5", provider: "cliproxy", contextWindow: 200_000 }]);

      await waitForReprimeCount(1);
      expect(loadModelCatalog).toHaveBeenCalledTimes(2);
      expect(getPrimedContextWindow("cliproxy", "claude-haiku-5-5")).toBe(200_000);
      expect(typeof _routerInternals.lastReprimeDurationMs).toBe("number");
    } finally {
      immediateSpy.mockRestore();
    }
  });

  it("measures re-prime cost on a realistic 500-model catalogue without nulling the old prime", async () => {
    const priorRows = [{ id: "prior-model", provider: "anthropic", contextWindow: 100_000 }];
    loadModelCatalog.mockResolvedValueOnce(priorRows);
    await primeRouterCatalog();
    expect(getPrimedContextWindow("anthropic", "prior-model")).toBe(100_000);

    const scheduledStarted = deferred<void>();
    const scheduledCatalog = deferred<unknown[]>();
    loadModelCatalog.mockImplementationOnce(() => {
      scheduledStarted.resolve();
      return scheduledCatalog.promise;
    });

    scheduleRouterCatalogReprime({ cfg: () => ({}), debounceMs: 5, reason: "discovery" });
    await waitForEvent(scheduledStarted.promise, "500-model re-prime to start loadModelCatalog");

    // Prior prime remains live while the 500-model catalogue re-prime is in flight.
    expect(_routerInternals.primedCatalog).not.toBeNull();
    expect(getPrimedContextWindow("anthropic", "prior-model")).toBe(100_000);

    scheduledCatalog.resolve(makeLargeCatalog(500, "scheduled"));
    await waitForReprimeCount(1);

    const durationMs = _routerInternals.lastReprimeDurationMs ?? -1;
    expect(Number.isFinite(durationMs)).toBe(true);
    expect(durationMs).toBeGreaterThanOrEqual(0);
    expect(getPrimedContextWindow("cliproxy", "model-0")).toBe(128_000);

    // Measure warmed-up median thread CPU cost on fresh 500-model catalogues
    // (distinct array + signature per round so the rebuild and changed-catalog
    // maintenance run every round) without depending on wall-clock preemption.
    const warmupRows = makeLargeCatalog(500, "warmup");
    const roundRows = Array.from({ length: 5 }, (_, round) => makeLargeCatalog(500, `round-${round}`));
    const medianCpuMs = await medianThreadCpuMs(async (round) => {
      const rows = round < 0 ? warmupRows : roundRows[round];
      loadModelCatalog.mockResolvedValueOnce(rows);
      flushRouterCaches({ keepPrimedCatalog: true });
      await primeRouterCatalog({});
    });

    expect(medianCpuMs).toBeGreaterThanOrEqual(0);
    expect(medianCpuMs).toBeLessThan(REPRIME_500_MODELS_CPU_CAP_MS);
    expect(getPrimedContextWindow("cliproxy", "model-0")).toBe(128_000);
    expect(getPrimedContextWindow("anthropic", "model-499-round-4")).toBe(128_499);
  });

  it("cancels a pending scheduled re-prime on a full flushRouterCaches()", async () => {
    loadModelCatalog.mockResolvedValue([{ id: "claude-haiku-5-5", provider: "cliproxy", contextWindow: 200_000 }]);

    vi.useFakeTimers();
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
    try {
      scheduleRouterCatalogReprime({ cfg: () => ({}), debounceMs: 25, reason: "discovery" });
      flushRouterCaches();

      expect(clearTimeoutSpy).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      expect(loadModelCatalog).not.toHaveBeenCalled();
      expect(_routerInternals.reprimeRunCount).toBe(0);
      expect(_routerInternals.primedCatalog).toBeNull();
    } finally {
      clearTimeoutSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("runs one follow-up re-prime when another catalogue change arrives while a re-prime is in flight", async () => {
    const firstStarted = deferred<void>();
    const firstCatalog = deferred<unknown[]>();
    const secondStarted = deferred<void>();
    const secondCatalog = deferred<unknown[]>();

    loadModelCatalog
      .mockImplementationOnce(() => {
        firstStarted.resolve();
        return firstCatalog.promise;
      })
      .mockImplementationOnce(() => {
        secondStarted.resolve();
        return secondCatalog.promise;
      });

    scheduleRouterCatalogReprime({ cfg: () => ({}), debounceMs: 10, reason: "first" });
    await waitForEvent(firstStarted.promise, "first re-prime to start loadModelCatalog");
    expect(loadModelCatalog).toHaveBeenCalledTimes(1);

    // A second burst arrives while the first primeRouterCatalog is still running.
    scheduleRouterCatalogReprime({ cfg: () => ({}), debounceMs: 10, reason: "second-a" });
    scheduleRouterCatalogReprime({ cfg: () => ({}), debounceMs: 10, reason: "second-b" });

    firstCatalog.resolve([{ id: "claude-haiku-5-5", provider: "cliproxy", contextWindow: 200_000 }]);

    // Await the follow-up re-prime event directly rather than racing a 1 s waitFor timeout.
    await waitForEvent(secondStarted.promise, "follow-up re-prime to start loadModelCatalog");
    expect(_routerInternals.reprimeRunCount).toBe(1);
    expect(getPrimedContextWindow("cliproxy", "claude-haiku-5-5")).toBe(200_000);
    expect(loadModelCatalog).toHaveBeenCalledTimes(2);

    secondCatalog.resolve([{ id: "claude-sonnet-5-5", provider: "cliproxy", contextWindow: 200_000 }]);

    await waitForReprimeCount(2);
    expect(loadModelCatalog).toHaveBeenCalledTimes(2);
    expect(getPrimedContextWindow("cliproxy", "claude-sonnet-5-5")).toBe(200_000);
  });
});

describe("a provider connected after the catalogue was loaded", () => {
  const OLD_MODEL = "anthropic/claude-sonnet-5-6";
  const OLD_ROWS = [{ id: "claude-sonnet-5-6", provider: "anthropic", contextWindow: 200_000 }];
  const googleId = curatedAutoModelRows("google")[0]?.id ?? "";
  const GOOGLE_MODEL = `google/${googleId}`;
  const WITH_GOOGLE = [...OLD_ROWS, { id: googleId, provider: "google", contextWindow: 100_000 }];
  let scratch = "";
  /** What `loadModelCatalog` holds: the same array until the catalogue is reset. */
  let held: unknown[] = [];

  function connect(...providers: string[]): void {
    saveAuthProfileStore({
      version: 1,
      profiles: Object.fromEntries(
        providers.map((provider) => [
          `${provider}:key`,
          { type: "api_key" as const, provider, key: "sample-key" }, // secret-scan-ok: inert fixture
        ]),
      ),
    });
  }
  const autoList = () => resolveRoute({ cfg: {}, context: { agentId: "coder" } }).autoPick?.models;
  const changed = (reason: string) => scheduleRouterCatalogReprime({ cfg: () => ({}), debounceMs: 25, reason });

  beforeEach(async () => {
    setLoggerOverride({ level: "silent" });
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "router-new-provider-"));
    vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(scratch, "state"));
    fs.mkdirSync(path.join(scratch, "state"));
    setRoutingDbPathForTests(path.join(scratch, "routing.db"));
    setProvidersDbPathForTests(path.join(scratch, "providers.db"));
    held = OLD_ROWS;
    loadModelCatalog.mockReset();
    loadModelCatalog.mockImplementation(async () => held);
    resetModelCatalogCache.mockReset();
    resetModelCatalogCache.mockImplementation(() => {
      held = WITH_GOOGLE;
    });
    flushRouterCaches();
    _routerInternals.resetReprimeStatsForTests();
    connect("anthropic");
    writeRoutingTable({
      rules: [
        {
          id: "coder",
          when: [{ provider: "agent", value: "coder" }],
          use: { auto: true, models: [GOOGLE_MODEL, OLD_MODEL] },
        },
      ],
      providerOrder: ["google", "anthropic"],
    });
    await primeRouterCatalog({});
  });

  afterEach(() => {
    cancelScheduledRouterCatalogReprime();
    _routerInternals.primedCatalogForTests = null;
    flushRouterCaches();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    vi.unstubAllEnvs();
    fs.rmSync(scratch, { recursive: true, force: true });
    setLoggerOverride(null);
    resetLogger();
  });

  it("is in an Auto list at once, stops the default until its rows are in, and is asked for once", async () => {
    connect("anthropic", "google");
    changed("providers.connect");
    expect(autoList()).toEqual([GOOGLE_MODEL, OLD_MODEL]);
    expect(resolveRoute({ cfg: {}, context: {} }).source).toBe("none");

    changed("providers.confirmPlaces");
    await waitForReprimeCount(1);
    expect(resetModelCatalogCache).toHaveBeenCalledTimes(1);
    expect(getPrimedContextWindow("google", googleId)).toBe(100_000);
    expect(autoList()).toEqual([GOOGLE_MODEL, OLD_MODEL]);
    expect(resolveRoute({ cfg: {}, context: {} }).primary).toMatchObject({ provider: "google" });

    changed("providers.setAccountName");
    await waitForReprimeCount(2);
    expect(resetModelCatalogCache).toHaveBeenCalledTimes(1);
  });

  it("is in the list although a message before the change was announced marked its model as missing", async () => {
    const refused = "google/refused-by-the-provider";
    flagModelUnavailable({ modelKey: refused, reason: "model_not_found", catalogSignature: "any" });
    connect("anthropic", "google");
    expect(autoList()).toEqual([OLD_MODEL]);
    expect(readUnavailableModelKeys()).toContain(GOOGLE_MODEL);

    changed("providers.connect");
    expect(autoList()).toEqual([GOOGLE_MODEL, OLD_MODEL]);
    // Only the automatic mark goes: what the provider itself refused stays.
    expect([...readUnavailableModelKeys()]).toEqual([refused]);
  });

  it("does not stop the default while its only account is kept out of chat", async () => {
    connect("anthropic", "google");
    const store = structuredClone(loadAuthProfileStore());
    saveAuthProfileStore({ ...store, accountPlace: { "google:key": "not_routable" } });
    changed("providers.connect");
    expect(resolveRoute({ cfg: {}, context: {} }).primary).toMatchObject({ provider: "anthropic" });
  });

  it("stays in the list when its load answers no rows, and the next change asks again", async () => {
    resetModelCatalogCache.mockImplementationOnce(() => {
      held = [];
    });
    connect("anthropic", "google");
    changed("providers.connect");
    await waitForReprimeCount(1);
    expect(autoList()).toEqual([GOOGLE_MODEL, OLD_MODEL]);

    changed("discovery");
    await waitForReprimeCount(2);
    expect(resetModelCatalogCache).toHaveBeenCalledTimes(2);
    expect(getPrimedContextWindow("google", googleId)).toBe(100_000);
  });

  it("is not lost to a load that began before it was connected", async () => {
    const earlier = deferred<unknown[]>();
    loadModelCatalog.mockImplementationOnce(() => earlier.promise);
    const priming = primeRouterCatalog({});
    await vi.waitFor(() => expect(loadModelCatalog).toHaveBeenCalledTimes(2));

    connect("anthropic", "google");
    changed("providers.connect");
    earlier.resolve([...OLD_ROWS]);
    await priming;
    expect(autoList()).toEqual([GOOGLE_MODEL, OLD_MODEL]);
  });

  it("rebuilds nothing for a change that connects no provider", async () => {
    changed("providers.setAccountOrder");
    expect(autoList()).toEqual([OLD_MODEL]);
    await waitForReprimeCount(1);
    expect(resetModelCatalogCache).not.toHaveBeenCalled();
    expect(resolveRoute({ cfg: {}, context: {} }).primary).toMatchObject({ provider: "anthropic" });
  });
});
