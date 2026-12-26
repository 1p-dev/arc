import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import { setProviderExtensionInstalledResolver } from "../../canon/provider-extension-installed.js";
import { toModelEntry } from "../../catalog/curated-models.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { recheckAuthSingleStoreEnabled } from "../auth-profiles/paths.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  replaceRuntimeAuthProfileStoreSnapshots,
  saveAuthProfileStore,
} from "../auth-profiles/store.js";
import type { AuthProfileStore, VirtualAccountCredential } from "../auth-profiles/types.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import { DEFAULT_ACCOUNT_POOL_ID, DEFAULT_ACCOUNT_POOL_NAME, writeAccountPool } from "./pools-store.js";
import { readRoutingTable, setRoutingDbPathForTests, writeRoutingTable } from "./store.js";
import { commitRoutingTable } from "./table-commit.js";

const loadModelCatalog = vi.fn();

vi.mock("../model-catalog.runtime.js", () => ({
  loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args),
}));

const { _routerInternals, flushRouterCaches, primeRouterCatalog, resolveRoute } = await import("./router.js");
const { runWithModelFallback } = await import("../model-fallback.js");

/**
 * What a default order naming a model on a router's own provider (`cliproxy/<model>`) resolves to, before and after an
 * account behind that router is synced. The catalogue is the shipped one, so the automatic default is Arc's own pick,
 * and the entry names another model than that pick, so the two can be told apart.
 */

const CONNECTION = "cliproxy:default";
const COPY = "anthropic:via:cliproxy:a1";
const RECOMMENDED = realCatalogue.recommended("anthropic");
const WRITTEN = realCatalogue.where(
  "Anthropic's sonnet-tier row",
  (row) => row.provider === "anthropic" && row.harnessNames?.claude === "sonnet",
);
const NEXT = realCatalogue.where(
  "Anthropic's haiku-tier row",
  (row) => row.provider === "anthropic" && row.harnessNames?.claude === "haiku",
);
const ROUTER_ENTRY = `cliproxy/${WRITTEN.id}`;

let dir = "";

function syncedCopy(): VirtualAccountCredential {
  return {
    type: "api_key",
    provider: "anthropic",
    key: "router-client-key", // secret-scan-ok: inert unit fixture
    accountKind: "subscription",
    servedModels: [RECOMMENDED.id, WRITTEN.id, NEXT.id],
    servedKinds: ["chat"],
    display: { plan: "max", status: "active" },
    via: { adapter: "cliproxy", connectionProfileId: CONNECTION, prefix: "a1", ref: "ref-a1", label: "CLIProxyAPI" },
  };
}

/**
 * The accounts and the Default Pool as they stand with the router connected, and once its account is synced. A pool
 * that listed the connection before the sync may list it still (`connectionListed`), and the operator may have turned
 * the connection back on for chat (`connectionOn`).
 */
function arrange(params: {
  synced: boolean;
  models: string[];
  connectionListed?: boolean;
  connectionOn?: boolean;
  /** An install that has no account pools. */
  withoutPools?: boolean;
}): void {
  const accounts: AuthProfileStore = {
    version: 1,
    profiles: {
      [CONNECTION]: { type: "api_key", provider: "cliproxy", key: "router-client-key" }, // secret-scan-ok: inert unit fixture
      ...(params.synced ? { [COPY]: syncedCopy() } : {}),
    },
    accountPlace: params.synced
      ? { [CONNECTION]: params.connectionOn ? "routable" : "not_routable", [COPY]: "routable" }
      : { [CONNECTION]: "routable" },
  };
  saveAuthProfileStore(accounts);
  replaceRuntimeAuthProfileStoreSnapshots([{ store: accounts }]);
  if (!params.withoutPools) {
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: params.synced ? [...(params.connectionListed ? [CONNECTION] : []), COPY] : [CONNECTION],
      strategy: { kind: "inherit" },
    });
  }
  writeRoutingTable({ default: { models: params.models } });
  // The catalogue `prime` loaded stays: the automatic default and the checks of a written model read it.
  flushRouterCaches({ keepPrimedCatalog: true });
}

async function prime(options: { routerRows: boolean }): Promise<void> {
  const shipped = realCatalogue.all().map((handle) => toModelEntry(handle.row));
  const routerRows = [WRITTEN, NEXT].map((handle) => ({ ...toModelEntry(handle.row), provider: "cliproxy" }));
  loadModelCatalog.mockResolvedValue(options.routerRows ? [...shipped, ...routerRows] : shipped);
  await primeRouterCatalog();
}

function routeOf() {
  const route = resolveRoute({ cfg: {}, context: { agentId: "main" } });
  return {
    source: route.source,
    primary: route.primary ? `${route.primary.provider}/${route.primary.model}` : undefined,
    account: route.source === "none" ? undefined : route.primaryProfileId,
    dropped: route.dropped ?? [],
  };
}

/** The models a turn on the route asks, in order, up to the first that answers. No provider is called. */
async function modelsAskedOnTheRoute(): Promise<string[]> {
  const route = resolveRoute({ cfg: {}, context: { agentId: "main" } });
  if (!route.primary) {
    return [];
  }
  const asked: string[] = [];
  await runWithModelFallback({
    cfg: {},
    provider: route.primary.provider,
    model: route.primary.model,
    fallbacksOverride: route.fallbacks,
    ...(route.poolId ? { poolId: route.poolId } : {}),
    run: async (provider, model) => {
      asked.push(`${provider}/${model}`);
      return "answered";
    },
  });
  return asked;
}

beforeEach(() => {
  setLoggerOverride({ level: "silent" });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-connection-default-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", dir);
  vi.stubEnv("PLAYER_ONE_AGENT_DIR", dir);
  vi.stubEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "0");
  recheckAuthSingleStoreEnabled();
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  setProviderExtensionInstalledResolver(undefined);
  clearRuntimeAuthProfileStoreSnapshots();
  clearVirtualAccountAdaptersForTests();
  registerVirtualAccountAdapter({
    id: "cliproxy",
    listAccounts: async () => [],
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: () => null,
    fetchAccountUsage: async () => ({ provider: "anthropic", displayName: "Anthropic", windows: [] }),
    classifyError: () => ({
      kind: "upstream_error",
      retryable: false,
      reason: "test",
      trace: { connectionProfileId: CONNECTION, status: 500 },
    }),
    connectionHealth: () => ({ healthy: true }),
  });
  upsertProvider({ id: "cliproxy", type: "cliproxy", enabled: true, discovery: false }, "operator");
  loadModelCatalog.mockReset();
  flushRouterCaches();
});

afterEach(() => {
  _routerInternals.primedCatalogForTests = null;
  flushRouterCaches();
  clearVirtualAccountAdaptersForTests();
  clearRuntimeAuthProfileStoreSnapshots();
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  vi.unstubAllEnvs();
  recheckAuthSingleStoreEnabled();
  setLoggerOverride(null);
  resetLogger();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a default order that names a model on a router's own provider", () => {
  it("leads the route while the router has no synced account", async () => {
    await prime({ routerRows: true });
    arrange({ synced: false, models: [ROUTER_ENTRY] });
    expect(routeOf()).toMatchObject({ source: "default", primary: ROUTER_ENTRY });
  });

  it.each([
    { rows: "lists the router's own rows", routerRows: true },
    { rows: "lists none of the router's own rows", routerRows: false },
  ])(
    "resolves to the automatic default once an account is synced and nothing follows it, when the catalogue $rows",
    async ({ routerRows }) => {
      await prime({ routerRows });
      arrange({ synced: true, models: [ROUTER_ENTRY] });
      const route = routeOf();
      expect(route).toMatchObject({ source: "platform", primary: RECOMMENDED.ref });
      expect(route.dropped).toContainEqual({ ref: ROUTER_ENTRY, reason: "router_name", wasPrimary: true });
    },
  );

  it("resolves to the next model of the order once an account is synced", async () => {
    await prime({ routerRows: true });
    arrange({ synced: true, models: [ROUTER_ENTRY, NEXT.ref] });
    const route = routeOf();
    expect(route).toMatchObject({ source: "default", primary: NEXT.ref });
    expect(route.dropped).toContainEqual({ ref: ROUTER_ENTRY, reason: "router_name", wasPrimary: true });
  });

  it("is skipped for naming the router also while the pool still lists the router's connection", async () => {
    await prime({ routerRows: true });
    arrange({ synced: true, models: [ROUTER_ENTRY, NEXT.ref], connectionListed: true });
    const route = routeOf();
    expect(route).toMatchObject({ source: "default", primary: NEXT.ref });
    expect(route.dropped).toContainEqual({ ref: ROUTER_ENTRY, reason: "router_name", wasPrimary: true });
  });

  it("leads the route while the pool lists the router's connection and the operator turned it back on", async () => {
    await prime({ routerRows: true });
    arrange({ synced: true, models: [ROUTER_ENTRY, NEXT.ref], connectionListed: true, connectionOn: true });
    expect(routeOf()).toMatchObject({ source: "default", primary: ROUTER_ENTRY });
  });

  it("is not asked in a turn while a pool lists the connection and the operator turned it back on", async () => {
    await prime({ routerRows: true });
    arrange({ synced: true, models: [ROUTER_ENTRY, NEXT.ref], connectionListed: true, connectionOn: true });
    expect(await modelsAskedOnTheRoute()).toEqual([NEXT.ref]);
  });

  it("is asked first in a turn while the router has no synced account", async () => {
    await prime({ routerRows: true });
    arrange({ synced: false, models: [ROUTER_ENTRY, NEXT.ref] });
    expect(await modelsAskedOnTheRoute()).toEqual([ROUTER_ENTRY]);
  });

  it("is asked first in a turn without account pools while the operator has the connection on", async () => {
    await prime({ routerRows: true });
    arrange({ synced: true, models: [ROUTER_ENTRY, NEXT.ref], connectionOn: true, withoutPools: true });
    expect(await modelsAskedOnTheRoute()).toEqual([ROUTER_ENTRY]);
  });

  it("leads the route when the entry names the synced account instead", async () => {
    await prime({ routerRows: true });
    arrange({ synced: true, models: [`${WRITTEN.ref}@${COPY}`, NEXT.ref] });
    expect(routeOf()).toMatchObject({ source: "default", primary: WRITTEN.ref, account: COPY });
  });
});

describe("saving an order that names a model on a router's own provider", () => {
  const save = (models: string[]) => commitRoutingTable({ default: { models } });

  it.each([
    { when: "with account pools", pools: {} },
    {
      when: "while a pool lists the connection and it is on for chat",
      pools: { connectionListed: true, connectionOn: true },
    },
    { when: "without account pools while the connection is off for chat", pools: { withoutPools: true } },
  ])("is refused once an account is synced, $when", async ({ pools }) => {
    await prime({ routerRows: true });
    arrange({ synced: true, models: [NEXT.ref], ...pools });
    const saved = save([ROUTER_ENTRY, NEXT.ref]);
    expect(saved).toMatchObject({
      ok: false,
      reason: "introduces-errors",
      introduced: [{ code: "router_name_in_chain", message: expect.stringContaining(ROUTER_ENTRY) }],
    });
    expect(saved).toMatchObject({
      introduced: [{ message: expect.stringContaining("Choose the model on one of the router's accounts") }],
    });
    expect(readRoutingTable().default).toEqual({ models: [NEXT.ref] });
    // What is refused is what no turn asks.
    writeRoutingTable({ default: { models: [ROUTER_ENTRY, NEXT.ref] } });
    expect(await modelsAskedOnTheRoute()).toEqual([NEXT.ref]);
  });

  it.each([
    { when: "while the router has no synced account", state: { synced: false } },
    {
      when: "without account pools while the connection is on",
      state: { synced: true, connectionOn: true, withoutPools: true },
    },
  ])("is saved $when", async ({ state }) => {
    await prime({ routerRows: true });
    arrange({ models: [NEXT.ref], ...state });
    expect(save([ROUTER_ENTRY, NEXT.ref]).ok).toBe(true);
  });

  it("is saved while a router with no synced account is turned off for a time", async () => {
    await prime({ routerRows: true });
    arrange({ synced: false, models: [NEXT.ref] });
    const accounts: AuthProfileStore = {
      version: 1,
      profiles: { [CONNECTION]: { type: "api_key", provider: "cliproxy", key: "router-client-key" } }, // secret-scan-ok: inert unit fixture
      accountPlace: { [CONNECTION]: "routable" },
      operatorDisabled: { [CONNECTION]: { setAt: Date.now(), until: Date.now() + 3_600_000 } },
    };
    saveAuthProfileStore(accounts);
    replaceRuntimeAuthProfileStoreSnapshots([{ store: accounts }]);
    expect(save([ROUTER_ENTRY, NEXT.ref]).ok).toBe(true);
  });

  it("is saved when the entry names the synced account", async () => {
    await prime({ routerRows: true });
    arrange({ synced: true, models: [NEXT.ref] });
    expect(save([`${WRITTEN.ref}@${COPY}`, NEXT.ref]).ok).toBe(true);
  });

  it("leaves a table that already holds one open to other changes", async () => {
    await prime({ routerRows: true });
    arrange({ synced: true, models: [ROUTER_ENTRY, NEXT.ref] });
    expect(commitRoutingTable({ default: { models: [ROUTER_ENTRY, NEXT.ref] }, providerOrder: ["anthropic"] }).ok).toBe(
      true,
    );
    const rule = { id: "r1", when: [{ provider: "agent", value: "nova" }], use: { models: [ROUTER_ENTRY] } };
    expect(commitRoutingTable({ default: { models: [ROUTER_ENTRY, NEXT.ref] }, rules: [rule] })).toMatchObject({
      ok: false,
      introduced: [{ code: "router_name_in_chain", ruleId: "r1" }],
    });
    expect(save([NEXT.ref]).ok).toBe(true);
  });
});
