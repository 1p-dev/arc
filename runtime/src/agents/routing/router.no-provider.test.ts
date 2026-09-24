import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixtureModel } from "../../../test/helpers/models.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { resolveConfiguredModelRef } from "../model-selection.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { _routerInternals, flushRouterCaches, resolveRoute } from "./router.js";
import { setRoutingDbPathForTests, writeRoutingTable } from "./store.js";

/**
 * There is no default model written in code. With nothing pinned or routed,
 * the route is the connected providers' recommended rows; with no provider
 * connected it names no model at all (`source: "none"`), and the caller
 * refuses a turn or shows provider setup. Fixture models throughout, so no
 * real model is named.
 */

const FLAGSHIP = fixtureModel("api-flagship");

function freshStores(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-no-provider-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  flushRouterCaches();
}

function primeCatalog(): void {
  _routerInternals.primedCatalogForTests = {
    known: new Set([FLAGSHIP.ref]),
    capabilities: new Map(),
    contextWindows: new Map(),
    inputs: new Map(),
    // The implicit chain leads each connected provider with its flagship.
    firstModelByProvider: new Map([[FLAGSHIP.provider, FLAGSHIP.id]]),
    signature: "no-provider-fixture",
  };
}

describe("a route with nothing connected", () => {
  beforeEach(() => {
    setLoggerOverride({ level: "silent" });
    freshStores();
    primeCatalog();
  });

  afterEach(() => {
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    _routerInternals.primedCatalogForTests = null;
    flushRouterCaches();
    setLoggerOverride(null);
    resetLogger();
  });

  it("names no model when nothing routes and no provider is connected", () => {
    const route = resolveRoute({ cfg: {}, context: {} });

    expect(route.source).toBe("none");
    expect(route.primary).toBeUndefined();
    expect(route.fallbacks).toEqual([]);
    expect(resolveConfiguredModelRef({ cfg: {} })).toBeUndefined();
  });

  it("leads with the connected provider's recommended row", () => {
    upsertProvider({ id: FLAGSHIP.provider, type: FLAGSHIP.provider, enabled: true, discovery: false }, "operator");
    flushRouterCaches();
    primeCatalog();

    const route = resolveRoute({ cfg: {}, context: {} });

    expect(route.source).toBe("platform");
    expect(route.primary).toEqual({ provider: FLAGSHIP.provider, model: FLAGSHIP.id });
  });

  it("keeps a configured chain's collapse visible on the route with no model", () => {
    // The default chain names a model on a provider nobody connected; the one
    // connected provider has no model to lead with. The chain collapses, the
    // implicit chain is empty, and the drop is still reported.
    const other = fixtureModel("plan-default");
    upsertProvider({ id: other.provider, type: other.provider, enabled: true, discovery: false }, "operator");
    writeRoutingTable({ default: { models: [FLAGSHIP.ref] } });
    flushRouterCaches();
    primeCatalog();

    const route = resolveRoute({ cfg: {}, context: {} });

    expect(route.source).toBe("none");
    expect(route.primary).toBeUndefined();
    expect(route.dropped?.map((entry) => entry.ref)).toContain(FLAGSHIP.ref);
  });
});
