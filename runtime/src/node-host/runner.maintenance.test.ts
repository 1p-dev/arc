/**
 * The node host is a process of its own (`player-one node run`), with no
 * gateway in it, and it hosts the browser runtime: the first browser request
 * starts it, and with it the Chrome MCP sweeper. Before #13 the sweeper had a
 * five-minute timer of its own, so its sweeps ran there. Its sweep is now a job
 * on a maintenance scheduler, and a registration with no scheduler to take it
 * waits for good, so idle browsers on a node host would never be released.
 * These pin that the node host runs the scheduler that takes them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChromeMcpSweepResult } from "../browser/chrome-mcp-sweeper.js";

const clientStart = vi.hoisted(() => vi.fn());

// A test never reads the developer's config file.
vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: () => ({}),
}));
vi.mock("../gateway/client.js", () => ({
  GatewayClient: class {
    start = clientStart;
    request = vi.fn();
  },
}));
vi.mock("../gateway/connection-auth.js", () => ({ resolveGatewayConnectionAuth: async () => ({}) }));
vi.mock("../infra/device-identity.js", () => ({ loadOrCreateDeviceIdentity: () => ({}) }));
vi.mock("../infra/machine-name.js", () => ({ getMachineDisplayName: async () => "test-host" }));
vi.mock("../infra/path-env.js", () => ({ ensurePlayerOneCliOnPath: () => {} }));
vi.mock("./config.js", () => ({
  ensureNodeHostConfig: async () => ({ version: 1, nodeId: "node-test", displayName: "test-host" }),
  saveNodeHostConfig: async () => {},
}));
vi.mock("./invoke.js", () => ({
  buildNodeInvokeResultParams: vi.fn(),
  coerceNodeInvokePayload: vi.fn(),
  handleInvoke: vi.fn(),
}));

const { __resetMaintenanceRegistrationsForTest } = await import("../gateway/maintenance-scheduler.js");
const { __resetPeriodicTasksForTest } = await import("../infra/periodic-tasks.js");
const { CHROME_MCP_SWEEP_INTERVAL_MS, startChromeMcpSweeper } = await import("../browser/chrome-mcp-sweeper.js");
const { resolveBrowserConfig } = await import("../browser/config.js");
const { runNodeHost } = await import("./runner.js");

describe("the node host's maintenance scheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clientStart.mockClear();
    __resetMaintenanceRegistrationsForTest();
  });

  afterEach(() => {
    __resetMaintenanceRegistrationsForTest();
    __resetPeriodicTasksForTest();
    vi.useRealTimers();
  });

  it("runs the browser runtime's sweep five minutes after the sweeper starts, and every five minutes after", async () => {
    void runNodeHost({ gatewayHost: "127.0.0.1", gatewayPort: 18789 });
    await vi.waitFor(() => expect(clientStart).toHaveBeenCalledOnce());

    // What the first browser request does in the node host: the browser
    // runtime starts, and its sweeper with it.
    const runSweep = vi.fn(async (): Promise<ChromeMcpSweepResult> => ({ reapedPids: [], releases: [] }));
    const onWarn = vi.fn();
    const sweeper = startChromeMcpSweeper({ resolved: resolveBrowserConfig(undefined), onWarn }, { runSweep });
    try {
      await vi.advanceTimersByTimeAsync(CHROME_MCP_SWEEP_INTERVAL_MS - 1_000);
      expect(runSweep).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(runSweep).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(CHROME_MCP_SWEEP_INTERVAL_MS);
      expect(runSweep).toHaveBeenCalledTimes(2);
      expect(onWarn).not.toHaveBeenCalled();
    } finally {
      await sweeper.stop();
    }
  });
});
