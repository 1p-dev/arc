/**
 * A scheduled fire when every connected account was placed out of automatic
 * use: routing names no model and does not fall back to one, so the fire
 * refuses before dispatch with the card that names the fix. A pin or the job's
 * own model still runs.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { loadModelCatalogMock } = vi.hoisted(() => ({ loadModelCatalogMock: vi.fn() }));

// The catalogue is read from the network otherwise: answer with the one row the job names.
vi.mock("../../agents/model-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/model-catalog.js")>()),
  loadModelCatalog: loadModelCatalogMock,
}));

import { saveAuthProfileStore } from "../../agents/auth-profiles.js";
import { formatTerminalModelFailureForUser, noRoutableModelFailure } from "../../agents/model-fallback-failure.js";
import { setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { writeAccountPool } from "../../agents/routing/pools-store.js";
import { _routerInternals, flushRouterCaches } from "../../agents/routing/router.js";
import { setRoutingDbPathForTests } from "../../agents/routing/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";
import { resolveCronModelSelection } from "./model-selection.js";

function prime(): void {
  _routerInternals.primedCatalogForTests = {
    known: new Set(["anthropic/flag-a"]),
    capabilities: new Map(),
    contextWindows: new Map(),
    inputs: new Map(),
    firstModelByProvider: new Map([["anthropic", "flag-a"]]),
    signature: "cron-not-routable-fixture",
  };
}

beforeEach(() => {
  loadModelCatalogMock.mockReset();
  loadModelCatalogMock.mockResolvedValue([{ provider: "anthropic", id: "flag-a", name: "Flag A" }]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cron-not-routable-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
  flushRouterCaches();
  prime();
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  _routerInternals.primedCatalogForTests = null;
  flushRouterCaches();
});

function selection(overrides: Record<string, unknown> = {}) {
  const cfg = {} as PlayerOneConfig;
  return resolveCronModelSelection({
    cfg,
    cfgWithAgentDefaults: cfg,
    sessionEntry: {},
    routingContext: {},
    payload: { kind: "agentTurn", message: "digest" } as never,
    isGmailHook: false,
    ...overrides,
  });
}

describe("a cron fire with nothing routable to run on", () => {
  it("fails with the card text that names the fix, and picks no model", async () => {
    await withStateDirEnv("cron-not-routable-", async () => {
      saveAuthProfileStore({
        version: 1,
        profiles: { "anthropic:work": { type: "api_key", provider: "anthropic", key: "sk-a" } }, // secret-scan-ok
        accountPlace: { "anthropic:work": "not_routable" },
      });
      flushRouterCaches();
      prime();
      await expect(selection()).resolves.toEqual({
        ok: false,
        error: formatTerminalModelFailureForUser(noRoutableModelFailure()),
      });
    });
  });

  it("still runs on the job's own model", async () => {
    await withStateDirEnv("cron-not-routable-own-", async () => {
      saveAuthProfileStore({
        version: 1,
        profiles: { "anthropic:work": { type: "api_key", provider: "anthropic", key: "sk-a" } }, // secret-scan-ok
        accountPlace: { "anthropic:work": "not_routable" },
      });
      flushRouterCaches();
      prime();
      const result = await selection({
        payload: { kind: "agentTurn", message: "digest", model: "anthropic/flag-a" } as never,
      });
      expect(result).toMatchObject({ ok: true, provider: "anthropic", model: "flag-a" });
    });
  });

  it("names Default Pool when it is empty and the only account is in another pool", async () => {
    await withStateDirEnv("cron-empty-default-pool-", async () => {
      saveAuthProfileStore({
        version: 1,
        profiles: { "anthropic:work": { type: "api_key", provider: "anthropic", key: "sk-a" } }, // secret-scan-ok
      });
      const pool = { strategy: { kind: "inherit" as const } };
      writeAccountPool({ ...pool, id: "default", name: "Default Pool", isDefault: true, accountOrder: [] });
      writeAccountPool({ ...pool, id: "pool-2", name: "Pool #2", isDefault: false, accountOrder: ["anthropic:work"] });
      flushRouterCaches();
      prime();
      await expect(selection()).resolves.toEqual({
        ok: false,
        error: expect.stringContaining('Account pool "Default Pool" has no accounts configured for chat.'),
      });
    });
  });
});
