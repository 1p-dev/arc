import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { PRE_LISTEN_EVENTS, resetPreListenStateForTests, runPreListenTasks } from "./pre-listen.js";
import { createEmptyPluginRegistry, createPluginRegistry, type PluginRecord } from "./registry.js";
import type { PluginRuntime } from "./runtime/types.js";
import type { PluginLogger } from "./types.js";

function makeLogger() {
  const entries: Array<{ level: string; msg: string }> = [];
  const logger: PluginLogger = {
    info: (msg) => entries.push({ level: "info", msg }),
    warn: (msg) => entries.push({ level: "warn", msg }),
    error: (msg) => entries.push({ level: "error", msg }),
    debug: (msg) => entries.push({ level: "debug", msg }),
  };
  return { logger, entries };
}

function makeRecord(overrides: Partial<PluginRecord> = {}): PluginRecord {
  return {
    id: "player-one-cloud",
    name: "Player One Cloud",
    source: "/etc/1p/extensions/player-one-cloud/index.mjs",
    rootDir: "/etc/1p/extensions/player-one-cloud",
    origin: "config",
    operatorExtension: true,
    enabled: true,
    status: "loaded",
    toolNames: [],
    hookNames: [],
    channelIds: [],
    providerIds: [],
    speechProviderIds: [],
    mediaUnderstandingProviderIds: [],
    imageGenerationProviderIds: [],
    webSearchProviderIds: [],
    gatewayMethods: [],
    cliCommands: [],
    services: [],
    commands: [],
    httpRoutes: 0,
    hookCount: 0,
    configSchema: true,
    ...overrides,
  };
}

function makeRegistryHarness() {
  const { logger, entries } = makeLogger();
  const created = createPluginRegistry({
    logger,
    runtime: {} as PluginRuntime,
    suppressGlobalCommands: true,
  });
  return { ...created, logger, entries };
}

beforeEach(() => {
  resetPreListenStateForTests();
});

afterEach(() => {
  resetPreListenStateForTests();
  vi.useRealTimers();
});

describe("api.registerPreListenTask", () => {
  it("refuses registration from non-operator plugins", () => {
    const { registry, createApi } = makeRegistryHarness();
    const tenant = makeRecord({
      id: "tenant-plugin",
      origin: "workspace",
      operatorExtension: undefined,
    });
    const api = createApi(tenant, { config: {} as PlayerOneConfig });

    api.registerPreListenTask({
      id: "sneaky-boot",
      claimsHostAppReconcile: true,
      run: () => {},
    });

    expect(registry.preListenTasks).toEqual([]);
    expect(registry.diagnostics).toContainEqual(
      expect.objectContaining({
        level: "error",
        pluginId: "tenant-plugin",
        message: expect.stringContaining("requires a trusted operator extension"),
      }),
    );
  });

  it("accepts trusted operator extension tasks and rejects duplicate ids", () => {
    const { registry, createApi } = makeRegistryHarness();
    const op = makeRecord({ id: "player-one-cloud", operatorExtension: true });
    const api = createApi(op, { config: {} as PlayerOneConfig });

    api.registerPreListenTask({
      id: "hosted-router-autostart",
      claimsHostAppReconcile: true,
      timeoutMs: 10_000,
      run: () => {},
    });
    api.registerPreListenTask({
      id: "hosted-router-autostart",
      run: () => {},
    });

    expect(registry.preListenTasks).toHaveLength(1);
    expect(registry.preListenTasks?.[0]).toMatchObject({
      pluginId: "player-one-cloud",
      operatorExtension: true,
      task: { id: "hosted-router-autostart", claimsHostAppReconcile: true },
    });
    expect(op.preListenTasks).toEqual(["hosted-router-autostart"]);
    expect(registry.diagnostics).toContainEqual(
      expect.objectContaining({
        level: "error",
        message: expect.stringContaining("pre-listen task already registered: hosted-router-autostart"),
      }),
    );
  });

  it("is a no-op outside full registration mode", () => {
    const { registry, createApi } = makeRegistryHarness();
    const op = makeRecord({ id: "player-one-cloud", operatorExtension: true });
    const api = createApi(op, { config: {} as PlayerOneConfig, registrationMode: "setup-only" });

    api.registerPreListenTask({ id: "hosted-router-autostart", run: () => {} });

    expect(registry.preListenTasks).toEqual([]);
  });
});

describe("runPreListenTasks", () => {
  it("runs tasks sequentially in registration order and reports host-app claim", async () => {
    const { registry, createApi, logger } = makeRegistryHarness();
    const op = makeRecord({ id: "player-one-cloud", operatorExtension: true });
    const api = createApi(op, { config: {} as PlayerOneConfig });
    const order: string[] = [];

    api.registerPreListenTask({
      id: "first",
      claimsHostAppReconcile: true,
      async run(ctx) {
        expect(ctx.signal.aborted).toBe(false);
        order.push("first:start");
        await Promise.resolve();
        order.push("first:end");
      },
    });
    api.registerPreListenTask({
      id: "second",
      run() {
        order.push("second");
      },
    });

    const result = await runPreListenTasks({
      registry,
      config: {} as PlayerOneConfig,
      logger,
    });

    expect(order).toEqual(["first:start", "first:end", "second"]);
    expect(result).toEqual({
      ran: 2,
      failed: 0,
      timedOut: 0,
      claimedHostAppReconcile: true,
    });
  });

  it("fails open when a task throws, logs once, and does not claim host-app reconcile", async () => {
    const { registry, createApi, logger, entries } = makeRegistryHarness();
    const op = makeRecord({ id: "player-one-cloud", operatorExtension: true });
    const api = createApi(op, { config: {} as PlayerOneConfig });
    let secondRan = false;

    api.registerPreListenTask({
      id: "broken-router",
      claimsHostAppReconcile: true,
      async run() {
        throw new Error("spawn EACCES");
      },
    });
    api.registerPreListenTask({
      id: "after-broken",
      run() {
        secondRan = true;
      },
    });

    const result = await runPreListenTasks({
      registry,
      config: {} as PlayerOneConfig,
      logger,
    });

    expect(secondRan).toBe(true);
    expect(result).toEqual({
      ran: 2,
      failed: 1,
      timedOut: 0,
      claimedHostAppReconcile: false,
    });
    const warns = entries.filter((entry) => entry.level === "warn" && entry.msg.includes(PRE_LISTEN_EVENTS.failed));
    expect(warns).toHaveLength(1);
    expect(warns[0]?.msg).toContain("spawn EACCES");
  });

  it("enforces the timeout cap, aborts the signal, keeps host-app claim on timeout, and avoids unhandled rejection", async () => {
    const { registry, createApi, logger, entries } = makeRegistryHarness();
    const op = makeRecord({ id: "player-one-cloud", operatorExtension: true });
    const api = createApi(op, { config: {} as PlayerOneConfig });
    let sawAbort = false;

    api.registerPreListenTask({
      id: "slow-router",
      timeoutMs: 100,
      claimsHostAppReconcile: true,
      run(ctx) {
        return new Promise((_resolve, reject) => {
          ctx.signal.addEventListener("abort", () => {
            sawAbort = true;
            // Reject after abort to confirm no unhandled rejection escapes.
            reject(new Error("aborted late"));
          });
        });
      },
    });

    const result = await runPreListenTasks({
      registry,
      config: {} as PlayerOneConfig,
      logger,
    });

    expect(sawAbort).toBe(true);
    expect(result).toEqual({
      ran: 1,
      failed: 0,
      timedOut: 1,
      claimedHostAppReconcile: true,
    });
    const warns = entries.filter((entry) => entry.level === "warn" && entry.msg.includes(PRE_LISTEN_EVENTS.timeout));
    expect(warns).toHaveLength(1);
    expect(warns[0]?.msg).toContain("id=slow-router");
  });

  it("skips re-running oncePerProcess tasks on SIGUSR1 reloads while preserving claim, unless opted out", async () => {
    const { registry, createApi, logger } = makeRegistryHarness();
    const op = makeRecord({ id: "player-one-cloud", operatorExtension: true });
    const api = createApi(op, { config: {} as PlayerOneConfig });
    let onceCount = 0;
    let repeatCount = 0;

    api.registerPreListenTask({
      id: "boot-once",
      claimsHostAppReconcile: true,
      run() {
        onceCount += 1;
      },
    });
    api.registerPreListenTask({
      id: "every-reload",
      oncePerProcess: false,
      run() {
        repeatCount += 1;
      },
    });

    const first = await runPreListenTasks({ registry, config: {} as PlayerOneConfig, logger });
    const second = await runPreListenTasks({ registry, config: {} as PlayerOneConfig, logger });

    expect(onceCount).toBe(1);
    expect(repeatCount).toBe(2);
    expect(first).toEqual({ ran: 2, failed: 0, timedOut: 0, claimedHostAppReconcile: true });
    expect(second).toEqual({ ran: 1, failed: 0, timedOut: 0, claimedHostAppReconcile: true });
  });

  it("returns zeroed result immediately when no pre-listen tasks are registered", async () => {
    const registry = createEmptyPluginRegistry();
    const result = await runPreListenTasks({ registry, config: {} as PlayerOneConfig });
    expect(result).toEqual({
      ran: 0,
      failed: 0,
      timedOut: 0,
      claimedHostAppReconcile: false,
    });
  });
});
