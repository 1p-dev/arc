import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { setProvidersDbPathForTests } from "../providers/store.js";
import { setRoutingDbPathForTests } from "./store.js";

const loadModelCatalog = vi.fn();

vi.mock("../model-catalog.runtime.js", () => ({
  loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args),
}));

const {
  _routerInternals,
  cancelScheduledRouterCatalogReprime,
  flushRouterCaches,
  getPrimedContextWindow,
  primeRouterCatalog,
  scheduleRouterCatalogReprime,
} = await import("./router.js");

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

    let resolveNextCatalog!: (rows: unknown[]) => void;
    const nextCatalogPromise = new Promise<unknown[]>((resolve) => {
      resolveNextCatalog = resolve;
    });
    loadModelCatalog.mockReturnValue(nextCatalogPromise);

    // Burst of 10 rapid catalog changes (e.g. connect + discovery + confirmPlaces).
    for (let i = 0; i < 10; i += 1) {
      scheduleRouterCatalogReprime({ cfg: () => ({}), debounceMs: 25, reason: `burst-${i}` });
    }

    // Wait for the debounce + setImmediate to start loadModelCatalog.
    await vi.waitFor(() => expect(loadModelCatalog).toHaveBeenCalledTimes(2));

    // While the async re-prime is in flight, the previous primedCatalog MUST remain live.
    expect(_routerInternals.primedCatalog).not.toBeNull();
    expect(getPrimedContextWindow("anthropic", "claude-sonnet-5-5")).toBe(200_000);

    // Finish loading the refreshed catalogue containing newly discovered router models.
    resolveNextCatalog([...initialRows, { id: "claude-haiku-5-5", provider: "cliproxy", contextWindow: 200_000 }]);

    await vi.waitFor(() => expect(_routerInternals.reprimeRunCount).toBe(1));
    expect(loadModelCatalog).toHaveBeenCalledTimes(2);
    expect(getPrimedContextWindow("cliproxy", "claude-haiku-5-5")).toBe(200_000);
    expect(typeof _routerInternals.lastReprimeDurationMs).toBe("number");
  });

  it("measures re-prime cost on a realistic 500-model catalogue without nulling the old prime", async () => {
    const largeRows = Array.from({ length: 500 }, (_, i) => ({
      id: `model-${i}`,
      provider: i % 2 === 0 ? "cliproxy" : "anthropic",
      contextWindow: 128_000 + i,
      recommended: i === 0,
    }));
    loadModelCatalog.mockResolvedValue(largeRows);

    scheduleRouterCatalogReprime({ cfg: () => ({}), debounceMs: 5, reason: "discovery" });
    await vi.waitFor(() => expect(_routerInternals.reprimeRunCount).toBe(1));

    const durationMs = _routerInternals.lastReprimeDurationMs ?? -1;
    expect(durationMs).toBeGreaterThanOrEqual(0);
    expect(durationMs).toBeLessThan(1_000);
    expect(getPrimedContextWindow("cliproxy", "model-0")).toBe(128_000);
    console.log(`[T-1212-REPRIME-MEASURE] 500-row catalogue re-prime durationMs=${durationMs}`);
  });

  it("cancels a pending scheduled re-prime on a full flushRouterCaches()", async () => {
    loadModelCatalog.mockResolvedValue([{ id: "claude-haiku-5-5", provider: "cliproxy", contextWindow: 200_000 }]);

    scheduleRouterCatalogReprime({ cfg: () => ({}), debounceMs: 25, reason: "discovery" });
    flushRouterCaches();

    await new Promise((resolve) => setTimeout(resolve, 75));
    expect(loadModelCatalog).not.toHaveBeenCalled();
    expect(_routerInternals.reprimeRunCount).toBe(0);
    expect(_routerInternals.primedCatalog).toBeNull();
  });

  it("runs one follow-up re-prime when another catalogue change arrives while a re-prime is in flight", async () => {
    let resolveFirst!: (rows: unknown[]) => void;
    const firstPromise = new Promise<unknown[]>((resolve) => {
      resolveFirst = resolve;
    });
    loadModelCatalog
      .mockReturnValueOnce(firstPromise)
      .mockResolvedValueOnce([{ id: "claude-sonnet-5-5", provider: "cliproxy", contextWindow: 200_000 }]);

    scheduleRouterCatalogReprime({ cfg: () => ({}), debounceMs: 10, reason: "first" });
    await vi.waitFor(() => expect(loadModelCatalog).toHaveBeenCalledTimes(1));

    // A second burst arrives while the first primeRouterCatalog is still running.
    scheduleRouterCatalogReprime({ cfg: () => ({}), debounceMs: 10, reason: "second-a" });
    scheduleRouterCatalogReprime({ cfg: () => ({}), debounceMs: 10, reason: "second-b" });

    resolveFirst([{ id: "claude-haiku-5-5", provider: "cliproxy", contextWindow: 200_000 }]);

    await vi.waitFor(() => expect(_routerInternals.reprimeRunCount).toBe(2));
    expect(loadModelCatalog).toHaveBeenCalledTimes(2);
    expect(getPrimedContextWindow("cliproxy", "claude-sonnet-5-5")).toBe(200_000);
  });
});
