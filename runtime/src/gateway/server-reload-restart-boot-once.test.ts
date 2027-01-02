/**
 * The config-change reload route ends where a cold boot does (#685).
 *
 * The leak in #685 was reported from a tenant that had taken one config-change
 * restart, and the sentence that makes it a defect rather than a curiosity is
 * this one: the "[reload] config change requires gateway restart" route does
 * not start a new process. `requestGatewayRestart` emits SIGUSR1, the run loop
 * closes the server and calls `params.start()` again in the SAME process, and
 * `startGatewayServer` runs `runPlayerOneBootSequence` on that second pass exactly
 * as it did on the first. Everything boot starts without a guard is therefore
 * started twice.
 *
 * This file drives that whole route with the real `infra/restart.js` in the
 * middle -- the emit, the SIGUSR1 authorisation and its consumption are the
 * live ones -- and a `start` that does what the boot sequence does with the
 * monitor. The leaves either side (the catalogue, the channels, the cron, the
 * lock, the respawn) are stubbed: what is under test is the shape of the
 * route, not their work.
 *
 * `player-one-boot.test.ts` pins the other half, that `runPlayerOneBootSequence` is what
 * starts the monitor and that a second call adds none.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const gatewayLog = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));

vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ ...gatewayLog, child: () => gatewayLog }),
}));
vi.mock("../infra/gateway-lock.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/gateway-lock.js")>()),
  acquireGatewayLock: vi.fn(async () => ({ release: vi.fn(async () => {}) })),
}));
vi.mock("../infra/process-respawn.js", () => ({
  // No respawn available: the loop takes the in-process branch, which is the
  // branch this file is about.
  restartGatewayProcessWithFreshPid: () => ({ mode: "disabled", detail: "PLAYER_ONE_NO_RESPAWN" }),
}));
vi.mock("../infra/resource-safe-mode.js", () => ({
  writeCleanShutdownSentinelSync: vi.fn(),
  updateSafeModeConfig: vi.fn(),
}));
vi.mock("../process/command-queue.js", () => ({
  getActiveTaskCount: () => 0,
  getTotalQueueSize: () => 0,
  markGatewayDraining: vi.fn(),
  waitForActiveTasks: async () => ({ drained: true }),
  resetAllLanes: vi.fn(),
  clearCommandLane: vi.fn(),
  isCommandLaneCancelled: () => false,
}));
vi.mock("../process/turn-budget.js", () => ({
  resetTurnBudgetRuntime: vi.fn(),
}));
vi.mock("../agents/pi-embedded-runner/runs.js", () => ({
  abortEmbeddedPiRun: vi.fn(() => false),
  getActiveEmbeddedRunCount: () => 0,
  getActiveEmbeddedRunPassiveWriter: () => undefined,
  waitForActiveEmbeddedRuns: async () => ({ drained: true }),
}));
vi.mock("../auto-reply/reply/dispatcher-registry.js", () => ({
  getTotalPendingReplies: () => 0,
}));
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
vi.mock("./webhook-endpoint-sync.js", () => ({ reconcileWebhookEndpointsFromConfig: vi.fn() }));

import { runGatewayLoop } from "../cli/gateway-cli/run-loop.js";
import {
  EVENT_LOOP_CHECK_MS,
  isEventLoopMonitorRunning,
  startEventLoopMonitor,
  stopEventLoopMonitor,
} from "../infra/event-loop-monitor.js";
import { __testing as restartTesting } from "../infra/restart.js";
import type { GatewayReloadPlan } from "./config-reload.js";
import { createGatewayReloadHandlers } from "./server-reload-handlers.js";

const LOOP_SIGNALS = ["SIGTERM", "SIGINT", "SIGUSR1"] as const;

function restartPlan(): GatewayReloadPlan {
  return {
    changedPaths: ["gateway.port"],
    restartGateway: true,
    restartReasons: ["gateway.port"],
    hotReasons: [],
    reloadHooks: false,
    restartGmailWatcher: false,
    restartBrowserControl: false,
    restartCron: false,
    restartSentry: false,
    restartResourceMonitor: false,
    restartHealthMonitor: false,
    restartChannels: new Set(),
    noopPaths: [],
  } as unknown as GatewayReloadPlan;
}

const logReload = { info: vi.fn(), warn: vi.fn() };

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
    logReload,
    createHealthMonitor: () => ({}) as never,
  });
}

let preexistingListeners: Record<string, Set<(...args: unknown[]) => void>>;

beforeEach(() => {
  vi.clearAllMocks();
  restartTesting.resetSigusr1State();
  stopEventLoopMonitor();
  preexistingListeners = Object.fromEntries(
    LOOP_SIGNALS.map((signal) => [signal, new Set(process.listeners(signal) as Array<(...args: unknown[]) => void>)]),
  );
});

afterEach(() => {
  // The loop never returns, so its listeners are removed by hand rather than by
  // letting it finish.
  for (const signal of LOOP_SIGNALS) {
    for (const listener of process.listeners(signal) as Array<(...args: unknown[]) => void>) {
      if (!preexistingListeners[signal]?.has(listener)) {
        process.removeListener(signal, listener);
      }
    }
  }
  restartTesting.resetSigusr1State();
  stopEventLoopMonitor();
});

describe("the config-change restart route re-enters the same start (#685)", () => {
  it("runs the boot body a second time in one process and leaves one event-loop monitor", async () => {
    const intervals = vi.spyOn(globalThis, "setInterval");
    const close = vi.fn(async () => {});
    const start = vi.fn(async () => {
      // The one boot step under test, called the way `runPlayerOneBootSequence`
      // calls it.
      startEventLoopMonitor(gatewayLog);
      return { close } as never;
    });
    const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };

    void runGatewayLoop({ start, runtime: runtime as never, lockPort: 0 });
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));

    buildReloadHandlers().requestGatewayRestart(restartPlan(), {} as never);

    // The route says so in the log, and lands back in start().
    expect(logReload.warn).toHaveBeenCalledWith(
      expect.stringContaining("config change requires gateway restart (gateway.port)"),
    );
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2));

    expect(close, "the server was closed and re-started, not replaced by a new process").toHaveBeenCalledWith({
      reason: "gateway restarting",
      restartExpectedMs: 1500,
    });
    expect(runtime.exit, "an in-process restart never exits").not.toHaveBeenCalled();

    const monitorStarts = intervals.mock.calls.filter(([, delay]) => delay === EVENT_LOOP_CHECK_MS).length;
    expect(monitorStarts, "one monitor across both boot passes").toBe(1);
    expect(isEventLoopMonitorRunning()).toBe(true);

    intervals.mockRestore();
  });
});
