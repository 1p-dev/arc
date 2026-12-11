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

const { _routerInternals, flushRouterCaches, getPrimedContextWindow, primeRouterCatalog } = await import("./router.js");

/**
 * A catalogue whose rows count how often a prime reads them, so a test can tell one map build from many. Every open
 * UI's routing.test primes, and after a catalogue reset they all arrive at once: on mai that was about 25 full
 * rebuilds of the router's maps for one discovery refresh (T-1207).
 */
function countedCatalogue(size: number): { rows: unknown[]; reads: () => number } {
  let reads = 0;
  const rows = Array.from({ length: size }, (_, i) => {
    const row = { id: `model-${i}`, contextWindow: 1_000 + i };
    return Object.defineProperty(row, "provider", {
      enumerable: true,
      get() {
        reads += 1;
        return "custom";
      },
    });
  });
  return { rows, reads: () => reads };
}

describe("primeRouterCatalog builds once per catalogue", () => {
  let scratch = "";

  beforeEach(() => {
    setLoggerOverride({ level: "silent" });
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "router-prime-once-"));
    setRoutingDbPathForTests(path.join(scratch, "routing.db"));
    setProvidersDbPathForTests(path.join(scratch, "providers.db"));
    loadModelCatalog.mockReset();
    flushRouterCaches();
  });

  afterEach(() => {
    _routerInternals.primedCatalogForTests = null;
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    fs.rmSync(scratch, { recursive: true, force: true });
    setLoggerOverride(null);
    resetLogger();
  });

  it("builds the maps once for concurrent and repeated primes of the same catalogue", async () => {
    const catalogue = countedCatalogue(50);
    // loadModelCatalog memoises: the same array until the catalogue is reset.
    loadModelCatalog.mockResolvedValue(catalogue.rows);

    await primeRouterCatalog();
    const oneBuild = catalogue.reads();
    expect(oneBuild).toBeGreaterThan(0);

    await Promise.all(Array.from({ length: 25 }, () => primeRouterCatalog()));
    await primeRouterCatalog();

    expect(catalogue.reads()).toBe(oneBuild);
    expect(getPrimedContextWindow("custom", "model-7")).toBe(1_007);
  });

  it("concurrent first primes of one catalogue build once between them", async () => {
    const catalogue = countedCatalogue(50);
    loadModelCatalog.mockResolvedValue(catalogue.rows);

    await Promise.all(Array.from({ length: 25 }, () => primeRouterCatalog()));
    const afterStorm = catalogue.reads();

    flushRouterCaches();
    await primeRouterCatalog();

    // The flush forced exactly one more build, the same size as the storm's whole cost.
    expect(catalogue.reads()).toBe(afterStorm * 2);
  });

  it("rebuilds when the catalogue is a new one, and after a router flush", async () => {
    const first = countedCatalogue(10);
    loadModelCatalog.mockResolvedValue(first.rows);
    await primeRouterCatalog();
    const firstBuild = first.reads();

    // A catalogue reset hands back a new array: its rows are primed.
    const second = countedCatalogue(10);
    second.rows.push({ id: "added", provider: "custom", contextWindow: 9_999 });
    loadModelCatalog.mockResolvedValue(second.rows);
    await primeRouterCatalog();
    expect(second.reads()).toBeGreaterThan(0);
    expect(getPrimedContextWindow("custom", "added")).toBe(9_999);

    // A flush drops the prime, so the same array is primed again.
    loadModelCatalog.mockResolvedValue(first.rows);
    await primeRouterCatalog();
    expect(first.reads()).toBe(firstBuild * 2);
    flushRouterCaches();
    await primeRouterCatalog();
    expect(first.reads()).toBe(firstBuild * 3);
  });
});
