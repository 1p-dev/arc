import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RESTORE_HOLD_MARKER_PATH } from "../backup/restore-roots.js";
import { type ChannelId, type ChannelPlugin } from "../channels/plugins/types.js";
import { handleScopedChannelError } from "../infra/channel-error-boundary.js";
import { createSubsystemLogger, type SubsystemLogger, runtimeForLogger } from "../logging/subsystem.js";
import { createEmptyPluginRegistry, type PluginRegistry } from "../plugins/registry.js";
import { getActivePluginRegistry, setActivePluginRegistry } from "../plugins/runtime.js";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import { DEFAULT_ACCOUNT_ID } from "../routing/session-key.js";
import type { RuntimeEnv } from "../runtime.js";
import { createChannelManager } from "./server-channels.js";

const hoisted = vi.hoisted(() => {
  const computeBackoff = vi.fn((_policy: unknown, _attempt: number) => 10);
  const sleepWithAbort = vi.fn((ms: number, abortSignal?: AbortSignal) => {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => resolve(), ms);
      abortSignal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        },
        { once: true },
      );
    });
  });
  return { computeBackoff, sleepWithAbort };
});

vi.mock("../infra/backoff.js", () => ({
  computeBackoff: hoisted.computeBackoff,
  sleepWithAbort: hoisted.sleepWithAbort,
}));

type TestAccount = {
  accountId?: string;
  enabled?: boolean;
  configured?: boolean;
};

function createTestPlugin(params?: {
  id?: ChannelId;
  account?: TestAccount;
  startAccount?: NonNullable<ChannelPlugin<TestAccount>["gateway"]>["startAccount"];
  stopAccount?: NonNullable<ChannelPlugin<TestAccount>["gateway"]>["stopAccount"];
  notifyRestartExhausted?: NonNullable<ChannelPlugin<TestAccount>["gateway"]>["notifyRestartExhausted"];
  includeDescribeAccount?: boolean;
  resolveAccount?: ChannelPlugin<TestAccount>["config"]["resolveAccount"];
  isConfigured?: ChannelPlugin<TestAccount>["config"]["isConfigured"];
  accountIds?: string[];
}): ChannelPlugin<TestAccount> {
  const id = params?.id ?? "discord";
  const account = params?.account ?? { enabled: true, configured: true };
  const includeDescribeAccount = params?.includeDescribeAccount !== false;
  const config: ChannelPlugin<TestAccount>["config"] = {
    listAccountIds: () => params?.accountIds ?? [DEFAULT_ACCOUNT_ID],
    resolveAccount: params?.resolveAccount ?? (() => account),
    isEnabled: (resolved) => resolved.enabled !== false,
    ...(params?.isConfigured ? { isConfigured: params.isConfigured } : {}),
  };
  if (includeDescribeAccount) {
    config.describeAccount = (resolved) => ({
      accountId: resolved.accountId ?? DEFAULT_ACCOUNT_ID,
      enabled: resolved.enabled !== false,
      configured: resolved.configured !== false,
    });
  }
  const gateway: NonNullable<ChannelPlugin<TestAccount>["gateway"]> = {};
  if (params?.startAccount) {
    gateway.startAccount = params.startAccount;
  }
  if (params?.stopAccount) {
    gateway.stopAccount = params.stopAccount;
  }
  if (params?.notifyRestartExhausted) {
    gateway.notifyRestartExhausted = params.notifyRestartExhausted;
  }
  return {
    id,
    meta: {
      id,
      label: id,
      selectionLabel: id,
      docsPath: `/channels/${id}`,
      blurb: "test stub",
    },
    capabilities: { chatTypes: ["direct"] },
    config,
    gateway,
  };
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolvePromise = () => {};
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
}

function installTestRegistry(plugin: ChannelPlugin<TestAccount> | ChannelPlugin<TestAccount>[]) {
  const registry = createEmptyPluginRegistry();
  for (const entry of Array.isArray(plugin) ? plugin : [plugin]) {
    registry.channels.push({
      pluginId: entry.id,
      source: "test",
      plugin: entry,
    });
  }
  setActivePluginRegistry(registry);
}

function createManager(options?: {
  log?: SubsystemLogger;
  channelRuntime?: PluginRuntime["channel"];
  resolveChannelRuntime?: () => PluginRuntime["channel"];
  loadConfig?: () => Record<string, unknown>;
}) {
  const log = options?.log ?? createSubsystemLogger("gateway/server-channels-test");
  const channelLogs = { discord: log, slack: log } as Record<ChannelId, SubsystemLogger>;
  const runtime = runtimeForLogger(log);
  const channelRuntimeEnvs = { discord: runtime, slack: runtime } as unknown as Record<ChannelId, RuntimeEnv>;
  return createChannelManager({
    loadConfig: () => options?.loadConfig?.() ?? {},
    channelLogs,
    channelRuntimeEnvs,
    ...(options?.channelRuntime ? { channelRuntime: options.channelRuntime } : {}),
    ...(options?.resolveChannelRuntime ? { resolveChannelRuntime: options.resolveChannelRuntime } : {}),
  });
}

describe("server-channels auto restart", () => {
  let previousRegistry: PluginRegistry | null = null;

  beforeEach(() => {
    previousRegistry = getActivePluginRegistry();
    vi.useFakeTimers();
    hoisted.computeBackoff.mockClear();
    hoisted.sleepWithAbort.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    setActivePluginRegistry(previousRegistry ?? createEmptyPluginRegistry());
  });

  it("caps crash-loop restarts after max attempts", async () => {
    const recoveredLifetime = createDeferred();
    let recovered = false;
    const startAccount = vi.fn(() => {
      return recovered ? recoveredLifetime.promise : Promise.resolve();
    });
    installTestRegistry(
      createTestPlugin({
        startAccount,
      }),
    );
    const manager = createManager();

    await manager.startChannels();
    await vi.advanceTimersByTimeAsync(200);

    expect(startAccount).toHaveBeenCalledTimes(11);
    const snapshot = manager.getRuntimeSnapshot();
    const account = snapshot.channelAccounts.discord?.[DEFAULT_ACCOUNT_ID];
    expect(account).toMatchObject({
      running: false,
      reconnectAttempts: 10,
      healthState: "restart-exhausted",
      lastError: "channel stopped without reporting an error",
    });
    expect(hoisted.computeBackoff.mock.calls.map((call) => call[1])).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    await vi.advanceTimersByTimeAsync(61 * 60_000);
    expect(startAccount).toHaveBeenCalledTimes(11);

    recovered = true;
    await manager.startChannel("discord", DEFAULT_ACCOUNT_ID);
    expect(manager.getRuntimeSnapshot().channelAccounts.discord?.[DEFAULT_ACCOUNT_ID]).toMatchObject({
      running: true,
      reconnectAttempts: 0,
      healthState: undefined,
      lastError: null,
    });

    const stopTask = manager.stopChannel("discord", DEFAULT_ACCOUNT_ID);
    recoveredLifetime.resolve();
    await stopTask;
  });

  it("uses the supplied exhaustion diagnostic instead of a stale runtime error", async () => {
    installTestRegistry(
      createTestPlugin({
        isConfigured: () => false,
        startAccount: vi.fn(async () => {}),
      }),
    );
    const manager = createManager();

    await manager.startChannels();
    expect(manager.getRuntimeSnapshot().channelAccounts.discord?.default?.lastError).toBe("not configured");

    manager.markChannelRestartExhausted("discord", DEFAULT_ACCOUNT_ID, "health monitor stop timed out");

    expect(manager.getRuntimeSnapshot().channelAccounts.discord?.default).toMatchObject({
      healthState: "restart-exhausted",
      reconnectAttempts: 10,
      lastError: "health monitor stop timed out",
    });
  });

  it("tells the channel once when it parks an account, so the operator hears about it", async () => {
    // The gateway's own park used to be journal-only. On mai on 2026-09-14 the
    // email account was parked at 01:02:43 and nothing reached the operator's
    // chat, because the only notice lived on the IMAP layer's own park path.
    const notifyRestartExhausted = vi.fn(async () => {});
    installTestRegistry(
      createTestPlugin({
        startAccount: vi.fn(async () => {}),
        notifyRestartExhausted,
      }),
    );
    const manager = createManager();

    manager.markChannelRestartExhausted("discord", DEFAULT_ACCOUNT_ID, "gave up after 3 restarts");
    manager.markChannelRestartExhausted("discord", DEFAULT_ACCOUNT_ID, "gave up after 3 restarts");
    await vi.advanceTimersByTimeAsync(0);

    expect(notifyRestartExhausted).toHaveBeenCalledTimes(1);
    expect(notifyRestartExhausted).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: DEFAULT_ACCOUNT_ID, diagnostic: "gave up after 3 restarts" }),
    );
  });

  it("still parks the account when the notice throws", async () => {
    const notifyRestartExhausted = vi.fn(async () => {
      throw new Error("chat unavailable");
    });
    installTestRegistry(
      createTestPlugin({
        startAccount: vi.fn(async () => {}),
        notifyRestartExhausted,
      }),
    );
    const manager = createManager();

    manager.markChannelRestartExhausted("discord", DEFAULT_ACCOUNT_ID, "gave up");
    await vi.advanceTimersByTimeAsync(0);

    expect(notifyRestartExhausted).toHaveBeenCalledTimes(1);
    expect(manager.getRuntimeSnapshot().channelAccounts.discord?.default).toMatchObject({
      healthState: "restart-exhausted",
      lastError: "gave up",
    });
  });

  it("says so when a start is skipped because the account already has a task", async () => {
    // A silent no-op here is how a health-monitor restart could log
    // "restarting" and change nothing at all, with no line naming the reason.
    const lifetime = createDeferred();
    const log = createSubsystemLogger("gateway/server-channels-skip-test");
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    installTestRegistry(
      createTestPlugin({
        startAccount: vi.fn(() => lifetime.promise),
      }),
    );
    const manager = createManager({ log });

    await manager.startChannels();
    warn.mockClear();
    await manager.startChannel("discord", DEFAULT_ACCOUNT_ID);

    expect(warn.mock.calls.map(([message]) => String(message))).toContainEqual(
      expect.stringContaining("start skipped: the account already has a running task"),
    );
    lifetime.resolve();
    warn.mockRestore();
  });

  it("does not auto-restart after manual stop during backoff", async () => {
    const startAccount = vi.fn(async () => {});
    installTestRegistry(
      createTestPlugin({
        startAccount,
      }),
    );
    const manager = createManager();

    await manager.startChannels();
    vi.runAllTicks();
    await manager.stopChannel("discord", DEFAULT_ACCOUNT_ID);

    await vi.advanceTimersByTimeAsync(200);
    expect(startAccount).toHaveBeenCalledTimes(1);
  });

  it("keeps an async-unconfigured account stopped without disturbing a configured sibling", async () => {
    const healthyLifetime = createDeferred();
    const startAccount = vi.fn((ctx) => {
      expect(ctx.accountId).toBe("healthy");
      return healthyLifetime.promise;
    });
    const log = createSubsystemLogger("gateway/server-channels-unconfigured-test");
    const warnLog = vi.spyOn(log, "warn").mockImplementation(() => {});
    installTestRegistry(
      createTestPlugin({
        accountIds: ["missing", "healthy"],
        resolveAccount: (_cfg, accountId) => ({
          accountId: accountId ?? DEFAULT_ACCOUNT_ID,
          enabled: true,
          // Mimics a descriptor that mistakes an allocated credential path for
          // proof that credentials exist.
          configured: true,
        }),
        isConfigured: (account) => account.accountId === "healthy",
        startAccount,
      }),
    );
    const manager = createManager({
      log,
      loadConfig: () => ({ plugins: { allow: ["discord"] } }),
    });

    await manager.startChannels();

    expect(startAccount).toHaveBeenCalledTimes(1);
    for (let index = 0; index < 2; index += 1) {
      const accounts = manager.getRuntimeSnapshot().channelAccounts.discord;
      expect(accounts?.missing).toMatchObject({
        running: false,
        enabled: true,
        configured: false,
        lastError: "not configured",
      });
      expect(accounts?.healthy).toMatchObject({
        running: true,
        enabled: true,
        configured: true,
      });
    }
    expect(warnLog).toHaveBeenCalledTimes(1);
    expect(warnLog).toHaveBeenCalledWith(expect.stringContaining("[discord:missing]"));
    expect(warnLog).toHaveBeenCalledWith(expect.stringContaining("not configured"));

    const stopTask = manager.stopChannel("discord", "healthy");
    healthyLifetime.resolve();
    await stopTask;
  });

  it("marks enabled/configured when account descriptors omit them", () => {
    installTestRegistry(
      createTestPlugin({
        includeDescribeAccount: false,
      }),
    );
    const manager = createManager();
    const snapshot = manager.getRuntimeSnapshot();
    const account = snapshot.channelAccounts.discord?.[DEFAULT_ACCOUNT_ID];
    expect(account?.enabled).toBe(true);
    expect(account?.configured).toBe(true);
  });

  it("contains account resolution failures within the affected snapshot entry", () => {
    installTestRegistry([
      createTestPlugin({
        resolveAccount: () => {
          throw new Error("unresolved SecretRef");
        },
      }),
      createTestPlugin({ id: "slack" }),
    ]);
    const manager = createManager({
      loadConfig: () => ({ channels: { discord: { enabled: false } } }),
    });

    const snapshot = manager.getRuntimeSnapshot();

    expect(snapshot.channelAccounts.discord?.default).toMatchObject({
      enabled: false,
      configured: false,
      lastError: "account resolution failed: unresolved SecretRef",
    });
    expect(snapshot.channelAccounts.slack?.default).toMatchObject({
      enabled: true,
      configured: true,
    });
  });

  it("continues starting later channel plugins after one resolver fails", async () => {
    const slackStart = vi.fn(async () => {});
    installTestRegistry([
      createTestPlugin({
        resolveAccount: () => {
          throw new Error("unresolved SecretRef");
        },
      }),
      createTestPlugin({ id: "slack", startAccount: slackStart }),
    ]);
    const manager = createManager();

    await expect(manager.startChannels()).resolves.toBeUndefined();
    expect(slackStart).toHaveBeenCalledTimes(1);
  });

  it("quarantines a channel account whose detached work escapes its task", async () => {
    const brokenLifetime = createDeferred();
    const healthyLifetime = createDeferred();
    let brokenAbortSignal: AbortSignal | undefined;
    const startAccount = vi.fn((ctx) => {
      if (ctx.accountId === "broken-account") {
        brokenAbortSignal = ctx.abortSignal;
        queueMicrotask(() => {
          handleScopedChannelError(new Error("detached plugin failure"), "unhandledRejection");
        });
        return brokenLifetime.promise;
      }
      return healthyLifetime.promise;
    });
    installTestRegistry(
      createTestPlugin({
        accountIds: ["broken-account", "healthy-account"],
        startAccount,
      }),
    );
    const manager = createManager();

    await manager.startChannels();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const snapshot = manager.getRuntimeSnapshot();
    expect(brokenAbortSignal?.aborted).toBe(true);
    expect(snapshot.channelAccounts.discord?.["broken-account"]).toMatchObject({
      running: false,
      restartPending: false,
      healthState: "plugin-error",
      lastError: expect.stringContaining("detached plugin failure"),
    });
    expect(snapshot.channelAccounts.discord?.["healthy-account"]?.running).toBe(true);

    await vi.advanceTimersByTimeAsync(200);
    expect(startAccount).toHaveBeenCalledTimes(2);

    brokenLifetime.resolve();
    healthyLifetime.resolve();
  });

  it("passes channelRuntime through channel gateway context when provided", async () => {
    const channelRuntime = { marker: "channel-runtime" } as unknown as PluginRuntime["channel"];
    const startAccount = vi.fn(async (ctx) => {
      expect(ctx.channelRuntime).toBe(channelRuntime);
    });

    installTestRegistry(createTestPlugin({ startAccount }));
    const manager = createManager({ channelRuntime });

    await manager.startChannels();
    expect(startAccount).toHaveBeenCalledTimes(1);
  });

  it("deduplicates concurrent start requests for the same account", async () => {
    const startupGate = createDeferred();
    const isConfigured = vi.fn(async () => {
      await startupGate.promise;
      return true;
    });
    const startAccount = vi.fn(async () => {});

    installTestRegistry(createTestPlugin({ startAccount, isConfigured }));
    const manager = createManager();

    const firstStart = manager.startChannel("discord", DEFAULT_ACCOUNT_ID);
    const secondStart = manager.startChannel("discord", DEFAULT_ACCOUNT_ID);

    await Promise.resolve();
    expect(isConfigured).toHaveBeenCalledTimes(1);
    expect(startAccount).not.toHaveBeenCalled();

    startupGate.resolve();
    await Promise.all([firstStart, secondStart]);

    expect(startAccount).toHaveBeenCalledTimes(1);
  });

  it("cancels a pending startup when the account is stopped mid-boot", async () => {
    const startupGate = createDeferred();
    const isConfigured = vi.fn(async () => {
      await startupGate.promise;
      return true;
    });
    const startAccount = vi.fn(async () => {});

    installTestRegistry(createTestPlugin({ startAccount, isConfigured }));
    const manager = createManager();

    const startTask = manager.startChannel("discord", DEFAULT_ACCOUNT_ID);
    await Promise.resolve();

    const stopTask = manager.stopChannel("discord", DEFAULT_ACCOUNT_ID);
    startupGate.resolve();

    await Promise.all([startTask, stopTask]);

    expect(startAccount).not.toHaveBeenCalled();
  });

  it("still settles an aborted account task when config removal makes resolution fail", async () => {
    const abortObserved = createDeferred();
    const finishCleanup = createDeferred();
    let removed = false;
    let capturedSignal: AbortSignal | undefined;
    let taskSettled = false;
    const startAccount = vi.fn(async (ctx) => {
      capturedSignal = ctx.abortSignal;
      await new Promise<void>((resolve) => {
        ctx.abortSignal.addEventListener("abort", resolve, { once: true });
      });
      abortObserved.resolve();
      await finishCleanup.promise;
      taskSettled = true;
    });
    const stopAccount = vi.fn(async () => {});
    installTestRegistry(
      createTestPlugin({
        accountIds: ["removed-account"],
        startAccount,
        stopAccount,
        resolveAccount: () => {
          if (removed) {
            throw new Error("account removed from config");
          }
          return { enabled: true, configured: true };
        },
      }),
    );
    const manager = createManager();

    await manager.startChannels();
    removed = true;
    const stopTask = manager.stopChannel("discord");
    await abortObserved.promise;

    let stopSettled = false;
    void stopTask.then(() => {
      stopSettled = true;
    });
    await Promise.resolve();

    expect(stopSettled).toBe(false);
    expect(taskSettled).toBe(false);

    finishCleanup.resolve();
    await expect(stopTask).resolves.toBeUndefined();

    expect(capturedSignal?.aborted).toBe(true);
    expect(taskSettled).toBe(true);
    expect(stopAccount).not.toHaveBeenCalled();
    expect(manager.getRuntimeSnapshot().channelAccounts.discord?.["removed-account"]).toMatchObject({
      running: false,
      restartPending: false,
    });
  });

  it("settles and cleans up an aborted account task before propagating a stop hook failure", async () => {
    const abortObserved = createDeferred();
    const finishCleanup = createDeferred();
    const stopFailure = new Error("stop hook failed");
    let taskSettled = false;
    const startAccount = vi.fn(async (ctx) => {
      await new Promise<void>((resolve) => {
        ctx.abortSignal.addEventListener("abort", resolve, { once: true });
      });
      abortObserved.resolve();
      await finishCleanup.promise;
      taskSettled = true;
    });
    const stopAccount = vi.fn(async () => {
      throw stopFailure;
    });
    installTestRegistry(createTestPlugin({ startAccount, stopAccount }));
    const manager = createManager();

    await manager.startChannels();
    const stopTask = manager.stopChannel("discord");
    await abortObserved.promise;

    let stopOutcome: "pending" | "resolved" | "rejected" = "pending";
    void stopTask.then(
      () => {
        stopOutcome = "resolved";
      },
      () => {
        stopOutcome = "rejected";
      },
    );
    await Promise.resolve();

    expect(stopAccount).toHaveBeenCalledOnce();
    expect(stopOutcome).toBe("pending");
    expect(taskSettled).toBe(false);

    finishCleanup.resolve();
    await expect(stopTask).rejects.toBe(stopFailure);

    expect(stopOutcome).toBe("rejected");
    expect(taskSettled).toBe(true);
    expect(manager.getRuntimeSnapshot().channelAccounts.discord?.[DEFAULT_ACCOUNT_ID]).toMatchObject({
      running: false,
      restartPending: false,
    });
  });

  it("does not resolve channelRuntime until a channel starts", async () => {
    const channelRuntime = {
      marker: "lazy-channel-runtime",
    } as unknown as PluginRuntime["channel"];
    const resolveChannelRuntime = vi.fn(() => channelRuntime);
    const startAccount = vi.fn(async (ctx) => {
      expect(ctx.channelRuntime).toBe(channelRuntime);
    });

    installTestRegistry(createTestPlugin({ startAccount }));
    const manager = createManager({ resolveChannelRuntime });

    expect(resolveChannelRuntime).not.toHaveBeenCalled();

    void manager.getRuntimeSnapshot();
    expect(resolveChannelRuntime).not.toHaveBeenCalled();

    await manager.startChannels();

    expect(resolveChannelRuntime).toHaveBeenCalledTimes(1);
    expect(startAccount).toHaveBeenCalledTimes(1);
  });

  it("reuses plugin account resolution for health monitor overrides", () => {
    installTestRegistry(
      createTestPlugin({
        resolveAccount: (cfg, accountId) => {
          const accounts = (
            cfg as {
              channels?: {
                discord?: {
                  accounts?: Record<string, TestAccount & { healthMonitor?: { enabled?: boolean } }>;
                };
              };
            }
          ).channels?.discord?.accounts;
          if (!accounts) {
            return { enabled: true, configured: true };
          }
          const direct = accounts[accountId ?? DEFAULT_ACCOUNT_ID];
          if (direct) {
            return direct;
          }
          const normalized = (accountId ?? DEFAULT_ACCOUNT_ID).toLowerCase().replaceAll(" ", "-");
          const matchKey = Object.keys(accounts).find((key) => key.toLowerCase().replaceAll(" ", "-") === normalized);
          return matchKey ? (accounts[matchKey] ?? { enabled: true, configured: true }) : {};
        },
      }),
    );

    const manager = createManager({
      loadConfig: () => ({
        channels: {
          discord: {
            accounts: {
              "Router D": {
                enabled: true,
                configured: true,
                healthMonitor: { enabled: false },
              },
            },
          },
        },
      }),
    });

    expect(manager.isHealthMonitorEnabled("discord", "router-d")).toBe(false);
  });

  it("falls back to channel-level health monitor overrides when account resolution omits them", () => {
    installTestRegistry(
      createTestPlugin({
        resolveAccount: () => ({
          enabled: true,
          configured: true,
        }),
      }),
    );

    const manager = createManager({
      loadConfig: () => ({
        channels: {
          discord: {
            healthMonitor: { enabled: false },
          },
        },
      }),
    });

    expect(manager.isHealthMonitorEnabled("discord", DEFAULT_ACCOUNT_ID)).toBe(false);
  });

  it("uses raw account config overrides when resolvers omit health monitor fields", () => {
    installTestRegistry(
      createTestPlugin({
        resolveAccount: () => ({
          enabled: true,
          configured: true,
        }),
      }),
    );

    const manager = createManager({
      loadConfig: () => ({
        channels: {
          discord: {
            accounts: {
              [DEFAULT_ACCOUNT_ID]: {
                healthMonitor: { enabled: false },
              },
            },
          },
        },
      }),
    });

    expect(manager.isHealthMonitorEnabled("discord", DEFAULT_ACCOUNT_ID)).toBe(false);
  });

  it("fails closed when account resolution throws during health monitor gating", () => {
    installTestRegistry(
      createTestPlugin({
        resolveAccount: () => {
          throw new Error("unresolved SecretRef");
        },
      }),
    );

    const manager = createManager();

    expect(manager.isHealthMonitorEnabled("discord", DEFAULT_ACCOUNT_ID)).toBe(false);
  });

  it("does not treat an empty account id as the default account when matching raw overrides", () => {
    installTestRegistry(
      createTestPlugin({
        resolveAccount: () => ({
          enabled: true,
          configured: true,
        }),
      }),
    );

    const manager = createManager({
      loadConfig: () => ({
        channels: {
          discord: {
            accounts: {
              default: {
                healthMonitor: { enabled: false },
              },
            },
          },
        },
      }),
    });

    expect(manager.isHealthMonitorEnabled("discord", "")).toBe(true);
  });
});

describe("server-channels while a restore waits for Go live", () => {
  let previousRegistry: PluginRegistry | null = null;
  let stateDir: string;
  let previousStateDir: string | undefined;

  beforeEach(() => {
    previousRegistry = getActivePluginRegistry();
    previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
    stateDir = mkdtempSync(join(tmpdir(), "channels-hold-"));
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
  });

  afterEach(() => {
    setActivePluginRegistry(previousRegistry ?? createEmptyPluginRegistry());
    if (previousStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
    }
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("starts no account, whatever the config says, until the hold marker is gone", async () => {
    mkdirSync(join(stateDir, ".restore"), { recursive: true });
    writeFileSync(join(stateDir, RESTORE_HOLD_MARKER_PATH), "{}\n");
    const lifetime = createDeferred();
    const startAccount = vi.fn(() => lifetime.promise);
    installTestRegistry(createTestPlugin({ startAccount }));
    const manager = createManager();

    await manager.startChannels();
    expect(startAccount).not.toHaveBeenCalled();

    rmSync(join(stateDir, RESTORE_HOLD_MARKER_PATH));
    await manager.startChannels();
    expect(startAccount).toHaveBeenCalledOnce();

    const stopTask = manager.stopChannel("discord", DEFAULT_ACCOUNT_ID);
    lifetime.resolve();
    await stopTask;
  });
});
