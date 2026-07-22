/** @vitest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EngramCoordinatorSnapshot } from "@/gateway/engramCoordinatorApi";

const mocks = vi.hoisted(() => {
  const on = vi.fn(() => vi.fn());
  return {
    gateway: { on },
    getStatus: vi.fn(),
    on,
  };
});

vi.mock("@/gateway/engramCoordinatorApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/engramCoordinatorApi")>()),
  getEngramCoordinatorStatus: mocks.getStatus,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mocks.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
  useFeatures: () => ({ methods: ["engram.coordinator.status"] }),
}));

vi.mock("@/gateway/useVisiblePolling", () => ({
  useVisiblePolling: vi.fn(),
}));

import { useEngramCoordinator } from "@/hooks/useEngramCoordinator";

function snapshot(
  memorySpaces: EngramCoordinatorSnapshot["memorySpaces"],
): EngramCoordinatorSnapshot {
  return {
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
      updatedAt: "2026-07-21T12:00:00.000Z",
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
    lastScanAt: null,
    nextScanAt: null,
    memorySpaces,
  };
}

function space(slug: string): EngramCoordinatorSnapshot["memorySpaces"]["items"][number] {
  return {
    slug,
    title: slug,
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
    successfulRunsSinceCleanup: 0,
    lastCleanupAttemptAt: null,
    lastCleanupCompletedAt: null,
    queueStatus: null,
  };
}

describe("useEngramCoordinator", () => {
  beforeEach(() => {
    mocks.getStatus.mockReset();
    mocks.on.mockClear();
  });

  it("loads every Memory Space page when requested", async () => {
    mocks.getStatus
      .mockResolvedValueOnce(
        snapshot({
          items: [space("alpha"), space("beta")],
          total: 3,
          hasMore: true,
          limit: 2,
          offset: 0,
        }),
      )
      .mockResolvedValueOnce(
        snapshot({
          items: [space("gamma")],
          total: 3,
          hasMore: false,
          limit: 2,
          offset: 2,
        }),
      );

    const { result } = renderHook(() => useEngramCoordinator(2, true));

    await waitFor(() => expect(result.current.data?.memorySpaces.items).toHaveLength(3));
    expect(result.current.data?.memorySpaces.items.map((item) => item.slug)).toEqual([
      "alpha",
      "beta",
      "gamma",
    ]);
    expect(mocks.getStatus).toHaveBeenNthCalledWith(1, expect.anything(), {
      memoryLimit: 2,
      memoryOffset: 0,
    });
    expect(mocks.getStatus).toHaveBeenNthCalledWith(2, expect.anything(), {
      memoryLimit: 2,
      memoryOffset: 2,
    });
  });

  it("keeps stale data but exposes a later refresh failure", async () => {
    const first = snapshot({
      items: [space("alpha")],
      total: 1,
      hasMore: false,
      limit: 2,
      offset: 0,
    });
    mocks.getStatus.mockResolvedValueOnce(first);
    const { result } = renderHook(() => useEngramCoordinator(2));
    await waitFor(() => expect(result.current.data).toBe(first));

    mocks.getStatus.mockRejectedValueOnce(new Error("Coordinator request failed."));
    act(() => result.current.refresh());

    await waitFor(() => expect(result.current.error).toBe("Coordinator request failed."));
    expect(result.current.data).toBe(first);
  });
});
