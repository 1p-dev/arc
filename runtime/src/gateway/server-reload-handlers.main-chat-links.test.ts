/**
 * A removed delivery binding reaches the runtime through a config reload, whichever
 * path removed it (the CLI, a config RPC, an agent's config write, a hand edit). The
 * reload is therefore where an unlink from the main chat is applied
 * (`routing/legacy-dm-resume.ts` `reconcileMainChatLinks`); without it the legacy
 * inferences put the peer straight back.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const reconcileMainChatLinks = vi.hoisted(() =>
  vi.fn(async (_params: { cfg: unknown; log?: (message: string) => void }) => ({ recorded: 0, retired: 0 })),
);

vi.mock("../routing/legacy-dm-resume.js", () => ({ reconcileMainChatLinks }));
vi.mock("../infra/resource-safe-mode.js", () => ({ updateSafeModeConfig: vi.fn() }));
vi.mock("../agents/model-catalog.js", () => ({ resetModelCatalogCache: vi.fn() }));
vi.mock("../agents/model-provider-cache.js", () => ({
  flushModelProviderCaches: vi.fn(() => ({ cleared: [], failed: [] })),
}));
vi.mock("../agents/routing/router.js", () => ({
  flushRouterCaches: vi.fn(),
  primeRouterCatalog: vi.fn(async () => {}),
}));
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

import type { EasyConfig } from "../config/config.js";
import type { GatewayReloadPlan } from "./config-reload.js";
import { createGatewayReloadHandlers } from "./server-reload-handlers.js";

function hotPlan(changedPaths: string[]): GatewayReloadPlan {
  return {
    changedPaths,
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
    noopPaths: changedPaths,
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

describe("a bindings reload applies unlinks from the main chat", () => {
  beforeEach(() => {
    reconcileMainChatLinks.mockClear();
  });

  it("reconciles the main chat's links against the reloaded config", async () => {
    const nextConfig = { bindings: [] } as unknown as EasyConfig;

    await buildReloadHandlers().applyHotReload(hotPlan(["bindings"]), nextConfig);

    expect(reconcileMainChatLinks).toHaveBeenCalledTimes(1);
    expect(reconcileMainChatLinks.mock.calls[0]?.[0]).toMatchObject({ cfg: nextConfig });
  });

  it("leaves a reload that does not touch bindings alone", async () => {
    await buildReloadHandlers().applyHotReload(hotPlan(["agents.list", "bindingsNote"]), {} as EasyConfig);

    expect(reconcileMainChatLinks).not.toHaveBeenCalled();
  });

  it("survives a reconcile that rejects", async () => {
    reconcileMainChatLinks.mockRejectedValueOnce(new Error("disk on fire"));

    await expect(
      buildReloadHandlers().applyHotReload(hotPlan(["bindings"]), {} as EasyConfig),
    ).resolves.toBeUndefined();
  });
});
