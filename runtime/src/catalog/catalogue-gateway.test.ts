import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ order: [] as string[] }));

vi.mock("../agents/model-provider-cache.js", () => ({
  flushModelProviderCaches: vi.fn(() => {
    calls.order.push("flushModelProviderCaches");
    return { cleared: ["model-catalog"], failed: [] };
  }),
}));
vi.mock("../agents/routing/router.js", () => ({
  flushRouterCaches: vi.fn(() => calls.order.push("flushRouterCaches")),
  primeRouterCatalog: vi.fn(async () => {
    calls.order.push("primeRouterCatalog");
  }),
}));
vi.mock("../config/config.js", () => ({ loadConfig: vi.fn(() => ({})) }));
vi.mock("./model-routing-check.js", () => ({
  checkAndFixModelRouting: vi.fn(async () => {
    calls.order.push("checkAndFixModelRouting");
    return { scanned: true, edits: [] };
  }),
}));

const { reloadAfterModelCatalogueChange } = await import("./catalogue-gateway.js");

const log = { info: vi.fn(), warn: vi.fn() };

beforeEach(() => {
  calls.order = [];
  log.warn.mockClear();
});

describe("the reload after a catalogue change", () => {
  it("runs the model-cache flush, the router re-prime and the config pin repair, each once per event", async () => {
    reloadAfterModelCatalogueChange({ revision: 101, previousRevision: 100, providers: ["a", "b", "c"] }, log);
    await vi.waitFor(() => expect(calls.order).toContain("checkAndFixModelRouting"));
    // Three providers changed, but none of these can scope to a provider: one reload, not three.
    expect(calls.order).toEqual([
      "flushModelProviderCaches",
      "flushRouterCaches",
      "primeRouterCatalog",
      "checkAndFixModelRouting",
    ]);
    expect(log.warn).not.toHaveBeenCalled();
  });
});
