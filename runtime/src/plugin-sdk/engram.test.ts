import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPluginScopedEngramRuntime,
  getEngramCoreBridge,
  registerEngramCoreBridge,
  type EngramCoreBridge,
} from "../engram/adapter-registry.js";
import { setTrustedEngramPluginInstance, TRUSTED_ENGRAM_PLUGIN_ID } from "../engram/trusted-plugin.js";
import type { EngramMemorySettings } from "../engram/types.js";
import { getPluginInstanceIdentity } from "../plugins/plugin-instance.js";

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
    faultScope: null,
    faultPermanence: null,
    faultCategory: null,
    faultCode: null,
    cooldownUntil: null,
    parkSignature: null,
    parkedAt: null,
    consecutiveParks: 0,
    successfulRunsSinceCleanup: 0,
    lastCleanupAttemptAt: null,
    lastCleanupCompletedAt: null,
    initialCleanupPending: true,
    baselineMaintenanceVersion: 0,
    baselineCheckedVersion: 0,
    baselineMemoryId: null,
    baselineBindingVersion: null,
    baselineRootFingerprint: null,
    baselineCheckedAt: null,
    baselineNextCheckAt: null,
    baselineStatus: null,
    baselineCode: null,
    baselineReason: null,
    heldBackNotes: [],
    sleepDisabledByFault: false,
    migratedAt: "2026-07-21T00:00:00.000Z",
    updatedAt: "2026-07-21T00:00:00.000Z",
  };
}

function coreBridge(overrides: Partial<EngramCoreBridge> = {}): EngramCoreBridge {
  return {
    getEngramCoordinatorStatus: vi.fn(),
    deleteEngramMemorySpace: vi.fn(),
    getActiveTarget: () => null,
    beginOperation: vi.fn(),
    assertOperationActive: vi.fn(),
    endOperation: vi.fn(),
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
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
  setTrustedEngramPluginInstance(undefined);
});

describe("Engram core bridge", () => {
  it("keeps core registration single-owner and internal", () => {
    const first = coreBridge();
    cleanups.push(registerEngramCoreBridge(first));

    expect(() => registerEngramCoreBridge(coreBridge())).toThrow("engram_core_bridge_already_registered");
    expect(getEngramCoreBridge()).toBe(first);
  });

  it("exposes only coordinator compatibility calls to the trusted plugin runtime", async () => {
    const settings = memorySettings("legal-memory");
    const states = [{ settings, queue: null }];
    const getStates = vi.fn(() => states);
    const trigger = vi.fn().mockResolvedValue({
      queueId: "queue-1",
      slug: "legal-memory",
      status: "queued",
      queuedAt: 100,
      sessionKey: null,
    });
    const update = vi.fn().mockResolvedValue({ ...settings, sleepEnabled: false });
    const remove = vi.fn().mockResolvedValue({
      slug: "legal-memory",
      memorySettingsDeleted: true,
      queueItemSettled: false,
      cancelledRunId: null,
    });
    cleanups.push(
      registerEngramCoreBridge(
        coreBridge({
          getEngramMemoryStates: getStates,
          triggerEngramSleep: trigger,
          updateEngramMemorySettings: update,
          deleteEngramMemorySpace: remove,
        }),
      ),
    );

    const trustedIdentity = getPluginInstanceIdentity({
      id: TRUSTED_ENGRAM_PLUGIN_ID,
      source: "/configured/team-orchestration/index.ts",
    });
    setTrustedEngramPluginInstance(trustedIdentity);
    const runtime = createPluginScopedEngramRuntime(trustedIdentity);

    await expect(runtime.getMemoryStates(["legal-memory"])).resolves.toBe(states);
    await expect(runtime.triggerSleep({ slug: "legal-memory" })).resolves.toMatchObject({
      status: "queued",
    });
    await expect(
      runtime.updateMemorySettings("legal-memory", {
        sleepEnabled: false,
      }),
    ).resolves.toMatchObject({ sleepEnabled: false });
    // `deleteMemory` widens this surface deliberately (old tracker #643). The
    // Memory Space delete tool had no way to remove the coordinator's own row,
    // so every deleted Space left one behind. Keep this list exact: it is the
    // whole point of the assertion that a new capability cannot appear here
    // without someone choosing to add it.
    await expect(runtime.deleteMemory("legal-memory")).resolves.toMatchObject({
      memorySettingsDeleted: true,
    });
    expect(Object.keys(runtime).toSorted()).toEqual([
      "deleteMemory",
      "getMemoryStates",
      "triggerSleep",
      "updateMemorySettings",
    ]);
  });

  it("rejects every compatibility call from a same-id plugin impostor", () => {
    const trustedIdentity = getPluginInstanceIdentity({
      id: TRUSTED_ENGRAM_PLUGIN_ID,
      source: "/configured/team-orchestration/index.ts",
    });
    const impostorIdentity = getPluginInstanceIdentity({
      id: TRUSTED_ENGRAM_PLUGIN_ID,
      source: "/bundled/team-orchestration/index.ts",
    });
    setTrustedEngramPluginInstance(trustedIdentity);
    const runtime = createPluginScopedEngramRuntime(impostorIdentity);

    expect(() => runtime.getMemoryStates([])).toThrow("engram_runtime_plugin_not_authorized");
    expect(() => runtime.triggerSleep({ slug: "legal-memory" })).toThrow("engram_runtime_plugin_not_authorized");
    expect(() => runtime.updateMemorySettings("legal-memory", {})).toThrow("engram_runtime_plugin_not_authorized");
  });

  it("does not export active-target or completion bridge functions from the public SDK", async () => {
    const sdk = (await import("./engram.js")) as Record<string, unknown>;
    expect(sdk).not.toHaveProperty("getActiveEngramTarget");
    expect(sdk).not.toHaveProperty("getEngramMemoryStates");
    expect(sdk).not.toHaveProperty("getCoordinatorStatus");
    expect(sdk).not.toHaveProperty("triggerEngramSleep");
    expect(sdk).not.toHaveProperty("updateEngramMemorySettings");
  });
});
