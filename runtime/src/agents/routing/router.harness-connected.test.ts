import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { TEST_HARNESS_PROVIDER_ID } from "../test-harness/catalog.js";
import { resetModelFallbackFixture, seedRoutingDefaultChain } from "../test-helpers/model-fallback-config-fixture.js";
import { _routerInternals, flushRouterCaches, resolveRoute } from "./router.js";
import { setModelSwitch } from "./store.js";

/**
 * The harness serves from loopback with a runtime-supplied inert credential, so
 * it has no config row, no providers-store row and no auth profile. The
 * connected-provider filter reads exactly those three signals, so before this
 * exemption every harness model was dropped from a resolved chain as "provider
 * not connected" -- which made the harness unusable for the fallback-chain
 * behaviour it exists to test. Found while trying to verify old tracker #242 on
 * the development runtime: the chain collapsed to the platform default and the
 * candidate under test was never reached.
 */
const HARNESS_PRIMARY = `${TEST_HARNESS_PROVIDER_ID}/chat-128k-vision`;
const HARNESS_FALLBACK = `${TEST_HARNESS_PROVIDER_ID}/chat-128k`;

function primeHarnessCatalog() {
  _routerInternals.primedCatalogForTests = {
    known: new Set([HARNESS_PRIMARY, HARNESS_FALLBACK]),
    capabilities: new Map(),
    contextWindows: new Map(),
    inputs: new Map([
      [HARNESS_PRIMARY, ["text", "image"]],
      [HARNESS_FALLBACK, ["text"]],
    ]),
    firstModelByProvider: new Map(),
    signature: "harness-connected-fixture",
  };
}

/** A connected provider elsewhere, so the filter is ON rather than failing open. */
const CFG = {} as unknown as PlayerOneConfig;

describe("connected-provider filter and the test harness", () => {
  beforeEach(() => {
    setLoggerOverride({ level: "silent" });
    seedRoutingDefaultChain([HARNESS_PRIMARY, HARNESS_FALLBACK]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-harness-connected-"));
    setProvidersDbPathForTests(path.join(dir, "providers.db"));
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    primeHarnessCatalog();
  });

  afterEach(() => {
    delete process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER;
    setProvidersDbPathForTests(null);
    resetModelFallbackFixture();
    _routerInternals.primedCatalogForTests = null;
    setLoggerOverride(null);
    resetLogger();
  });

  it("keeps a harness chain intact when the harness is enabled", () => {
    process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER = "1";
    // The harness is never used by itself (canon/fixture-providers.ts); the operator turns its models on one by one.
    setModelSwitch("chat", HARNESS_PRIMARY, "always");
    setModelSwitch("chat", HARNESS_FALLBACK, "always");
    flushRouterCaches();

    const route = resolveRoute({ cfg: CFG, context: { agentId: "harness-probe" } });

    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(HARNESS_PRIMARY);
    expect(route.fallbacks).toContain(HARNESS_FALLBACK);
  });

  it("still drops the harness when the gate is off", () => {
    // The exemption is the gate, not the provider id: an instance that never
    // enabled the harness must not be routed at a server that is not running.
    delete process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER;

    const route = resolveRoute({ cfg: CFG, context: { agentId: "harness-probe" } });

    expect(route.fallbacks).not.toContain(HARNESS_FALLBACK);
    expect(`${route.primary?.provider}/${route.primary?.model}`).not.toBe(HARNESS_PRIMARY);
  });
});
