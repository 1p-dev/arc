import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { ensuredAuthProfileStoreLoadCount } from "../auth-profiles/store.js";
import { arrangeMaiShape, type MaiShape } from "./mai-shape.test-helpers.js";

const loadModelCatalog = vi.fn();

vi.mock("../model-catalog.runtime.js", () => ({
  loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args),
}));

const { autoModelChoices } = await import("../auto-model/candidates.js");
const { _routerInternals, autoProvidersInRoutingOrder, flushRouterCaches, primeRouterCatalog, resolveRoute } =
  await import("./router.js");

/**
 * A route resolution judges every candidate row against the accounts store: whether its account may run by itself,
 * whether a subscription serves it first, how its model bills. Each of those asked the store again, so a resolution
 * loaded it once per row, and on mai (twenty accounts, no default model) that was a clone of the secrets snapshot and
 * a parse of the file per row: routing.test at a p50 of 657 ms (whole-scan audit, row 3). One resolution now loads it
 * once, however many rows it judges.
 */

let shape: MaiShape;

beforeEach(async () => {
  setLoggerOverride({ level: "silent" });
  shape = arrangeMaiShape();
  flushRouterCaches();
  loadModelCatalog.mockReset();
  loadModelCatalog.mockResolvedValue(shape.catalog);
  await primeRouterCatalog();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  _routerInternals.primedCatalogForTests = null;
  flushRouterCaches();
  shape.cleanup();
  setLoggerOverride(null);
  resetLogger();
});

function loadsFor(work: () => unknown): number {
  const before = ensuredAuthProfileStoreLoadCount();
  work();
  return ensuredAuthProfileStoreLoadCount() - before;
}

function chainOf(route: ReturnType<typeof resolveRoute>): string[] {
  return route.primary ? [`${route.primary.provider}/${route.primary.model}`, ...route.fallbacks] : [];
}

describe("one accounts store per route resolution", () => {
  it("loads the store once with no default model, judging every connected provider's flagship", () => {
    const route = resolveRoute({ cfg: {}, context: { agentId: "main" } });
    expect(chainOf(route).length).toBeGreaterThan(1);
    flushRouterCaches();
    expect(loadsFor(() => resolveRoute({ cfg: {}, context: { agentId: "main" } }))).toBe(1);
  });

  it("loads it once for a chain of 5 rows and once for a chain of 40", () => {
    expect(shape.rows.length).toBeGreaterThanOrEqual(40);
    const loads = [5, 40].map((count) => {
      shape.writeChain(count);
      flushRouterCaches();
      return loadsFor(() => resolveRoute({ cfg: {}, context: { agentId: "main" } }));
    });
    expect(loads).toEqual([1, 1]);
  });

  it("gives the same route on a second resolution, from the same state", () => {
    shape.writeChain(40);
    flushRouterCaches();
    const first = JSON.stringify(resolveRoute({ cfg: {}, context: { agentId: "main" } }));
    flushRouterCaches();
    expect(JSON.stringify(resolveRoute({ cfg: {}, context: { agentId: "main" } }))).toBe(first);
  });

  it("parses the accounts file at most once over several resolutions once it has settled", () => {
    shape.writeChain(40);
    // The file was written a moment ago; a stamp is trusted only once the file has been still for a second.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 5_000);
    const reads = vi.spyOn(fs, "readFileSync");
    for (let index = 0; index < 3; index += 1) {
      flushRouterCaches();
      resolveRoute({ cfg: {}, context: { agentId: "main" } });
    }
    const authReads = reads.mock.calls.filter(([file]) => String(file) === shape.authPath);
    expect(authReads.length).toBeLessThanOrEqual(1);
  });

  it("loads it once for Auto's whole list, one row per curated model of every connected provider", () => {
    const { providers, routable } = autoProvidersInRoutingOrder({});
    expect(providers.length).toBeGreaterThan(3);
    const loads = loadsFor(() =>
      autoModelChoices({ providers, routable, ignored: new Set(), kindOf: () => undefined }),
    );
    expect(loads).toBe(1);
  });

  it("asks the store a fixed number of times for Auto's judge used outside any scope, whatever the rows", () => {
    // The judge reads lazily after its scope closed: the account facts, the per-model billing and the kept-out
    // providers once each at most, never once per row.
    const { routable } = autoProvidersInRoutingOrder({});
    const loads = loadsFor(() => shape.rows.forEach((ref) => routable(splitRef(ref))));
    expect(shape.rows.length).toBeGreaterThanOrEqual(40);
    expect(loads).toBeGreaterThanOrEqual(1);
    expect(loads).toBeLessThanOrEqual(3);
  });
});

function splitRef(ref: string): { provider: string; model: string } {
  const slash = ref.indexOf("/");
  return { provider: ref.slice(0, slash), model: ref.slice(slash + 1) };
}
