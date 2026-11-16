import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ order: [] as string[] }));

// Partial mocks: each module keeps every real export and only the functions
// the reload calls are stubbed, so a sibling sharing the fork (the unit lane
// runs --isolate=false) never finds an export missing.
vi.mock("../agents/model-provider-cache.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/model-provider-cache.js")>()),
  flushModelProviderCaches: vi.fn(() => {
    calls.order.push("flushModelProviderCaches");
    return { cleared: ["model-catalog"], failed: [] };
  }),
}));
vi.mock("../agents/routing/router.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/routing/router.js")>()),
  flushRouterCaches: vi.fn(() => calls.order.push("flushRouterCaches")),
  primeRouterCatalog: vi.fn(async () => {
    calls.order.push("primeRouterCatalog");
  }),
}));
vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: vi.fn(() => ({})),
}));
vi.mock("./model-routing-check.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-routing-check.js")>()),
  checkAndFixModelRouting: vi.fn(async () => {
    calls.order.push("checkAndFixModelRouting");
    return { scanned: true, edits: [] };
  }),
}));

vi.mock("../gateway/new-models-notice.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/new-models-notice.js")>()),
  runNewModelsCheck: vi.fn(async () => {
    calls.order.push("runNewModelsCheck");
  }),
}));

const { reloadAfterModelCatalogueChange } = await import("./catalogue-gateway.js");

const log = { info: vi.fn(), warn: vi.fn() };

beforeEach(() => {
  calls.order = [];
  log.warn.mockClear();
});

describe("the reload after a catalogue change", () => {
  it("runs the model-cache flush, the router re-prime, the config pin repair and the new-models check, each once per event", async () => {
    reloadAfterModelCatalogueChange({ revision: 101, previousRevision: 100, providers: ["a", "b", "c"] }, log);
    await vi.waitFor(() => expect(calls.order).toContain("runNewModelsCheck"));
    // Three providers changed, but none of these can scope to a provider: one reload, not three.
    expect(calls.order).toEqual([
      "flushModelProviderCaches",
      "flushRouterCaches",
      "primeRouterCatalog",
      "checkAndFixModelRouting",
      "runNewModelsCheck",
    ]);
    expect(log.warn).not.toHaveBeenCalled();
  });
});
