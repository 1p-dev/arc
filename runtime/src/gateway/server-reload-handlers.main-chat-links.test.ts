/**
 * A bindings reload brings the operator's explicit unlinks from the main chat in line
 * with the config (`routing/legacy-dm-resume.ts` `reconcileMainChatLinks`): it is how
 * an unlink made from the CLI gets the main chat's record cleared, and how a sender
 * pinned again is linked again.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const reconcileMainChatLinks = vi.hoisted(() =>
  vi.fn(async (_params: { cfg: unknown; log?: (message: string) => void }) => ({ relinked: 0, cleared: 0 })),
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

import type { PlayerOneConfig } from "../config/config.js";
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

describe("a bindings reload reconciles explicit unlinks from the main chat", () => {
  beforeEach(() => {
    reconcileMainChatLinks.mockClear();
  });

  it("reconciles the main chat's links against the reloaded config", async () => {
    const nextConfig = { bindings: [] } as unknown as PlayerOneConfig;

    await buildReloadHandlers().applyHotReload(hotPlan(["bindings"]), nextConfig);

    expect(reconcileMainChatLinks).toHaveBeenCalledTimes(1);
    expect(reconcileMainChatLinks.mock.calls[0]?.[0]).toMatchObject({ cfg: nextConfig });
  });

  it("leaves a reload that does not touch bindings alone", async () => {
    await buildReloadHandlers().applyHotReload(hotPlan(["agents.list", "bindingsNote"]), {} as PlayerOneConfig);

    expect(reconcileMainChatLinks).not.toHaveBeenCalled();
  });

  it("survives a reconcile that rejects", async () => {
    reconcileMainChatLinks.mockRejectedValueOnce(new Error("disk on fire"));

    await expect(
      buildReloadHandlers().applyHotReload(hotPlan(["bindings"]), {} as PlayerOneConfig),
    ).resolves.toBeUndefined();
  });
});
