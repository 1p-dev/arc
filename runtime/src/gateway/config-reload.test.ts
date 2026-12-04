import chokidar from "chokidar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listChannelPlugins } from "../channels/plugins/index.js";
import type { ChannelPlugin } from "../channels/plugins/types.js";
import type { ConfigFileSnapshot, PlayerOneConfig } from "../config/config.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { createTestRegistry } from "../test-utils/channel-plugins.js";
import {
  buildGatewayReloadPlan,
  diffConfigPaths,
  resolveGatewayReloadSettings,
  startGatewayConfigReloader,
} from "./config-reload.js";

describe("diffConfigPaths", () => {
  it("captures nested config changes", () => {
    const prev = { hooks: { gmail: { account: "a" } } };
    const next = { hooks: { gmail: { account: "b" } } };
    const paths = diffConfigPaths(prev, next);
    expect(paths).toContain("hooks.gmail.account");
  });

  it("captures array changes", () => {
    const prev = { messages: { groupChat: { mentionPatterns: ["a"] } } };
    const next = { messages: { groupChat: { mentionPatterns: ["b"] } } };
    const paths = diffConfigPaths(prev, next);
    expect(paths).toContain("messages.groupChat.mentionPatterns");
  });

  it("does not report unchanged arrays of objects as changed", () => {
    const prev = {
      memory: {
        qmd: {
          paths: [{ path: "~/docs", pattern: "**/*.md", name: "docs" }],
          scope: {
            rules: [{ when: { channel: "slack" }, include: ["docs"] }],
          },
        },
      },
    };
    const next = {
      memory: {
        qmd: {
          paths: [{ path: "~/docs", pattern: "**/*.md", name: "docs" }],
          scope: {
            rules: [{ when: { channel: "slack" }, include: ["docs"] }],
          },
        },
      },
    };
    expect(diffConfigPaths(prev, next)).toEqual([]);
  });

  it("reports changed arrays of objects", () => {
    const prev = {
      memory: {
        qmd: {
          paths: [{ path: "~/docs", pattern: "**/*.md", name: "docs" }],
        },
      },
    };
    const next = {
      memory: {
        qmd: {
          paths: [{ path: "~/docs", pattern: "**/*.txt", name: "docs" }],
        },
      },
    };
    expect(diffConfigPaths(prev, next)).toContain("memory.qmd.paths");
  });
});

describe("buildGatewayReloadPlan", () => {
  const emptyRegistry = createTestRegistry([]);
  const telegramPlugin: ChannelPlugin = {
    id: "telegram",
    meta: {
      id: "telegram",
      label: "Telegram",
      selectionLabel: "Telegram",
      docsPath: "/channels/telegram",
      blurb: "test",
    },
    capabilities: { chatTypes: ["direct"] },
    config: {
      listAccountIds: () => [],
      resolveAccount: () => ({}),
    },
    reload: { configPrefixes: ["channels.telegram"] },
  };
  const whatsappPlugin: ChannelPlugin = {
    id: "whatsapp",
    meta: {
      id: "whatsapp",
      label: "WhatsApp",
      selectionLabel: "WhatsApp",
      docsPath: "/channels/whatsapp",
      blurb: "test",
    },
    capabilities: { chatTypes: ["direct"] },
    config: {
      listAccountIds: () => [],
      resolveAccount: () => ({}),
    },
    reload: { configPrefixes: ["web"], noopPrefixes: ["channels.whatsapp"] },
  };
  const registry = createTestRegistry([
    { pluginId: "telegram", plugin: telegramPlugin, source: "test" },
    { pluginId: "whatsapp", plugin: whatsappPlugin, source: "test" },
  ]);

  beforeEach(() => {
    setActivePluginRegistry(registry);
  });

  afterEach(() => {
    setActivePluginRegistry(emptyRegistry);
  });

  it("marks gateway changes as restart required", () => {
    const plan = buildGatewayReloadPlan(["gateway.port"]);
    expect(plan.restartGateway).toBe(true);
    expect(plan.restartReasons).toContain("gateway.port");
  });

  it("applies MCP server and signed-request destination changes without a restart", () => {
    // Both are read from the live snapshot where they are used; on mai the
    // default restart took the gateway down when the operator saved Meme.
    const plan = buildGatewayReloadPlan(["mcp.servers.meme.url", "signedRequests.destinations.meme.enabled"]);
    expect(plan.restartGateway).toBe(false);
    expect(plan.restartReasons).toEqual([]);
  });

  it("restarts the Gmail watcher for hooks.gmail changes", () => {
    const plan = buildGatewayReloadPlan(["hooks.gmail.account"]);
    expect(plan.restartGateway).toBe(false);
    expect(plan.restartGmailWatcher).toBe(true);
    expect(plan.reloadHooks).toBe(true);
  });

  it("restarts providers when provider config prefixes change", () => {
    const changedPaths = ["web.enabled", "channels.telegram.botToken"];
    const plan = buildGatewayReloadPlan(changedPaths);
    expect(plan.restartGateway).toBe(false);
    const expected = new Set(
      listChannelPlugins()
        .filter((plugin) =>
          (plugin.reload?.configPrefixes ?? []).some((prefix) =>
            changedPaths.some((path) => path === prefix || path.startsWith(`${prefix}.`)),
          ),
        )
        .map((plugin) => plugin.id),
    );
    expect(expected.size).toBeGreaterThan(0);
    expect(plan.restartChannels).toEqual(expected);
  });

  it("restarts heartbeat when model-related config changes", () => {
    const plan = buildGatewayReloadPlan(["models.providers.openai.models", "agents.defaults.model"]);
    expect(plan.restartGateway).toBe(false);
    expect(plan.restartSentry).toBe(true);
    expect(plan.hotReasons).toEqual(
      expect.arrayContaining(["models.providers.openai.models", "agents.defaults.model"]),
    );
  });

  it("restarts heartbeat when agents.defaults.models allowlist changes", () => {
    const plan = buildGatewayReloadPlan(["agents.defaults.models"]);
    expect(plan.restartGateway).toBe(false);
    expect(plan.restartSentry).toBe(true);
    expect(plan.hotReasons).toContain("agents.defaults.models");
    expect(plan.noopPaths).toEqual([]);
  });

  it("resets model catalog cache when models.providers changes", () => {
    const plan = buildGatewayReloadPlan(["models.providers.cloud-ollama"]);
    expect(plan.restartGateway).toBe(false);
    expect(plan.resetModelCatalog).toBe(true);
    expect(plan.restartSentry).toBe(true);
    expect(plan.hotReasons).toContain("models.providers.cloud-ollama");
  });

  it("hot-reloads health monitor when channelHealthCheckMinutes changes", () => {
    const plan = buildGatewayReloadPlan(["gateway.channelHealthCheckMinutes"]);
    expect(plan.restartGateway).toBe(false);
    expect(plan.restartHealthMonitor).toBe(true);
    expect(plan.hotReasons).toContain("gateway.channelHealthCheckMinutes");
  });

  it("treats the old seat-key switch as no-op: nothing reads it, so changing it never restarts the gateway", () => {
    const plan = buildGatewayReloadPlan(["gateway.apiKeys.seatKeys"]);
    expect(plan.restartGateway).toBe(false);
    expect(plan.noopPaths).toContain("gateway.apiKeys.seatKeys");
  });

  it("treats gateway.remote as no-op", () => {
    const plan = buildGatewayReloadPlan(["gateway.remote.url"]);
    expect(plan.restartGateway).toBe(false);
    expect(plan.noopPaths).toContain("gateway.remote.url");
  });

  it("treats secrets config changes as no-op for gateway restart planning", () => {
    const plan = buildGatewayReloadPlan(["secrets.providers.default.path"]);
    expect(plan.restartGateway).toBe(false);
    expect(plan.noopPaths).toContain("secrets.providers.default.path");
  });

  it("treats diagnostics.stuckSessionWarnMs as no-op for gateway restart planning", () => {
    const plan = buildGatewayReloadPlan(["diagnostics.stuckSessionWarnMs"]);
    expect(plan.restartGateway).toBe(false);
    expect(plan.noopPaths).toContain("diagnostics.stuckSessionWarnMs");
  });

  it("treats the prompt-capture switch as no-op, so the toggle does not restart the runtime", () => {
    // The Settings toggle writes this through config.patch, and a patch whose
    // plan demands a restart re-execs the runtime. Nothing caches the switch --
    // both graphs re-read it -- so the change is live without one.
    const plan = buildGatewayReloadPlan(["diagnostics.promptCapture"]);
    expect(plan.restartGateway).toBe(false);
    expect(plan.noopPaths).toContain("diagnostics.promptCapture");
    // CONTROL: the rule is the exact path and not a `diagnostics` catch-all --
    // an unclassified sibling still restarts, which is what the default does.
    expect(buildGatewayReloadPlan(["diagnostics.otel"]).restartGateway).toBe(true);
  });

  it("treats diagnostics.reportOwner as no-op for gateway restart planning", () => {
    const plan = buildGatewayReloadPlan(["diagnostics.reportOwner"]);
    expect(plan.restartGateway).toBe(false);
    expect(plan.noopPaths).toContain("diagnostics.reportOwner");
  });

  it("defaults unknown paths to restart", () => {
    const plan = buildGatewayReloadPlan(["unknownField"]);
    expect(plan.restartGateway).toBe(true);
  });

  it.each([
    {
      path: "gateway.channelHealthCheckMinutes",
      expectRestartGateway: false,
      expectHotPath: "gateway.channelHealthCheckMinutes",
      expectRestartHealthMonitor: true,
    },
    {
      path: "hooks.gmail.account",
      expectRestartGateway: false,
      expectHotPath: "hooks.gmail.account",
      expectRestartGmailWatcher: true,
      expectReloadHooks: true,
    },
    {
      path: "gateway.remote.url",
      expectRestartGateway: false,
      expectNoopPath: "gateway.remote.url",
    },
    {
      path: "unknownField",
      expectRestartGateway: true,
      expectRestartReason: "unknownField",
    },
  ])("classifies reload path: $path", (testCase) => {
    const plan = buildGatewayReloadPlan([testCase.path]);
    expect(plan.restartGateway).toBe(testCase.expectRestartGateway);
    if (testCase.expectHotPath) {
      expect(plan.hotReasons).toContain(testCase.expectHotPath);
    }
    if (testCase.expectNoopPath) {
      expect(plan.noopPaths).toContain(testCase.expectNoopPath);
    }
    if (testCase.expectRestartReason) {
      expect(plan.restartReasons).toContain(testCase.expectRestartReason);
    }
    if (testCase.expectRestartHealthMonitor) {
      expect(plan.restartHealthMonitor).toBe(true);
    }
    if (testCase.expectRestartGmailWatcher) {
      expect(plan.restartGmailWatcher).toBe(true);
    }
    if (testCase.expectReloadHooks) {
      expect(plan.reloadHooks).toBe(true);
    }
  });
});

describe("resolveGatewayReloadSettings", () => {
  it("uses defaults when unset", () => {
    const settings = resolveGatewayReloadSettings({});
    expect(settings.mode).toBe("hybrid");
    expect(settings.debounceMs).toBe(300);
  });
});

type WatcherHandler = () => void;
type WatcherEvent = "add" | "change" | "unlink" | "error";

function createWatcherMock() {
  const handlers = new Map<WatcherEvent, WatcherHandler[]>();
  return {
    on(event: WatcherEvent, handler: WatcherHandler) {
      const existing = handlers.get(event) ?? [];
      existing.push(handler);
      handlers.set(event, existing);
      return this;
    },
    emit(event: WatcherEvent) {
      for (const handler of handlers.get(event) ?? []) {
        handler();
      }
    },
    close: vi.fn(async () => {}),
  };
}

function makeSnapshot(partial: Partial<ConfigFileSnapshot> = {}): ConfigFileSnapshot {
  return {
    path: "/tmp/1p.json",
    exists: true,
    raw: "{}",
    parsed: {},
    resolved: {},
    valid: true,
    config: {},
    issues: [],
    warnings: [],
    legacyIssues: [],
    ...partial,
  };
}

function createReloaderHarness(
  readSnapshot: () => Promise<ConfigFileSnapshot>,
  initialSourceConfig: PlayerOneConfig = { gateway: { reload: { debounceMs: 0 } } },
) {
  const watcher = createWatcherMock();
  vi.spyOn(chokidar, "watch").mockReturnValue(watcher as unknown as never);
  const onHotReload = vi.fn(
    async (_plan: ReturnType<typeof buildGatewayReloadPlan>, _nextConfig: PlayerOneConfig) => {},
  );
  const onRestart = vi.fn();
  const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  const reloader = startGatewayConfigReloader({
    initialSourceConfig,
    readSnapshot,
    onHotReload,
    onRestart,
    log,
    watchPath: "/tmp/1p.json",
  });
  return { watcher, onHotReload, onRestart, log, reloader };
}

function createSlackReloadRegistry() {
  const slackPlugin: ChannelPlugin = {
    id: "slack",
    meta: {
      id: "slack",
      label: "Slack",
      selectionLabel: "Slack",
      docsPath: "/channels/slack",
      blurb: "test",
    },
    capabilities: { chatTypes: ["direct"] },
    config: {
      listAccountIds: () => [],
      resolveAccount: () => ({}),
    },
    reload: { configPrefixes: ["channels.slack"] },
  };
  return createTestRegistry([{ pluginId: "slack", plugin: slackPlugin, source: "test" }]);
}

describe("startGatewayConfigReloader", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("uses a source-shaped reload baseline for unchanged SecretRefs and omitted defaults", async () => {
    const initialSourceConfig = {
      gateway: { reload: { debounceMs: 0 } },
      models: {
        providers: {
          openai: {
            baseUrl: "https://api.openai.com/v1",
            apiKey: { source: "env" as const, provider: "default", id: "OPENAI_API_KEY" },
            models: [],
          },
        },
      },
    };
    const readSnapshot = vi.fn<() => Promise<ConfigFileSnapshot>>().mockResolvedValue(
      makeSnapshot({
        config: structuredClone(initialSourceConfig),
        hash: "unchanged-source",
      }),
    );
    const { watcher, onHotReload, onRestart, log, reloader } = createReloaderHarness(readSnapshot, initialSourceConfig);

    watcher.emit("change");
    await vi.runOnlyPendingTimersAsync();

    expect(onHotReload).not.toHaveBeenCalled();
    expect(onRestart).not.toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalledWith(expect.stringContaining("config change detected"));

    await reloader.stop();
  });

  it("retries missing snapshots and reloads once config file reappears", async () => {
    const readSnapshot = vi
      .fn<() => Promise<ConfigFileSnapshot>>()
      .mockResolvedValueOnce(makeSnapshot({ exists: false, raw: null, hash: "missing-1" }))
      .mockResolvedValueOnce(
        makeSnapshot({
          config: {
            gateway: { reload: { debounceMs: 0 } },
            hooks: { enabled: true },
          },
          hash: "next-1",
        }),
      );
    const { watcher, onHotReload, onRestart, log, reloader } = createReloaderHarness(readSnapshot);

    watcher.emit("unlink");
    await vi.runOnlyPendingTimersAsync();
    await vi.advanceTimersByTimeAsync(150);

    expect(readSnapshot).toHaveBeenCalledTimes(2);
    expect(onHotReload).toHaveBeenCalledTimes(1);
    expect(onRestart).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith("config reload retry (1/2): config file not found");
    expect(log.warn).not.toHaveBeenCalledWith("config reload skipped (config file not found)");

    await reloader.stop();
  });

  it("caps missing-file retries and skips reload after retry budget is exhausted", async () => {
    const readSnapshot = vi
      .fn<() => Promise<ConfigFileSnapshot>>()
      .mockResolvedValue(makeSnapshot({ exists: false, raw: null, hash: "missing" }));
    const { watcher, onHotReload, onRestart, log, reloader } = createReloaderHarness(readSnapshot);

    watcher.emit("unlink");
    await vi.runAllTimersAsync();

    expect(readSnapshot).toHaveBeenCalledTimes(3);
    expect(onHotReload).not.toHaveBeenCalled();
    expect(onRestart).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith("config reload skipped (config file not found)");

    await reloader.stop();
  });

  it("retries the same snapshot after restart preflight fails", async () => {
    const nextConfig = {
      gateway: { reload: { debounceMs: 0 }, port: 18790 },
    } satisfies PlayerOneConfig;
    const readSnapshot = vi
      .fn<() => Promise<ConfigFileSnapshot>>()
      .mockResolvedValueOnce(
        makeSnapshot({
          config: nextConfig,
          hash: "restart-1",
        }),
      )
      .mockResolvedValueOnce(
        makeSnapshot({
          config: structuredClone(nextConfig),
          hash: "restart-2",
        }),
      );
    const { watcher, onHotReload, onRestart, log, reloader } = createReloaderHarness(readSnapshot);
    onRestart.mockRejectedValueOnce(new Error("restart-check failed"));
    onRestart.mockResolvedValueOnce(undefined);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      watcher.emit("change");
      await vi.runOnlyPendingTimersAsync();
      await Promise.resolve();

      expect(onHotReload).not.toHaveBeenCalled();
      expect(onRestart).toHaveBeenCalledTimes(1);
      expect(log.error).toHaveBeenCalledWith("config restart failed: Error: restart-check failed");
      expect(unhandled).toEqual([]);

      watcher.emit("change");
      await vi.runOnlyPendingTimersAsync();
      await Promise.resolve();

      expect(onRestart).toHaveBeenCalledTimes(2);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await reloader.stop();
    }
  });

  it("retries the same snapshot after hot reload fails", async () => {
    const nextConfig = {
      gateway: { reload: { debounceMs: 0 } },
      hooks: { enabled: true },
    } satisfies PlayerOneConfig;
    const readSnapshot = vi
      .fn<() => Promise<ConfigFileSnapshot>>()
      .mockResolvedValue(makeSnapshot({ config: nextConfig, hash: "hot-retry" }));
    const { watcher, onHotReload, log, reloader } = createReloaderHarness(readSnapshot);
    onHotReload.mockRejectedValueOnce(new Error("temporary apply failure"));

    watcher.emit("change");
    await vi.runOnlyPendingTimersAsync();
    expect(onHotReload).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith("config reload failed: Error: temporary apply failure");

    watcher.emit("change");
    await vi.runOnlyPendingTimersAsync();
    expect(onHotReload).toHaveBeenCalledTimes(2);

    await reloader.stop();
  });

  describe("direct channel source writes", () => {
    beforeEach(() => {
      setActivePluginRegistry(createSlackReloadRegistry());
    });

    afterEach(() => {
      setActivePluginRegistry(createTestRegistry([]));
    });

    it("hot-reloads Slack once and absorbs the matching watcher event", async () => {
      const initialSourceConfig: PlayerOneConfig = {
        gateway: { reload: { debounceMs: 0 } },
        channels: {},
      };
      const sourceConfig: PlayerOneConfig = {
        gateway: { reload: { debounceMs: 0 } },
        channels: { slack: { enabled: true, botToken: "test-token" } },
      };
      const readSnapshot = vi
        .fn<() => Promise<ConfigFileSnapshot>>()
        .mockResolvedValue(makeSnapshot({ config: sourceConfig }));
      const { watcher, onHotReload, onRestart, reloader } = createReloaderHarness(readSnapshot, initialSourceConfig);

      await expect(
        reloader.applyChannelSourceConfig({
          previousSourceConfig: initialSourceConfig,
          sourceConfig,
        }),
      ).resolves.toBe(true);

      expect(onHotReload).toHaveBeenCalledTimes(1);
      const [plan, appliedConfig] = onHotReload.mock.calls[0];
      expect(plan.restartGateway).toBe(false);
      expect(plan.restartChannels).toEqual(new Set(["slack"]));
      expect(appliedConfig).toBe(sourceConfig);
      expect(onRestart).not.toHaveBeenCalled();

      watcher.emit("change");
      await vi.runOnlyPendingTimersAsync();

      expect(onHotReload).toHaveBeenCalledTimes(1);
      expect(onRestart).not.toHaveBeenCalled();
      await reloader.stop();
    });

    it.each([
      {
        name: "non-channel",
        sourceConfig: {
          gateway: { reload: { debounceMs: 0 } },
          channels: {},
          models: { mode: "merge" as const },
        } satisfies PlayerOneConfig,
      },
      {
        name: "mixed channel and non-channel",
        sourceConfig: {
          gateway: { reload: { debounceMs: 0 } },
          channels: { slack: { enabled: true } },
          models: { mode: "merge" as const },
        } satisfies PlayerOneConfig,
      },
    ])("rejects a $name write without advancing the watcher baseline", async ({ sourceConfig }) => {
      const initialSourceConfig: PlayerOneConfig = {
        gateway: { reload: { debounceMs: 0 } },
        channels: {},
      };
      const readSnapshot = vi
        .fn<() => Promise<ConfigFileSnapshot>>()
        .mockResolvedValue(makeSnapshot({ config: sourceConfig }));
      const { watcher, onHotReload, onRestart, reloader } = createReloaderHarness(readSnapshot, initialSourceConfig);

      await expect(
        reloader.applyChannelSourceConfig({
          previousSourceConfig: initialSourceConfig,
          sourceConfig,
        }),
      ).resolves.toBe(false);
      expect(onHotReload).not.toHaveBeenCalled();
      expect(onRestart).not.toHaveBeenCalled();

      watcher.emit("change");
      await vi.runOnlyPendingTimersAsync();

      expect(onHotReload).toHaveBeenCalledTimes(1);
      expect(onRestart).not.toHaveBeenCalled();
      await reloader.stop();
    });

    it("applies a channel write while retaining an earlier non-channel watcher delta", async () => {
      const initialSourceConfig: PlayerOneConfig = {
        gateway: { reload: { debounceMs: 0 } },
        channels: {},
        models: { mode: "merge" },
      };
      const previousSourceConfig: PlayerOneConfig = {
        gateway: { reload: { debounceMs: 0 } },
        channels: {},
        models: { mode: "replace" },
      };
      const sourceConfig: PlayerOneConfig = {
        gateway: { reload: { debounceMs: 0 } },
        channels: { slack: { enabled: true } },
        models: { mode: "replace" },
      };
      const readSnapshot = vi
        .fn<() => Promise<ConfigFileSnapshot>>()
        .mockResolvedValue(makeSnapshot({ config: sourceConfig }));
      const { watcher, onHotReload, onRestart, reloader } = createReloaderHarness(readSnapshot, initialSourceConfig);

      await expect(reloader.applyChannelSourceConfig({ previousSourceConfig, sourceConfig })).resolves.toBe(true);
      expect(onHotReload).toHaveBeenCalledTimes(1);
      expect(onHotReload.mock.calls[0]?.[0].changedPaths).toEqual(["channels.slack"]);

      watcher.emit("change");
      await vi.runOnlyPendingTimersAsync();

      expect(onHotReload).toHaveBeenCalledTimes(2);
      expect(onHotReload.mock.calls[1]?.[0].changedPaths).toEqual(["models.mode"]);
      expect(onRestart).not.toHaveBeenCalled();
      await reloader.stop();
    });

    it("leaves reload.mode=off channel writes to the generic runtime refresh", async () => {
      const initialSourceConfig: PlayerOneConfig = {
        gateway: { reload: { mode: "off", debounceMs: 0 } },
        channels: {},
      };
      const sourceConfig: PlayerOneConfig = {
        gateway: { reload: { mode: "off", debounceMs: 0 } },
        channels: { slack: { enabled: true } },
      };
      const readSnapshot = vi
        .fn<() => Promise<ConfigFileSnapshot>>()
        .mockResolvedValue(makeSnapshot({ config: sourceConfig }));
      const { watcher, onHotReload, onRestart, log, reloader } = createReloaderHarness(
        readSnapshot,
        initialSourceConfig,
      );

      await expect(
        reloader.applyChannelSourceConfig({
          previousSourceConfig: initialSourceConfig,
          sourceConfig,
        }),
      ).resolves.toBe(false);
      expect(onHotReload).not.toHaveBeenCalled();
      expect(log.info).not.toHaveBeenCalledWith(expect.stringContaining("config change detected"));

      watcher.emit("change");
      await vi.runOnlyPendingTimersAsync();

      expect(log.info).toHaveBeenCalledWith(expect.stringContaining("config change detected"));
      expect(log.info).toHaveBeenCalledWith("config reload disabled (gateway.reload.mode=off)");
      expect(onHotReload).not.toHaveBeenCalled();
      expect(onRestart).not.toHaveBeenCalled();
      await reloader.stop();
    });

    it("serializes a direct channel write behind an in-flight watcher reload", async () => {
      vi.useRealTimers();
      const initialSourceConfig: PlayerOneConfig = {
        gateway: { reload: { debounceMs: 0 } },
        channels: {},
      };
      const sourceConfig: PlayerOneConfig = {
        gateway: { reload: { debounceMs: 0 } },
        channels: { slack: { enabled: true } },
      };
      const readSnapshot = vi
        .fn<() => Promise<ConfigFileSnapshot>>()
        .mockResolvedValue(makeSnapshot({ config: sourceConfig }));
      const { watcher, onHotReload, onRestart, reloader } = createReloaderHarness(readSnapshot, initialSourceConfig);
      let releaseHotReload!: () => void;
      let markHotReloadStarted!: () => void;
      const hotReloadStarted = new Promise<void>((resolve) => {
        markHotReloadStarted = resolve;
      });
      const holdHotReload = new Promise<void>((resolve) => {
        releaseHotReload = resolve;
      });
      onHotReload.mockImplementationOnce(async () => {
        markHotReloadStarted();
        await holdHotReload;
      });

      watcher.emit("change");
      await hotReloadStarted;

      let directSettled = false;
      const directWrite = reloader
        .applyChannelSourceConfig({ previousSourceConfig: initialSourceConfig, sourceConfig })
        .then((handled) => {
          directSettled = true;
          return handled;
        });
      await Promise.resolve();
      expect(directSettled).toBe(false);

      releaseHotReload();
      await expect(directWrite).resolves.toBe(true);
      expect(onHotReload).toHaveBeenCalledTimes(1);
      expect(onRestart).not.toHaveBeenCalled();
      await reloader.stop();
    });

    it("lets the watcher retry a direct channel write that failed to apply", async () => {
      const initialSourceConfig: PlayerOneConfig = {
        gateway: { reload: { debounceMs: 0 } },
        channels: {},
      };
      const sourceConfig: PlayerOneConfig = {
        gateway: { reload: { debounceMs: 0 } },
        channels: { slack: { enabled: true } },
      };
      const readSnapshot = vi
        .fn<() => Promise<ConfigFileSnapshot>>()
        .mockResolvedValue(makeSnapshot({ config: sourceConfig }));
      const { watcher, onHotReload, reloader } = createReloaderHarness(readSnapshot, initialSourceConfig);
      onHotReload.mockRejectedValueOnce(new Error("temporary channel apply failure"));

      await expect(
        reloader.applyChannelSourceConfig({
          previousSourceConfig: initialSourceConfig,
          sourceConfig,
        }),
      ).rejects.toThrow("temporary channel apply failure");

      watcher.emit("change");
      await vi.runOnlyPendingTimersAsync();
      expect(onHotReload).toHaveBeenCalledTimes(2);

      await reloader.stop();
    });

    it("reports a failed direct restart preflight and allows the same write to retry", async () => {
      const initialSourceConfig: PlayerOneConfig = {
        gateway: { reload: { mode: "restart", debounceMs: 0 } },
        channels: {},
      };
      const sourceConfig: PlayerOneConfig = {
        gateway: { reload: { mode: "restart", debounceMs: 0 } },
        channels: { slack: { enabled: true } },
      };
      const readSnapshot = vi
        .fn<() => Promise<ConfigFileSnapshot>>()
        .mockResolvedValue(makeSnapshot({ config: sourceConfig }));
      const { onHotReload, onRestart, reloader } = createReloaderHarness(readSnapshot, initialSourceConfig);
      onRestart.mockRejectedValueOnce(new Error("temporary restart preflight failure"));

      await expect(
        reloader.applyChannelSourceConfig({
          previousSourceConfig: initialSourceConfig,
          sourceConfig,
        }),
      ).rejects.toThrow("channel config restart preflight failed");
      expect(onRestart).toHaveBeenCalledTimes(1);

      await expect(
        reloader.applyChannelSourceConfig({
          previousSourceConfig: initialSourceConfig,
          sourceConfig,
        }),
      ).resolves.toBe(true);
      expect(onRestart).toHaveBeenCalledTimes(2);
      expect(onHotReload).not.toHaveBeenCalled();

      await reloader.stop();
    });
  });
});
