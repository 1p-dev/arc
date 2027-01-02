/**
 * A hot reload after an account or model change rebuilds the model catalogue in the background. The router keeps the
 * one it had until the new one is loaded, so a turn that arrives meanwhile still finds the automatic default. The
 * router is real; the catalogue it loads is stood in for.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { loadModelCatalog, previousDebounce } = vi.hoisted(() => {
  const previous = process.env.PLAYER_ONE_CATALOG_RESET_DEBOUNCE_MS;
  // Read once, when the reload handlers are imported.
  process.env.PLAYER_ONE_CATALOG_RESET_DEBOUNCE_MS = "0";
  return { loadModelCatalog: vi.fn(), previousDebounce: previous };
});

vi.mock("../agents/model-catalog.runtime.js", () => ({
  loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args),
}));
vi.mock("../agents/model-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/model-catalog.js")>()),
  resetModelCatalogCache: vi.fn(),
}));
vi.mock("../agents/model-provider-cache.js", () => ({
  flushModelProviderCaches: vi.fn(() => ({ cleared: [], failed: [] })),
}));
vi.mock("../infra/resource-safe-mode.js", () => ({ updateSafeModeConfig: vi.fn() }));
vi.mock("../config/commands.js", () => ({ isRestartEnabled: () => true }));
vi.mock("../hooks/gmail-watcher-lifecycle.js", () => ({ startGmailWatcherWithLogs: vi.fn(async () => {}) }));
vi.mock("../hooks/gmail-watcher.js", () => ({ stopGmailWatcher: vi.fn(async () => {}) }));
vi.mock("../infra/outbound/target-resolver.js", () => ({ resetDirectoryCache: vi.fn() }));
vi.mock("./hooks.js", () => ({ resolveHooksConfig: () => ({}) }));
vi.mock("./server-browser.js", () => ({ startBrowserControlServerIfEnabled: vi.fn(async () => null) }));
vi.mock("./server-cron.js", () => ({
  buildGatewayCronService: () => ({ cron: { start: async () => {}, stop: () => {} } }),
}));
vi.mock("./server-lanes.js", () => ({ applyGatewayLaneConcurrency: vi.fn() }));
vi.mock("./server/hooks.js", () => ({ resolveHookClientIpConfig: () => ({}) }));
vi.mock("./server/instance-overview-events.js", () => ({ notifyInstanceOverviewChanged: vi.fn() }));
vi.mock("./webhook-endpoint-sync.js", () => ({ reconcileWebhookEndpointsFromConfig: vi.fn() }));

import { saveAuthProfileStore } from "../agents/auth-profiles.js";
import { setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import {
  _routerInternals,
  cancelScheduledRouterCatalogReprime,
  flushRouterCaches,
  getPrimedContextWindow,
  primeRouterCatalog,
  resolveProviderFlagships,
  resolveRoute,
} from "../agents/routing/router.js";
import { setRoutingDbPathForTests, writeRoutingTable } from "../agents/routing/store.js";
import { curatedAutoModelRows } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { GatewayReloadPlan } from "./config-reload.js";
import { createGatewayReloadHandlers } from "./server-reload-handlers.js";

const OLD_ROWS = [{ id: "claude-sonnet-5-6", provider: "anthropic", contextWindow: 200_000 }];
const NEW_ROWS = [...OLD_ROWS, { id: "claude-haiku-5-5", provider: "anthropic", contextWindow: 100_000 }];

function hotPlan(change: Partial<Pick<GatewayReloadPlan, "flushModelProviderCaches" | "resetModelCatalog">>) {
  return {
    changedPaths: ["models"],
    restartGateway: false,
    restartReasons: [],
    hotReasons: [],
    reloadHooks: false,
    restartGmailWatcher: false,
    restartBrowserControl: false,
    restartCron: false,
    restartSentry: false,
    restartResourceMonitor: false,
    restartHealthMonitor: false,
    resetModelCatalog: false,
    flushModelProviderCaches: false,
    restartChannels: new Set(),
    noopPaths: [],
    ...change,
  } as unknown as GatewayReloadPlan;
}

function buildReloadHandlers() {
  return createGatewayReloadHandlers({
    deps: {} as never,
    broadcast: vi.fn(),
    getState: () => ({}) as never,
    setState: vi.fn(),
    startChannel: async () => {},
    stopChannel: async () => {},
    logHooks: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    logBrowser: { error: vi.fn() },
    logChannels: { info: vi.fn(), error: vi.fn() },
    logCron: { error: vi.fn() },
    logReload: { info: vi.fn(), warn: vi.fn() },
    createHealthMonitor: () => ({}) as never,
  });
}

const OLD_MODEL = "anthropic/claude-sonnet-5-6";
const googleRow = curatedAutoModelRows("google")[0];
const GOOGLE_MODEL = `google/${googleRow?.id}`;
const WITH_GOOGLE = [...OLD_ROWS, { id: googleRow?.id ?? "", provider: "google", contextWindow: 100_000 }];

/** Anthropic is in the router's catalogue; Google was connected after it was loaded. */
function connectGoogle(): void {
  saveAuthProfileStore({
    version: 1,
    profiles: {
      "anthropic:work": { type: "api_key", provider: "anthropic", key: "sample-a" }, // secret-scan-ok: inert fixture
      "google:key": { type: "api_key", provider: "google", key: "sample-g" }, // secret-scan-ok: inert fixture
    },
  });
  for (const id of ["anthropic", "google"]) {
    upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
  }
}

let scratch = "";
const previousStateDir = process.env.PLAYER_ONE_STATE_DIR;

beforeEach(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "reload-catalogue-"));
  process.env.PLAYER_ONE_STATE_DIR = path.join(scratch, "state");
  fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR);
  setRoutingDbPathForTests(path.join(scratch, "routing.db"));
  setProvidersDbPathForTests(path.join(scratch, "providers.db"));
  flushRouterCaches();
  loadModelCatalog.mockReset();
  loadModelCatalog.mockResolvedValueOnce(OLD_ROWS);
  await primeRouterCatalog({});
});

afterEach(() => {
  cancelScheduledRouterCatalogReprime();
  _routerInternals.primedCatalogForTests = null;
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

afterAll(() => {
  if (previousDebounce === undefined) {
    delete process.env.PLAYER_ONE_CATALOG_RESET_DEBOUNCE_MS;
  } else {
    process.env.PLAYER_ONE_CATALOG_RESET_DEBOUNCE_MS = previousDebounce;
  }
});

describe.each([
  { name: "an account change", plan: { flushModelProviderCaches: true } },
  { name: "a model change", plan: { resetModelCatalog: true } },
])("the router's catalogue during a reload after $name", ({ plan }) => {
  it("stays in use until the new one is loaded", async () => {
    let finishLoad!: (rows: typeof NEW_ROWS) => void;
    loadModelCatalog.mockImplementation(() => new Promise((resolve) => (finishLoad = resolve)));

    await buildReloadHandlers().applyHotReload(hotPlan(plan), {} as PlayerOneConfig);
    await vi.waitFor(() => expect(loadModelCatalog).toHaveBeenCalledTimes(2));

    expect(resolveProviderFlagships({}).anthropic).toBe("claude-sonnet-5-6");
    expect(getPrimedContextWindow("anthropic", "claude-haiku-5-5")).toBeUndefined();

    finishLoad(NEW_ROWS);
    await vi.waitFor(() => expect(getPrimedContextWindow("anthropic", "claude-haiku-5-5")).toBe(100_000));
  });

  it("stays in use when the load fails, which answers no rows, until one works", async () => {
    loadModelCatalog.mockResolvedValue([]);

    await buildReloadHandlers().applyHotReload(hotPlan(plan), {} as PlayerOneConfig);
    await vi.waitFor(() => expect(loadModelCatalog).toHaveBeenCalledTimes(2));
    await primeRouterCatalog({});

    expect(resolveProviderFlagships({}).anthropic).toBe("claude-sonnet-5-6");
    expect(getPrimedContextWindow("anthropic", "claude-sonnet-5-6")).toBe(200_000);

    loadModelCatalog.mockResolvedValue(NEW_ROWS);
    await primeRouterCatalog({});
    expect(getPrimedContextWindow("anthropic", "claude-haiku-5-5")).toBe(100_000);
  });

  it("drops the routes compiled meanwhile once the new one is in, even with the same model ids", async () => {
    let finishLoad!: (rows: typeof OLD_ROWS) => void;
    loadModelCatalog.mockImplementation(() => new Promise((resolve) => (finishLoad = resolve)));

    await buildReloadHandlers().applyHotReload(hotPlan(plan), {} as PlayerOneConfig);
    await vi.waitFor(() => expect(loadModelCatalog).toHaveBeenCalledTimes(2));
    const meanwhile = _routerInternals.compileRoutes({});
    expect(_routerInternals.compileRoutes({})).toBe(meanwhile);

    finishLoad([...OLD_ROWS]);
    await vi.waitFor(() => expect(_routerInternals.compileRoutes({})).not.toBe(meanwhile));
  });

  it("is not replaced by a load that began before the reload and ends after it", async () => {
    let finishEarlier!: (rows: typeof OLD_ROWS) => void;
    loadModelCatalog.mockImplementationOnce(() => new Promise((resolve) => (finishEarlier = resolve)));
    const earlier = primeRouterCatalog({});
    await vi.waitFor(() => expect(loadModelCatalog).toHaveBeenCalledTimes(2));

    loadModelCatalog.mockResolvedValue(NEW_ROWS);
    await buildReloadHandlers().applyHotReload(hotPlan(plan), {} as PlayerOneConfig);
    await vi.waitFor(() => expect(getPrimedContextWindow("anthropic", "claude-haiku-5-5")).toBe(100_000));

    finishEarlier([...OLD_ROWS]);
    await earlier;
    expect(getPrimedContextWindow("anthropic", "claude-haiku-5-5")).toBe(100_000);
  });

  it.each([
    { load: "runs", rows: undefined },
    { load: "has failed", rows: [] },
  ])("takes no just-connected provider's model from a rule or an Auto list while the load $load", async ({ rows }) => {
    connectGoogle();
    writeRoutingTable({
      rules: [
        { id: "code", when: [{ provider: "scope", value: "coding" }], use: { models: [GOOGLE_MODEL] } },
        {
          id: "coder",
          when: [{ provider: "agent", value: "coder" }],
          use: { auto: true, models: [GOOGLE_MODEL, OLD_MODEL] },
        },
      ],
      default: { models: [OLD_MODEL] },
    });
    loadModelCatalog.mockImplementation(() => (rows ? Promise.resolve(rows) : new Promise(() => {})));

    await buildReloadHandlers().applyHotReload(hotPlan(plan), {} as PlayerOneConfig);
    await vi.waitFor(() => expect(loadModelCatalog).toHaveBeenCalledTimes(2));
    if (rows) {
      await primeRouterCatalog({});
    }

    expect(resolveRoute({ cfg: {}, context: { scope: "coding" } }).primary).toMatchObject({ provider: "google" });
    expect(resolveRoute({ cfg: {}, context: { agentId: "coder" } }).autoPick?.models).toEqual([
      GOOGLE_MODEL,
      OLD_MODEL,
    ]);
  });

  it("leaves another harness's entry out of a turn on Arc and keeps a just-connected provider's", async () => {
    connectGoogle();
    writeRoutingTable({
      rules: [
        {
          id: "code",
          when: [{ provider: "scope", value: "coding" }],
          use: { models: [`${OLD_MODEL}[harness=claude]`, GOOGLE_MODEL] },
        },
      ],
      default: { models: [OLD_MODEL] },
    });
    const answers = () => resolveRoute({ cfg: {}, context: { scope: "coding" } }).primary?.provider;
    let finishLoad!: (rows: typeof WITH_GOOGLE) => void;
    loadModelCatalog.mockImplementation(() => new Promise((resolve) => (finishLoad = resolve)));
    await buildReloadHandlers().applyHotReload(hotPlan(plan), {} as PlayerOneConfig);
    await vi.waitFor(() => expect(loadModelCatalog).toHaveBeenCalledTimes(2));
    expect(answers()).toBe("google");

    finishLoad(WITH_GOOGLE);
    await vi.waitFor(() => expect(getPrimedContextWindow("google", googleRow?.id ?? "")).toBe(100_000));
    expect(answers()).toBe("google");
  });

  it("knows a plan's rows under the provider its account connects as", async () => {
    const anthropic = { type: "api_key", provider: "anthropic", key: "sample-a" } as const; // secret-scan-ok: inert fixture
    const volcenginePlan = { type: "api_key", provider: "volcengine-plan", key: "sample-v" } as const; // secret-scan-ok: inert fixture
    writeRoutingTable({ rules: [], providerOrder: ["volcengine", "anthropic"] });
    const defaultDuringReload = async (rows: unknown[], connected: "before" | "after") => {
      const connectBoth = () =>
        saveAuthProfileStore({
          version: 1,
          profiles: { "anthropic:work": anthropic, "volcengine-plan:key": volcenginePlan },
        });
      saveAuthProfileStore({ version: 1, profiles: { "anthropic:work": anthropic } });
      if (connected === "before") {
        connectBoth();
      }
      flushRouterCaches();
      loadModelCatalog.mockReset();
      loadModelCatalog.mockResolvedValueOnce(rows);
      await primeRouterCatalog({});
      connectBoth();
      loadModelCatalog.mockImplementation(() => new Promise(() => {}));
      await buildReloadHandlers().applyHotReload(hotPlan(plan), {} as PlayerOneConfig);
      await vi.waitFor(() => expect(loadModelCatalog).toHaveBeenCalledTimes(2));
      return resolveRoute({ cfg: {}, context: {} });
    };

    // Connected since the load, with no row of the plan: the default stops there. With one, it goes on.
    expect((await defaultDuringReload(OLD_ROWS, "after")).source).toBe("none");
    const planRow = { id: "ark-sample", provider: "volcengine-plan", contextWindow: 100_000 };
    expect((await defaultDuringReload([...OLD_ROWS, planRow], "after")).primary).toMatchObject({
      provider: "anthropic",
    });
    // Connected at the load and still without a row: passed over, as when nothing reloads.
    expect((await defaultDuringReload(OLD_ROWS, "before")).primary).toMatchObject({ provider: "anthropic" });
  });

  it("lets no other provider answer as the default for a just-connected one that comes first", async () => {
    connectGoogle();
    writeRoutingTable({ rules: [], providerOrder: ["google", "anthropic"] });
    let finishLoad!: (rows: typeof WITH_GOOGLE) => void;
    loadModelCatalog.mockImplementation(() => new Promise((resolve) => (finishLoad = resolve)));

    await buildReloadHandlers().applyHotReload(hotPlan(plan), {} as PlayerOneConfig);
    await vi.waitFor(() => expect(loadModelCatalog).toHaveBeenCalledTimes(2));
    expect(resolveRoute({ cfg: {}, context: {} }).source).toBe("none");

    writeRoutingTable({ rules: [], providerOrder: ["anthropic", "google"] });
    expect(resolveRoute({ cfg: {}, context: {} }).primary).toMatchObject({ provider: "anthropic" });

    writeRoutingTable({ rules: [], providerOrder: ["google", "anthropic"] });
    finishLoad(WITH_GOOGLE);
    await vi.waitFor(() =>
      expect(resolveRoute({ cfg: {}, context: {} }).primary).toMatchObject({ provider: "google" }),
    );
  });
});
