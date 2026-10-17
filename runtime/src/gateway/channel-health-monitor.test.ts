import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelId } from "../channels/plugins/types.js";
import type { ChannelAccountSnapshot } from "../channels/plugins/types.js";
import { __resetPeriodicTasksForTest } from "../infra/periodic-tasks.js";
import { CHANNEL_HEALTH_MONITOR_JOB, startChannelHealthMonitor } from "./channel-health-monitor.js";
import {
  __resetMaintenanceRegistrationsForTest,
  type MaintenanceScheduler,
  registerMaintenanceJob,
  startMaintenanceScheduler,
} from "./maintenance-scheduler.js";
import type { ChannelManager, ChannelRuntimeSnapshot } from "./server-channels.js";

const logger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => logger,
}));

function createMockChannelManager(overrides?: Partial<ChannelManager>): ChannelManager {
  return {
    getRuntimeSnapshot: vi.fn(() => ({ channels: {}, channelAccounts: {} })),
    startChannels: vi.fn(async () => {}),
    startChannel: vi.fn(async () => {}),
    stopChannel: vi.fn(async () => {}),
    markChannelLoggedOut: vi.fn(),
    isHealthMonitorEnabled: vi.fn(() => true),
    isManuallyStopped: vi.fn(() => false),
    markChannelRestartExhausted: vi.fn(),
    ...overrides,
  };
}

function snapshotWith(
  accounts: Record<string, Record<string, Partial<ChannelAccountSnapshot>>>,
): ChannelRuntimeSnapshot {
  const channels: ChannelRuntimeSnapshot["channels"] = {};
  const channelAccounts: ChannelRuntimeSnapshot["channelAccounts"] = {};
  for (const [channelId, accts] of Object.entries(accounts)) {
    const resolved: Record<string, ChannelAccountSnapshot> = {};
    for (const [accountId, partial] of Object.entries(accts)) {
      resolved[accountId] = { accountId, ...partial };
    }
    channelAccounts[channelId as ChannelId] = resolved;
    const firstId = Object.keys(accts)[0];
    if (firstId) {
      channels[channelId as ChannelId] = resolved[firstId];
    }
  }
  return { channels, channelAccounts };
}

const DEFAULT_CHECK_INTERVAL_MS = 5_000;

function createSnapshotManager(
  accounts: Record<string, Record<string, Partial<ChannelAccountSnapshot>>>,
  overrides?: Partial<ChannelManager>,
): ChannelManager {
  return createMockChannelManager({
    getRuntimeSnapshot: vi.fn(() => snapshotWith(accounts)),
    ...overrides,
  });
}

function startDefaultMonitor(
  manager: ChannelManager,
  overrides: Partial<Omit<Parameters<typeof startChannelHealthMonitor>[0], "channelManager">> = {},
) {
  return startChannelHealthMonitor({
    channelManager: manager,
    checkIntervalMs: DEFAULT_CHECK_INTERVAL_MS,
    startupGraceMs: 0,
    ...overrides,
  });
}

async function startAndRunCheck(
  manager: ChannelManager,
  overrides: Partial<Omit<Parameters<typeof startChannelHealthMonitor>[0], "channelManager">> = {},
) {
  const monitor = startDefaultMonitor(manager, overrides);
  const startupGraceMs = overrides.timing?.monitorStartupGraceMs ?? overrides.startupGraceMs ?? 0;
  const checkIntervalMs = overrides.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
  await vi.advanceTimersByTimeAsync(startupGraceMs + checkIntervalMs + 1);
  return monitor;
}

function managedStoppedAccount(lastError: string): Partial<ChannelAccountSnapshot> {
  return {
    running: false,
    enabled: true,
    configured: true,
    lastError,
  };
}

function runningConnectedAccount(overrides: Partial<ChannelAccountSnapshot>): Partial<ChannelAccountSnapshot> {
  return {
    running: true,
    connected: true,
    enabled: true,
    configured: true,
    ...overrides,
  };
}

function createConnectedSnapshotManager(
  channelId: ChannelId,
  account: Partial<ChannelAccountSnapshot>,
  overrides?: Partial<ChannelManager>,
): ChannelManager {
  return createSnapshotManager(
    {
      [channelId]: {
        default: account,
      },
    },
    overrides,
  );
}

function createBusyDisconnectedManager(lastRunActivityAt: number): ChannelManager {
  const now = Date.now();
  return createSnapshotManager({
    discord: {
      default: {
        running: true,
        connected: false,
        enabled: true,
        configured: true,
        lastStartAt: now - 300_000,
        activeRuns: 1,
        busy: true,
        lastRunActivityAt,
      },
    },
  });
}

async function expectRestartedChannel(manager: ChannelManager, channel: ChannelId, accountId = "default") {
  const monitor = await startAndRunCheck(manager);
  expect(manager.stopChannel).toHaveBeenCalledWith(channel, accountId);
  expect(manager.startChannel).toHaveBeenCalledWith(channel, accountId);
  monitor.stop();
}

async function expectNoRestart(manager: ChannelManager) {
  const monitor = await startAndRunCheck(manager);
  expect(manager.stopChannel).not.toHaveBeenCalled();
  expect(manager.startChannel).not.toHaveBeenCalled();
  monitor.stop();
}

async function expectNoStart(manager: ChannelManager) {
  const monitor = await startAndRunCheck(manager);
  expect(manager.startChannel).not.toHaveBeenCalled();
  monitor.stop();
}

// The checks' cadence is the gateway's maintenance scheduler's (#13), so every
// case runs one, as the gateway does.
let gateway: MaintenanceScheduler;

const quietLog = { info: () => {}, warn: () => {}, error: () => {} };

describe("channel-health-monitor", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    logger.info.mockClear();
    logger.warn.mockClear();
    logger.error.mockClear();
    __resetMaintenanceRegistrationsForTest();
    gateway = startMaintenanceScheduler({ jobs: [], acceptRegistrations: true, log: quietLog });
  });
  afterEach(() => {
    void gateway.stop({ timeoutMs: 0 });
    __resetMaintenanceRegistrationsForTest();
    __resetPeriodicTasksForTest();
    vi.useRealTimers();
  });

  describe("on the maintenance scheduler", () => {
    it("checks as one job at its interval, with a ceiling above the stop timeout, until stop takes it off", async () => {
      const manager = createMockChannelManager();
      const monitor = startDefaultMonitor(manager);
      expect(gateway.snapshot().jobs).toMatchObject([
        { name: CHANNEL_HEALTH_MONITOR_JOB, intervalMs: DEFAULT_CHECK_INTERVAL_MS, ceilingMs: 90_000 },
      ]);

      await vi.advanceTimersByTimeAsync(DEFAULT_CHECK_INTERVAL_MS - 1);
      expect(manager.getRuntimeSnapshot).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(manager.getRuntimeSnapshot).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(DEFAULT_CHECK_INTERVAL_MS);
      expect(manager.getRuntimeSnapshot).toHaveBeenCalledTimes(2);

      monitor.stop();
      expect(gateway.snapshot().jobs).toEqual([]);
      await vi.advanceTimersByTimeAsync(4 * DEFAULT_CHECK_INTERVAL_MS);
      expect(manager.getRuntimeSnapshot).toHaveBeenCalledTimes(2);
    });

    it("keeps the other maintenance jobs waiting while a restart waits on the channel's stop", async () => {
      // A stop that takes 40s: past the scheduler's default 30s ceiling, inside
      // this monitor's (the 45s stop timeout plus the start allowance).
      const manager = createSnapshotManager(
        {
          whatsapp: {
            default: runningConnectedAccount({ connected: false, linked: true, lastStartAt: Date.now() - 300_000 }),
          },
        },
        { stopChannel: vi.fn(async () => await new Promise<void>((resolve) => setTimeout(resolve, 40_000))) },
      );
      const probe = vi.fn();
      const monitor = startDefaultMonitor(manager, { stopTimeoutMs: 45_000 });
      registerMaintenanceJob({
        name: "health-probe-stand-in",
        label: "Health probe stand-in",
        description: "Stands in for the health refresh's probes.",
        intervalMs: 60_000,
        initialDelayMs: 6_000,
        run: probe,
      });

      await vi.advanceTimersByTimeAsync(DEFAULT_CHECK_INTERVAL_MS);
      expect(manager.stopChannel).toHaveBeenCalledWith("whatsapp", "default");
      expect(gateway.snapshot().running?.name).toBe(CHANNEL_HEALTH_MONITOR_JOB);

      await vi.advanceTimersByTimeAsync(39_000);
      expect(probe).not.toHaveBeenCalled();
      expect(manager.startChannel).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_001);
      expect(manager.startChannel).toHaveBeenCalledWith("whatsapp", "default");
      expect(probe).toHaveBeenCalledTimes(1);
      monitor.stop();
    });

    it("hands the job to the monitor a config reload starts, at the new interval", async () => {
      const first = createMockChannelManager();
      const second = createMockChannelManager();
      const previous = startDefaultMonitor(first);
      await vi.advanceTimersByTimeAsync(DEFAULT_CHECK_INTERVAL_MS);
      expect(first.getRuntimeSnapshot).toHaveBeenCalledTimes(1);

      // What the hot reload does: stop the monitor, then start the next.
      previous.stop();
      const next = startDefaultMonitor(second, { checkIntervalMs: 20_000 });
      expect(gateway.snapshot().jobs).toMatchObject([{ name: CHANNEL_HEALTH_MONITOR_JOB, intervalMs: 20_000 }]);

      await vi.advanceTimersByTimeAsync(19_999);
      expect(second.getRuntimeSnapshot).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(second.getRuntimeSnapshot).toHaveBeenCalledTimes(1);
      expect(first.getRuntimeSnapshot).toHaveBeenCalledTimes(1);

      next.stop();
      expect(gateway.snapshot().jobs).toEqual([]);
    });

    it("runs only the current monitor, and a replaced monitor's stop leaves the job alone", async () => {
      const first = createMockChannelManager();
      const second = createMockChannelManager();
      const replaced = startDefaultMonitor(first);
      const current = startDefaultMonitor(second);
      expect(gateway.snapshot().jobs.map((job) => job.name)).toEqual([CHANNEL_HEALTH_MONITOR_JOB]);

      await vi.advanceTimersByTimeAsync(DEFAULT_CHECK_INTERVAL_MS);
      expect(first.getRuntimeSnapshot).not.toHaveBeenCalled();
      expect(second.getRuntimeSnapshot).toHaveBeenCalledTimes(1);

      replaced.stop();
      expect(gateway.snapshot().jobs.map((job) => job.name)).toEqual([CHANNEL_HEALTH_MONITOR_JOB]);
      await vi.advanceTimersByTimeAsync(DEFAULT_CHECK_INTERVAL_MS);
      expect(second.getRuntimeSnapshot).toHaveBeenCalledTimes(2);
      current.stop();
    });

    it("schedules nothing when started with an aborted signal", () => {
      const abort = new AbortController();
      abort.abort();
      startDefaultMonitor(createMockChannelManager(), { abortSignal: abort.signal });
      expect(gateway.snapshot().jobs).toEqual([]);
    });
  });

  it("does not run before the grace period", async () => {
    const manager = createMockChannelManager();
    const monitor = startDefaultMonitor(manager, { startupGraceMs: 60_000 });
    await vi.advanceTimersByTimeAsync(5_001);
    expect(manager.getRuntimeSnapshot).not.toHaveBeenCalled();
    monitor.stop();
  });

  it("contains runtime snapshot failures and checks again on the next cycle", async () => {
    const getRuntimeSnapshot = vi
      .fn<ChannelManager["getRuntimeSnapshot"]>()
      .mockImplementationOnce(() => {
        throw new Error("unresolved SecretRef");
      })
      .mockReturnValue({ channels: {}, channelAccounts: {} });
    const manager = createMockChannelManager({ getRuntimeSnapshot });
    const monitor = startDefaultMonitor(manager);

    await vi.advanceTimersByTimeAsync(DEFAULT_CHECK_INTERVAL_MS + 1);
    // The failed check is a failed run on Background Tasks (#69), and the log
    // line is the one the monitor has always written.
    expect(logger.error).toHaveBeenCalledWith("health-monitor: runtime snapshot failed: Error: unresolved SecretRef");
    expect(gateway.tasks.listTasks().tasks.find((task) => task.name === CHANNEL_HEALTH_MONITOR_JOB)).toMatchObject({
      lastRun: { result: "failed" },
      lastFailure: { message: "runtime snapshot failed: Error: unresolved SecretRef" },
    });
    await vi.advanceTimersByTimeAsync(DEFAULT_CHECK_INTERVAL_MS);

    expect(getRuntimeSnapshot).toHaveBeenCalledTimes(2);
    expect(manager.startChannel).not.toHaveBeenCalled();
    monitor.stop();
  });

  it("runs health check after grace period", async () => {
    const manager = createMockChannelManager();
    const monitor = await startAndRunCheck(manager, { startupGraceMs: 1_000 });
    expect(manager.getRuntimeSnapshot).toHaveBeenCalled();
    monitor.stop();
  });

  it("accepts timing.monitorStartupGraceMs", async () => {
    const manager = createMockChannelManager();
    const monitor = startDefaultMonitor(manager, { timing: { monitorStartupGraceMs: 60_000 } });
    await vi.advanceTimersByTimeAsync(5_001);
    expect(manager.getRuntimeSnapshot).not.toHaveBeenCalled();
    monitor.stop();
  });

  it("skips healthy channels (running + connected)", async () => {
    const manager = createSnapshotManager({
      discord: {
        default: { running: true, connected: true, enabled: true, configured: true },
      },
    });
    const monitor = await startAndRunCheck(manager);
    expect(manager.stopChannel).not.toHaveBeenCalled();
    expect(manager.startChannel).not.toHaveBeenCalled();
    monitor.stop();
  });

  it("does not restart a logged-out account (terminal auth state)", async () => {
    const manager = createSnapshotManager({
      whatsapp: {
        default: { running: false, enabled: true, configured: true, healthState: "logged-out" },
      },
    });
    await expectNoRestart(manager);
  });

  it("does not restart an account quarantined after a plugin error", async () => {
    const manager = createSnapshotManager({
      discord: {
        default: { running: false, enabled: true, configured: true, healthState: "plugin-error" },
      },
    });
    await expectNoRestart(manager);
  });

  it("names the cause on the line that refuses to restart", async () => {
    // mai, 2026-09-11: this line ran every five minutes for nine restarts and
    // said only "plugin-error", while the account's own lastError knew that
    // the server had refused the connect.
    const manager = createSnapshotManager({
      email: {
        support: {
          running: false,
          enabled: true,
          configured: true,
          healthState: "plugin-error",
          lastError: "IMAP connect refused by the server: OTHER. Automatic retries stopped.",
        },
      },
    });
    const monitor = await startAndRunCheck(manager);

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "[email:support] health-monitor: not auto-restarting (plugin-error); plugin or configuration fix required -- IMAP connect refused by the server: OTHER.",
      ),
    );
    monitor.stop();
  });

  it("leaves the line alone when the account reported no error", async () => {
    const manager = createSnapshotManager({
      discord: {
        default: { running: false, enabled: true, configured: true, healthState: "plugin-error" },
      },
    });
    const monitor = await startAndRunCheck(manager);

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "[discord:default] health-monitor: not auto-restarting (plugin-error); plugin or configuration fix required",
      ),
    );
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("required --"));
    monitor.stop();
  });

  it("restarts an account in a Web session conflict (recoverable, not terminal)", async () => {
    // A 440 conflict keeps credentials valid and self-heals once the competing
    // session yields, so it must flow through the bounded auto-restart, unlike a
    // logged-out (revoked) session.
    const manager = createSnapshotManager({
      whatsapp: {
        default: { running: false, enabled: true, configured: true, healthState: "conflict" },
      },
    });
    const monitor = await startAndRunCheck(manager);
    expect(manager.startChannel).toHaveBeenCalledWith("whatsapp", "default");
    monitor.stop();
  });

  it("still restarts a stopped account without a terminal auth state", async () => {
    const manager = createSnapshotManager({
      whatsapp: {
        default: { running: false, enabled: true, configured: true, healthState: "stopped" },
      },
    });
    const monitor = await startAndRunCheck(manager);
    expect(manager.startChannel).toHaveBeenCalledWith("whatsapp", "default");
    monitor.stop();
  });

  it("resumes restarting a logged-out account once it recovers to healthy", async () => {
    let healthState: string | undefined = "logged-out";
    const manager = createMockChannelManager({
      getRuntimeSnapshot: vi.fn(() =>
        snapshotWith({
          whatsapp: {
            default: {
              running: healthState === undefined,
              enabled: true,
              configured: true,
              healthState,
            },
          },
        }),
      ),
    });
    const monitor = startDefaultMonitor(manager);
    // Cycle 1: logged-out -> skipped.
    await vi.advanceTimersByTimeAsync(DEFAULT_CHECK_INTERVAL_MS + 1);
    expect(manager.startChannel).not.toHaveBeenCalled();
    // Account recovers (healthy) then later drops to a plain stopped state.
    healthState = undefined; // running + healthy
    await vi.advanceTimersByTimeAsync(DEFAULT_CHECK_INTERVAL_MS);
    healthState = "stopped"; // not-running, recoverable
    await vi.advanceTimersByTimeAsync(DEFAULT_CHECK_INTERVAL_MS);
    expect(manager.startChannel).toHaveBeenCalledWith("whatsapp", "default");
    monitor.stop();
  });

  it("skips disabled channels", async () => {
    const manager = createSnapshotManager({
      imessage: {
        default: {
          running: false,
          enabled: false,
          configured: true,
          lastError: "disabled",
        },
      },
    });
    await expectNoStart(manager);
  });

  it("skips unconfigured channels", async () => {
    const manager = createSnapshotManager({
      discord: {
        default: { running: false, enabled: true, configured: false },
      },
    });
    await expectNoStart(manager);
  });

  it("skips manually stopped channels", async () => {
    const manager = createSnapshotManager(
      {
        discord: {
          default: { running: false, enabled: true, configured: true },
        },
      },
      { isManuallyStopped: vi.fn(() => true) },
    );
    await expectNoStart(manager);
  });

  it("skips channels with health monitor disabled globally for that account", async () => {
    const manager = createSnapshotManager(
      {
        discord: {
          default: { running: false, enabled: true, configured: true },
        },
      },
      { isHealthMonitorEnabled: vi.fn(() => false) },
    );
    await expectNoStart(manager);
  });

  it("still restarts enabled accounts when another account on the same channel is disabled", async () => {
    const now = Date.now();
    const manager = createSnapshotManager(
      {
        discord: {
          default: {
            running: true,
            connected: false,
            enabled: true,
            configured: true,
            lastStartAt: now - 300_000,
          },
          quiet: {
            running: true,
            connected: false,
            enabled: true,
            configured: true,
            lastStartAt: now - 300_000,
          },
        },
      },
      {
        isHealthMonitorEnabled: vi.fn((channelId: ChannelId, accountId: string) => {
          return !(channelId === "discord" && accountId === "quiet");
        }),
      },
    );
    const monitor = await startAndRunCheck(manager);
    expect(manager.stopChannel).toHaveBeenCalledWith("discord", "default");
    expect(manager.startChannel).toHaveBeenCalledWith("discord", "default");
    expect(manager.stopChannel).not.toHaveBeenCalledWith("discord", "quiet");
    expect(manager.startChannel).not.toHaveBeenCalledWith("discord", "quiet");
    monitor.stop();
  });

  it("restarts a stuck channel (running but not connected)", async () => {
    const now = Date.now();
    const manager = createSnapshotManager({
      whatsapp: {
        default: {
          running: true,
          connected: false,
          enabled: true,
          configured: true,
          linked: true,
          lastStartAt: now - 300_000,
        },
      },
    });
    const monitor = await startAndRunCheck(manager);
    expect(manager.stopChannel).toHaveBeenCalledWith("whatsapp", "default");
    expect(manager.startChannel).toHaveBeenCalledWith("whatsapp", "default");
    monitor.stop();
  });

  it.each(["connecting", "reconnecting", "cooldown"])(
    "does not interrupt a running channel-owned %s sequence",
    async (healthState) => {
      const now = Date.now();
      const manager = createSnapshotManager({
        email: {
          default: {
            running: true,
            connected: false,
            enabled: true,
            configured: true,
            healthState,
            lastStartAt: now - 300_000,
          },
        },
      });

      await expectNoRestart(manager);
    },
  );

  it("does not interrupt manager-owned restart backoff", async () => {
    const manager = createSnapshotManager({
      discord: {
        default: {
          ...managedStoppedAccount("retry scheduled"),
          restartPending: true,
          reconnectAttempts: 2,
        },
      },
    });

    await expectNoRestart(manager);
    expect(manager.markChannelRestartExhausted).not.toHaveBeenCalled();
  });

  it("skips restart when channel is busy with active runs", async () => {
    const now = Date.now();
    const manager = createSnapshotManager({
      discord: {
        default: {
          running: true,
          connected: false,
          enabled: true,
          configured: true,
          lastStartAt: now - 300_000,
          activeRuns: 2,
          busy: true,
          lastRunActivityAt: now - 30_000,
        },
      },
    });
    await expectNoRestart(manager);
  });

  it("restarts busy channels when run activity is stale", async () => {
    const now = Date.now();
    const manager = createBusyDisconnectedManager(now - 26 * 60_000);
    await expectRestartedChannel(manager, "discord");
  });

  it("restarts disconnected channels when busy flags are inherited from a prior lifecycle", async () => {
    const now = Date.now();
    const manager = createBusyDisconnectedManager(now - 301_000);
    await expectRestartedChannel(manager, "discord");
  });

  it("skips recently-started channels while they are still connecting", async () => {
    const now = Date.now();
    const manager = createSnapshotManager({
      discord: {
        default: {
          running: true,
          connected: false,
          enabled: true,
          configured: true,
          lastStartAt: now - 5_000,
        },
      },
    });
    await expectNoRestart(manager);
  });

  it("respects custom per-channel startup grace", async () => {
    const now = Date.now();
    const manager = createSnapshotManager({
      discord: {
        default: {
          running: true,
          connected: false,
          enabled: true,
          configured: true,
          lastStartAt: now - 30_000,
        },
      },
    });
    const monitor = await startAndRunCheck(manager, { channelStartupGraceMs: 60_000 });
    expect(manager.stopChannel).not.toHaveBeenCalled();
    expect(manager.startChannel).not.toHaveBeenCalled();
    monitor.stop();
  });

  it("marks a manager-exhausted account terminal and leaves it stopped beyond one hour", async () => {
    const manager = createSnapshotManager({
      discord: {
        default: {
          ...managedStoppedAccount("Failed to resolve Discord application id"),
          reconnectAttempts: 10,
        },
      },
    });
    const monitor = await startAndRunCheck(manager);
    expect(manager.markChannelRestartExhausted).toHaveBeenCalledWith(
      "discord",
      "default",
      "Failed to resolve Discord application id",
    );
    expect(manager.stopChannel).not.toHaveBeenCalled();
    expect(manager.startChannel).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "[discord:default] health-monitor: not auto-restarting (restart-exhausted, reason: gave-up)",
      ),
    );

    await vi.advanceTimersByTimeAsync(61 * 60_000);
    expect(manager.markChannelRestartExhausted).toHaveBeenCalledTimes(1);
    expect(manager.startChannel).not.toHaveBeenCalled();
    expect(logger.warn.mock.calls.filter(([message]) => String(message).includes("reason: gave-up"))).toHaveLength(1);
    monitor.stop();
  });

  it("restarts a channel that stopped unexpectedly (not running, not manual)", async () => {
    const manager = createSnapshotManager({
      telegram: {
        default: managedStoppedAccount("polling stopped unexpectedly"),
      },
    });
    const monitor = await startAndRunCheck(manager);
    expect(manager.startChannel).toHaveBeenCalledWith("telegram", "default");
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining("[telegram:default] health-monitor: restarting (reason: stopped"),
    );
    monitor.stop();
  });

  it("treats missing enabled/configured flags as managed accounts", async () => {
    const manager = createSnapshotManager({
      telegram: {
        default: {
          running: false,
          lastError: "polling stopped unexpectedly",
        },
      },
    });
    const monitor = await startAndRunCheck(manager);
    expect(manager.startChannel).toHaveBeenCalledWith("telegram", "default");
    monitor.stop();
  });

  it("uses exponential cooldown between consecutive restart attempts", async () => {
    const manager = createSnapshotManager({
      discord: {
        default: managedStoppedAccount("crashed"),
      },
    });
    const monitor = await startAndRunCheck(manager);
    expect(manager.startChannel).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(DEFAULT_CHECK_INTERVAL_MS);
    expect(manager.startChannel).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(DEFAULT_CHECK_INTERVAL_MS);
    expect(manager.startChannel).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(DEFAULT_CHECK_INTERVAL_MS);
    expect(manager.startChannel).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3 * DEFAULT_CHECK_INTERVAL_MS);
    expect(manager.startChannel).toHaveBeenCalledTimes(3);
    monitor.stop();
  });

  it("counts thrown starts and opens a permanent circuit after three attempts", async () => {
    const manager = createSnapshotManager(
      {
        discord: {
          broken: managedStoppedAccount("keeps crashing"),
          healthy: {
            running: true,
            connected: true,
            enabled: true,
            configured: true,
          },
        },
        slack: {
          sibling: {
            running: true,
            connected: true,
            enabled: true,
            configured: true,
          },
        },
      },
      {
        startChannel: vi.fn(async () => {
          throw new Error("boot failed");
        }),
      },
    );
    const monitor = startDefaultMonitor(manager, {
      checkIntervalMs: 1_000,
      cooldownCycles: 0,
    });

    await vi.advanceTimersByTimeAsync(3_001);

    expect(manager.startChannel).toHaveBeenCalledTimes(3);
    expect(manager.startChannel).toHaveBeenNthCalledWith(1, "discord", "broken");
    expect(manager.startChannel).toHaveBeenNthCalledWith(2, "discord", "broken");
    expect(manager.startChannel).toHaveBeenNthCalledWith(3, "discord", "broken");
    expect(manager.stopChannel).not.toHaveBeenCalled();
    expect(manager.markChannelRestartExhausted).toHaveBeenCalledTimes(1);
    expect(manager.markChannelRestartExhausted).toHaveBeenCalledWith(
      "discord",
      "broken",
      expect.stringContaining("boot failed"),
    );

    await vi.advanceTimersByTimeAsync(61 * 60_000);
    expect(manager.startChannel).toHaveBeenCalledTimes(3);
    expect(manager.markChannelRestartExhausted).toHaveBeenCalledTimes(1);
    monitor.stop();
  });

  it("opens the terminal circuit immediately when stop times out and never starts a duplicate", async () => {
    const neverStops = new Promise<void>(() => {});
    const now = Date.now();
    const manager = createSnapshotManager(
      {
        whatsapp: {
          default: {
            running: true,
            connected: false,
            enabled: true,
            configured: true,
            lastStartAt: now - 300_000,
          },
        },
      },
      { stopChannel: vi.fn(() => neverStops) },
    );
    const monitor = startDefaultMonitor(manager, {
      checkIntervalMs: 1_000,
      cooldownCycles: 0,
      stopTimeoutMs: 100,
    });

    await vi.advanceTimersByTimeAsync(1_101);

    expect(manager.stopChannel).toHaveBeenCalledTimes(1);
    expect(manager.startChannel).not.toHaveBeenCalled();
    expect(manager.markChannelRestartExhausted).toHaveBeenCalledWith(
      "whatsapp",
      "default",
      expect.stringContaining("stop timed out"),
    );

    await vi.advanceTimersByTimeAsync(61 * 60_000);
    expect(manager.stopChannel).toHaveBeenCalledTimes(1);
    expect(manager.startChannel).not.toHaveBeenCalled();
    expect(manager.markChannelRestartExhausted).toHaveBeenCalledTimes(1);
    monitor.stop();
  });

  it("does not reset a failure episode for busy or startup-grace snapshots", async () => {
    let status: Partial<ChannelAccountSnapshot> = managedStoppedAccount("crashed");
    const manager = createMockChannelManager({
      getRuntimeSnapshot: vi.fn(() => snapshotWith({ discord: { default: status } })),
    });
    const monitor = startDefaultMonitor(manager, {
      checkIntervalMs: 1_000,
      cooldownCycles: 0,
      maxConsecutiveRestarts: 2,
    });

    await vi.advanceTimersByTimeAsync(1_001);
    status = {
      running: true,
      connected: false,
      enabled: true,
      configured: true,
      busy: true,
      activeRuns: 1,
      lastRunActivityAt: Date.now(),
    };
    await vi.advanceTimersByTimeAsync(1_000);
    status = managedStoppedAccount("crashed again");
    await vi.advanceTimersByTimeAsync(1_000);
    status = {
      running: true,
      connected: false,
      enabled: true,
      configured: true,
      lastStartAt: Date.now(),
    };
    await vi.advanceTimersByTimeAsync(1_000);
    status = managedStoppedAccount("still crashed");
    await vi.advanceTimersByTimeAsync(1_000);

    expect(manager.startChannel).toHaveBeenCalledTimes(2);
    expect(manager.markChannelRestartExhausted).toHaveBeenCalledTimes(1);
    monitor.stop();
  });

  it("resets a failure episode only after proven healthy or unmanaged state", async () => {
    let status: Partial<ChannelAccountSnapshot> = managedStoppedAccount("crashed");
    const manager = createMockChannelManager({
      getRuntimeSnapshot: vi.fn(() => snapshotWith({ discord: { default: status } })),
    });
    const monitor = startDefaultMonitor(manager, {
      checkIntervalMs: 1_000,
      cooldownCycles: 0,
      maxConsecutiveRestarts: 2,
    });

    await vi.advanceTimersByTimeAsync(1_001);
    status = { running: true, connected: true, enabled: true, configured: true };
    await vi.advanceTimersByTimeAsync(1_000);
    status = managedStoppedAccount("crashed again");
    await vi.advanceTimersByTimeAsync(1_000);
    status = { running: false, enabled: true, configured: false };
    await vi.advanceTimersByTimeAsync(1_000);
    status = managedStoppedAccount("crashed after reconfiguration");
    await vi.advanceTimersByTimeAsync(1_000);

    expect(manager.startChannel).toHaveBeenCalledTimes(3);
    expect(manager.markChannelRestartExhausted).not.toHaveBeenCalled();
    const restartLogs = logger.info.mock.calls
      .map(([message]) => String(message))
      .filter((message) => message.includes("health-monitor: restarting"));
    expect(restartLogs).toHaveLength(3);
    expect(restartLogs.every((message) => message.includes("attempt: 1/2"))).toBe(true);
    monitor.stop();
  });

  describe("the restart budget only parks what an operator has to fix", () => {
    // The rule 970d9ecd4 set at the IMAP layer, enforced here too: on mai on
    // 2026-09-13 the email account operator-slug went through three restarts in
    // forty minutes and was parked as restart-exhausted at 01:02:43, while the
    // channel's own ladder would still have been retrying a day later.
    function disconnectedWith(failureKind: string | null | undefined): Partial<ChannelAccountSnapshot> {
      return {
        running: true,
        connected: false,
        enabled: true,
        configured: true,
        lastError: "connection failed",
        ...(failureKind === undefined ? {} : { failureKind }),
      };
    }

    it("parks an account whose failure is an authentication one", async () => {
      const manager = createSnapshotManager({
        email: { operator-slug: disconnectedWith("authentication") },
      });
      const monitor = startDefaultMonitor(manager, {
        checkIntervalMs: 1_000,
        cooldownCycles: 0,
        maxConsecutiveRestarts: 2,
      });
      await vi.advanceTimersByTimeAsync(3_001);
      expect(manager.markChannelRestartExhausted).toHaveBeenCalledTimes(1);
      monitor.stop();
    });

    it("never parks an account whose failure is transient, and keeps restarting it", async () => {
      const manager = createSnapshotManager({
        email: { operator-slug: disconnectedWith("transient") },
      });
      const monitor = startDefaultMonitor(manager, {
        checkIntervalMs: 1_000,
        cooldownCycles: 0,
        maxConsecutiveRestarts: 2,
      });
      await vi.advanceTimersByTimeAsync(6_001);
      expect(manager.markChannelRestartExhausted).not.toHaveBeenCalled();
      expect((manager.startChannel as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(2);
      monitor.stop();
    });

    it("never parks an account the channel says has no classified failure", async () => {
      const manager = createSnapshotManager({
        email: { operator-slug: disconnectedWith(null) },
      });
      const monitor = startDefaultMonitor(manager, {
        checkIntervalMs: 1_000,
        cooldownCycles: 0,
        maxConsecutiveRestarts: 2,
      });
      await vi.advanceTimersByTimeAsync(6_001);
      expect(manager.markChannelRestartExhausted).not.toHaveBeenCalled();
      monitor.stop();
    });

    it("still parks a channel that publishes no classification at all", async () => {
      const manager = createSnapshotManager({
        discord: { default: disconnectedWith(undefined) },
      });
      const monitor = startDefaultMonitor(manager, {
        checkIntervalMs: 1_000,
        cooldownCycles: 0,
        maxConsecutiveRestarts: 2,
      });
      await vi.advanceTimersByTimeAsync(3_001);
      expect(manager.markChannelRestartExhausted).toHaveBeenCalledTimes(1);
      monitor.stop();
    });

    it("says once that it is backing off rather than parking, and names the failure kind", async () => {
      const manager = createSnapshotManager({
        email: { operator-slug: disconnectedWith("transient") },
      });
      const monitor = startDefaultMonitor(manager, {
        checkIntervalMs: 1_000,
        cooldownCycles: 0,
        maxConsecutiveRestarts: 2,
      });
      await vi.advanceTimersByTimeAsync(8_001);
      const backoffLogs = logger.warn.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.includes("rather than parking"));
      expect(backoffLogs).toHaveLength(1);
      expect(backoffLogs[0]).toContain("[email:operator-slug]");
      expect(backoffLogs[0]).toContain("failure kind: transient");
      expect(backoffLogs[0]).toContain("connection failed");
      monitor.stop();
    });

    it("names the account's own cause on the restart line", async () => {
      const manager = createSnapshotManager({
        email: { operator-slug: disconnectedWith("transient") },
      });
      const monitor = await startAndRunCheck(manager);
      const restartLogs = logger.info.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.includes("health-monitor: restarting"));
      expect(restartLogs).toHaveLength(1);
      expect(restartLogs[0]).toContain("connection failed");
      monitor.stop();
    });

    it("clears the backing-off notice once the account recovers, so a later episode says it again", async () => {
      let status: Partial<ChannelAccountSnapshot> = disconnectedWith("transient");
      const manager = createMockChannelManager({
        getRuntimeSnapshot: vi.fn(() => snapshotWith({ email: { operator-slug: status } })),
      });
      const monitor = startDefaultMonitor(manager, {
        checkIntervalMs: 1_000,
        cooldownCycles: 0,
        maxConsecutiveRestarts: 2,
      });
      await vi.advanceTimersByTimeAsync(4_001);
      status = { running: true, connected: true, enabled: true, configured: true, failureKind: null };
      await vi.advanceTimersByTimeAsync(1_000);
      status = disconnectedWith("transient");
      await vi.advanceTimersByTimeAsync(4_000);

      const backoffLogs = logger.warn.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.includes("rather than parking"));
      expect(backoffLogs).toHaveLength(2);
      monitor.stop();
    });
  });

  it("leaves a webhook account that reports itself connected alone", async () => {
    // Defect 2: a webhook-mode email account has no socket. Its health is the
    // route being bound, and once the runtime reports that as connected the
    // monitor must have nothing to do.
    const manager = createSnapshotManager({
      email: {
        probe: {
          running: true,
          connected: true,
          enabled: true,
          configured: true,
          healthState: "connected",
          failureKind: null,
        },
      },
    });
    await expectNoRestart(manager);
  });

  it("caps at 3 health-monitor restarts per channel per hour", async () => {
    const manager = createSnapshotManager({
      discord: {
        default: managedStoppedAccount("keeps crashing"),
      },
    });
    const monitor = startDefaultMonitor(manager, {
      checkIntervalMs: 1_000,
      cooldownCycles: 1,
      maxRestartsPerHour: 3,
      maxConsecutiveRestarts: 10,
    });
    await vi.advanceTimersByTimeAsync(5_001);
    expect(manager.startChannel).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(manager.startChannel).toHaveBeenCalledTimes(3);
    monitor.stop();
  });

  it("runs checks single-flight when restart work is still in progress", async () => {
    let releaseStart: (() => void) | undefined;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = () => resolve();
    });
    const manager = createSnapshotManager(
      {
        telegram: {
          default: managedStoppedAccount("stopped"),
        },
      },
      {
        startChannel: vi.fn(async () => {
          await startGate;
        }),
      },
    );
    const monitor = startDefaultMonitor(manager, { checkIntervalMs: 100, cooldownCycles: 0 });
    await vi.advanceTimersByTimeAsync(120);
    expect(manager.startChannel).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(manager.startChannel).toHaveBeenCalledTimes(1);
    releaseStart?.();
    await Promise.resolve();
    monitor.stop();
  });

  it("stops cleanly", async () => {
    const manager = createMockChannelManager();
    const monitor = startDefaultMonitor(manager);
    monitor.stop();
    expect(gateway.snapshot().jobs).toEqual([]);
    await vi.advanceTimersByTimeAsync(5_001);
    expect(manager.getRuntimeSnapshot).not.toHaveBeenCalled();
  });

  it("stops via abort signal", async () => {
    const manager = createMockChannelManager();
    const abort = new AbortController();
    const monitor = startDefaultMonitor(manager, { abortSignal: abort.signal });
    abort.abort();
    expect(gateway.snapshot().jobs).toEqual([]);
    await vi.advanceTimersByTimeAsync(5_001);
    expect(manager.getRuntimeSnapshot).not.toHaveBeenCalled();
    monitor.stop();
  });

  it("treats running channels without a connected field as healthy", async () => {
    const manager = createSnapshotManager({
      slack: {
        default: { running: true, enabled: true, configured: true },
      },
    });
    const monitor = await startAndRunCheck(manager);
    expect(manager.stopChannel).not.toHaveBeenCalled();
    monitor.stop();
  });

  describe("stale socket detection", () => {
    const STALE_THRESHOLD = 30 * 60_000;

    it("restarts a channel with no transport activity past the stale threshold", async () => {
      const now = Date.now();
      const manager = createConnectedSnapshotManager(
        "discord",
        runningConnectedAccount({
          lastStartAt: now - STALE_THRESHOLD - 60_000,
          lastTransportActivityAt: now - STALE_THRESHOLD - 30_000,
        }),
      );
      await expectRestartedChannel(manager, "discord");
    });

    it("skips channels with recent transport activity", async () => {
      const now = Date.now();
      const manager = createConnectedSnapshotManager(
        "discord",
        runningConnectedAccount({
          lastStartAt: now - STALE_THRESHOLD - 60_000,
          lastTransportActivityAt: now - 5_000,
        }),
      );
      await expectNoRestart(manager);
    });

    it("skips channels still within the startup grace window for stale detection", async () => {
      const now = Date.now();
      const manager = createConnectedSnapshotManager(
        "discord",
        runningConnectedAccount({
          lastStartAt: now - 5_000,
          lastTransportActivityAt: null,
        }),
      );
      await expectNoRestart(manager);
    });

    it("restarts a channel with no transport activity since connect past the stale threshold", async () => {
      const now = Date.now();
      const manager = createConnectedSnapshotManager(
        "discord",
        runningConnectedAccount({
          lastStartAt: now - STALE_THRESHOLD - 60_000,
          lastTransportActivityAt: now - STALE_THRESHOLD - 60_000,
        }),
      );
      await expectRestartedChannel(manager, "discord");
    });

    it("does not restart an idle Slack socket when app events are stale", async () => {
      const now = Date.now();
      const manager = createConnectedSnapshotManager(
        "slack",
        runningConnectedAccount({
          lastStartAt: now - STALE_THRESHOLD - 60_000,
          lastEventAt: now - STALE_THRESHOLD - 30_000,
        }),
      );
      await expectNoRestart(manager);
    });

    it("skips connected channels that do not report transport liveness", async () => {
      const now = Date.now();
      const manager = createSnapshotManager({
        telegram: {
          default: {
            running: true,
            connected: true,
            enabled: true,
            configured: true,
            lastStartAt: now - STALE_THRESHOLD - 60_000,
            lastTransportActivityAt: null,
          },
        },
      });
      await expectNoRestart(manager);
    });

    it("respects custom staleEventThresholdMs", async () => {
      const customThreshold = 10 * 60_000;
      const now = Date.now();
      const manager = createConnectedSnapshotManager(
        "discord",
        runningConnectedAccount({
          lastStartAt: now - customThreshold - 60_000,
          lastTransportActivityAt: now - customThreshold - 30_000,
        }),
      );
      const monitor = await startAndRunCheck(manager, {
        staleEventThresholdMs: customThreshold,
      });
      expect(manager.stopChannel).toHaveBeenCalledWith("discord", "default");
      expect(manager.startChannel).toHaveBeenCalledWith("discord", "default");
      monitor.stop();
    });
  });
});
