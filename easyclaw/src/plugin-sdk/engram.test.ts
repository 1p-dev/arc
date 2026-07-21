import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPluginScopedEngramRuntime,
  getEngramRuntimeAdapter,
  hasEngramRuntimeAdapter,
  registerEngramCoreBridge,
} from "../engram/adapter-registry.js";
import type { EngramRuntimeAdapter } from "../engram/types.js";
import { createPluginRegistry, type PluginRecord } from "../plugins/registry.js";
import { createPluginRuntime } from "../plugins/runtime/index.js";
import {
  EngramAdapterUnavailableError,
  getActiveEngramTarget,
  getEngramCoordinatorStatus,
  getEngramMemorySettings,
  getEngramMemoryStates,
} from "./engram.js";
import type {
  EngramCoordinatorSnapshot,
  EngramCoreBridge,
  EngramMemorySettings,
} from "./engram.js";

function runtimeAdapter(label: string): EngramRuntimeAdapter {
  return {
    listMemorySpaces: () => [],
    inspectPending: () => ({
      hasWork: false,
      inboxFiles: 0,
      pendingKeys: [],
      hasZoneWork: false,
    }),
    launch: async () => ({ agentRunId: label }),
    injectHealthCheck: vi.fn(),
    waitForRun: vi.fn(),
  };
}

function memorySettings(slug: string): EngramMemorySettings {
  return {
    slug,
    title: "Legal memory",
    sleepEnabled: true,
    thresholdFiles: 10,
    thresholdMinutes: 60,
    discoveredAt: null,
    lastSleepAt: null,
    lastStartedAt: null,
    faultAt: null,
    faultReason: null,
    migratedAt: "2026-07-21T00:00:00.000Z",
    updatedAt: "2026-07-21T00:00:00.000Z",
  };
}

function coreBridge(overrides: Partial<EngramCoreBridge> = {}): EngramCoreBridge {
  return {
    getEngramCoordinatorStatus: vi.fn(),
    getActiveTarget: () => null,
    completeSleep: vi.fn(),
    checkpointEngramSleep: vi.fn(),
    triggerEngramSleep: vi.fn(),
    getEngramMemoryStates: () => [],
    getEngramMemorySettings: () => null,
    updateEngramMemorySettings: vi.fn(),
    ...overrides,
  };
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

describe("Engram adapter registry", () => {
  it("derives adapter registration authority from the registry-owned plugin identity", () => {
    const { createApi } = createPluginRegistry({
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      runtime: createPluginRuntime(),
    });
    const apiFor = (id: string) =>
      createApi(
        {
          id,
          name: id,
          source: `${id}.ts`,
          status: "loaded",
        } as PluginRecord,
        { config: {} },
      );
    const adapter = runtimeAdapter("trusted");

    expect(() => apiFor("lookalike").runtime.engram.registerRuntimeAdapter(adapter)).toThrow(
      "engram_runtime_plugin_not_authorized",
    );
    cleanups.push(apiFor("team-orchestration").runtime.engram.registerRuntimeAdapter(adapter));
    expect(getEngramRuntimeAdapter()).toBe(adapter);
  });

  it("admits only the trusted plugin and refuses replacement", () => {
    const first = runtimeAdapter("first");
    const second = runtimeAdapter("second");
    const untrusted = createPluginScopedEngramRuntime("lookalike");
    const trusted = createPluginScopedEngramRuntime("team-orchestration");

    expect(() => untrusted.registerRuntimeAdapter(first)).toThrow(
      "engram_runtime_plugin_not_authorized",
    );
    const dispose = trusted.registerRuntimeAdapter(first);
    cleanups.push(dispose);

    expect(() => trusted.registerRuntimeAdapter(second)).toThrow(
      "engram_runtime_adapter_already_registered",
    );
    expect(getEngramRuntimeAdapter()).toBe(first);
    expect(hasEngramRuntimeAdapter()).toBe(true);

    dispose();
    expect(hasEngramRuntimeAdapter()).toBe(false);
  });

  it("shares the exact runtime registration across module evaluation graphs", async () => {
    const adapter = runtimeAdapter("shared");
    cleanups.push(
      createPluginScopedEngramRuntime("team-orchestration").registerRuntimeAdapter(adapter),
    );

    vi.resetModules();
    const secondGraph = await import("../engram/adapter-registry.js");

    expect(secondGraph.getEngramRuntimeAdapter()).toBe(adapter);
  });

  it("fails explicitly when the runtime adapter is unavailable", () => {
    expect(() => getEngramRuntimeAdapter()).toThrowError(
      expect.objectContaining<Partial<EngramAdapterUnavailableError>>({
        code: "ENGRAM_RUNTIME_ADAPTER_UNAVAILABLE",
      }),
    );
  });
});

describe("Engram core bridge", () => {
  it("keeps core registration single-owner and fail-closed", async () => {
    const dispose = registerEngramCoreBridge(
      coreBridge({ getActiveTarget: () => ({ slug: "first", sessionKey: "first" }) }),
    );
    cleanups.push(dispose);

    expect(() =>
      registerEngramCoreBridge(
        coreBridge({ getActiveTarget: () => ({ slug: "second", sessionKey: "second" }) }),
      ),
    ).toThrow("engram_core_bridge_already_registered");
    await expect(getActiveEngramTarget({})).resolves.toMatchObject({ slug: "first" });
  });

  it("exposes read-only coordinator state through the public SDK", async () => {
    const settings = memorySettings("legal-memory");
    const states = [{ settings, queue: null }];
    const snapshot = {
      settings: {
        enabled: true,
        operatorPaused: false,
        maxConcurrent: 2,
        scanIntervalSeconds: 60,
        minStartIntervalMinutes: 60,
        healthCheckIntervalMinutes: 10,
        healthReplyMinutes: 5,
        pauseOnResourcePressure: true,
        pauseOnLowCapacity: true,
        capacityReservePercent: 10,
        cooldownUntil: null,
        consecutiveFailures: 0,
        lastFailureAt: null,
        lastFailureReason: null,
        circuitDisabledAt: null,
        circuitDisabledReason: null,
        probationAfterAt: null,
        updatedAt: "2026-07-21T00:00:00.000Z",
      },
      circuit: {
        cooldownUntil: null,
        consecutiveFailures: 0,
        lastFailureAt: null,
        lastFailureReason: null,
        circuitDisabledAt: null,
        circuitDisabledReason: null,
        probationAfterAt: null,
      },
      pause: { paused: false, code: null, reason: null },
      activeCount: 0,
      queuedCount: 0,
      lastScanAt: 100,
      nextScanAt: 200,
      memorySpaces: { items: [], total: 0, hasMore: false, limit: 50, offset: 0 },
    } satisfies EngramCoordinatorSnapshot;
    const getStatus = vi.fn(() => snapshot);
    const getStates = vi.fn(() => states);
    cleanups.push(
      registerEngramCoreBridge(
        coreBridge({
          getEngramCoordinatorStatus: getStatus,
          getEngramMemorySettings: () => settings,
          getEngramMemoryStates: getStates,
        }),
      ),
    );

    await expect(getEngramCoordinatorStatus({ memoryLimit: 200 })).resolves.toBe(snapshot);
    await expect(getEngramMemorySettings("legal-memory")).resolves.toBe(settings);
    await expect(getEngramMemoryStates(["legal-memory"])).resolves.toBe(states);
    expect(getStatus).toHaveBeenCalledWith({ memoryLimit: 200 });
    expect(getStates).toHaveBeenCalledWith(["legal-memory"]);
  });

  it("allows mutations only through the trusted plugin runtime", async () => {
    const complete = vi.fn().mockResolvedValue({
      slug: "legal-memory",
      status: "completed",
      pendingBefore: 1,
      pendingAfter: 0,
      message: "complete",
    });
    const checkpoint = vi.fn().mockResolvedValue({
      slug: "legal-memory",
      status: "recorded",
      checkpointedAt: 100,
      nextHealthCheckAt: 200,
    });
    const trigger = vi.fn().mockResolvedValue({
      queueId: "queue-1",
      slug: "legal-memory",
      status: "queued",
      queuedAt: 100,
      sessionKey: null,
    });
    const update = vi.fn().mockResolvedValue({
      ...memorySettings("legal-memory"),
      sleepEnabled: false,
    });
    cleanups.push(
      registerEngramCoreBridge(
        coreBridge({
          completeSleep: complete,
          checkpointEngramSleep: checkpoint,
          triggerEngramSleep: trigger,
          updateEngramMemorySettings: update,
        }),
      ),
    );
    const trusted = createPluginScopedEngramRuntime("team-orchestration");

    await expect(
      trusted.completeSleep({ caller: { agentId: "engram", sessionKey: "sleep-1" } }),
    ).resolves.toMatchObject({ status: "completed" });
    await expect(
      trusted.checkpointSleep({ caller: { agentId: "engram", sessionKey: "sleep-1" } }),
    ).resolves.toMatchObject({ status: "recorded" });
    await expect(trusted.triggerSleep({ slug: "legal-memory" })).resolves.toMatchObject({
      status: "queued",
    });
    await expect(
      trusted.updateMemorySettings("legal-memory", { sleepEnabled: false }),
    ).resolves.toMatchObject({ sleepEnabled: false });
  });

  it("rejects mutation calls from every other plugin identity", () => {
    const untrusted = createPluginScopedEngramRuntime("lookalike");
    expect(() =>
      untrusted.completeSleep({ caller: { agentId: "engram", sessionKey: "sleep-1" } }),
    ).toThrow("engram_runtime_plugin_not_authorized");
    expect(() => untrusted.triggerSleep({ slug: "legal-memory" })).toThrow(
      "engram_runtime_plugin_not_authorized",
    );
    expect(() => untrusted.updateMemorySettings("legal-memory", {})).toThrow(
      "engram_runtime_plugin_not_authorized",
    );
  });
});
