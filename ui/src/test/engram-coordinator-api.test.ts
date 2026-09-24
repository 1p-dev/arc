import { describe, expect, it, vi } from "vitest";

import {
  cancelEngramQueueItem,
  clearEngramCooldown,
  getEngramCoordinatorStatus,
  listEngramQueue,
  listEngramRuns,
  reenableEngram,
  resumeEngramMemorySpace,
  triggerEngram,
  updateEngramCoordinatorSettings,
  updateEngramMemorySettings,
} from "@/gateway/engramCoordinatorApi";
import type { EngramRunHistoryPage } from "@/gateway/engramCoordinatorApi";
import type { GatewayClient } from "@/gateway/client";

function gatewayWith(payload: unknown = {}) {
  const request = vi.fn().mockResolvedValue({ ok: true, payload });
  return { gateway: { request } as unknown as GatewayClient, request };
}

describe("Engram coordinator runtime API", () => {
  it("uses the bounded status, queue and history contracts", async () => {
    const { gateway, request } = gatewayWith({
      items: [],
      total: 0,
      hasMore: false,
      limit: 20,
      offset: 0,
      daily: [],
    });

    await getEngramCoordinatorStatus(gateway, { memoryLimit: 50, memoryOffset: 10 });
    await listEngramQueue(gateway, { limit: 20, offset: 5 });
    await listEngramRuns(gateway, { limit: 40, offset: 80, slug: "legal-memory" });

    expect(request).toHaveBeenNthCalledWith(1, "engram.coordinator.status", { memoryLimit: 50, memoryOffset: 10 });
    expect(request).toHaveBeenNthCalledWith(2, "engram.queue.list", { limit: 20, offset: 5 });
    expect(request).toHaveBeenNthCalledWith(3, "engram.runs.list", { limit: 40, offset: 80, slug: "legal-memory" });
  });

  it("returns typed daily operational history", async () => {
    const history: EngramRunHistoryPage = {
      items: [],
      total: 0,
      hasMore: false,
      limit: 40,
      offset: 0,
      daily: [
        {
          date: "2026-07-22",
          runs: 1,
          inboxItemsAdmitted: 2,
          inboxItemsCleared: 1,
          totalDurationMs: 45_000,
          averageDurationMs: 45_000,
          maxDurationMs: 45_000,
          terminalStatusCounts: {
            completed: 0,
            partial: 1,
            faulted: 0,
            failed: 0,
            timed_out: 0,
            cancelled: 0,
          },
          latestFinishedAt: 1_753_200_000_000,
        },
      ],
    };
    const { gateway } = gatewayWith(history);

    await expect(listEngramRuns(gateway, { slug: "legal-memory" })).resolves.toEqual(history);
  });

  it("keeps operator recovery and scheduling mutations on their dedicated methods", async () => {
    const { gateway, request } = gatewayWith();

    await updateEngramCoordinatorSettings(gateway, { maxConcurrent: 2, minStartIntervalMinutes: 60 });
    await clearEngramCooldown(gateway);
    await resumeEngramMemorySpace(gateway, "legal-memory");
    await reenableEngram(gateway);
    await updateEngramMemorySettings(gateway, "travel-memory", { sleepEnabled: true, thresholdFiles: 10 });
    await cancelEngramQueueItem(gateway, "queue-1");
    await triggerEngram(gateway, "travel-memory");

    expect(request.mock.calls).toEqual([
      ["engram.coordinator.settings.update", { patch: { maxConcurrent: 2, minStartIntervalMinutes: 60 } }],
      ["engram.coordinator.cooldown.clear", {}],
      ["engram.memory.cooldown.clear", { slug: "legal-memory" }],
      ["engram.coordinator.reenable", {}],
      ["engram.memory.settings.update", { slug: "travel-memory", patch: { sleepEnabled: true, thresholdFiles: 10 } }],
      ["engram.queue.cancel", { id: "queue-1" }],
      ["engram.trigger", { slug: "travel-memory" }],
    ]);
  });

  it("surfaces runtime mutation failures", async () => {
    const request = vi.fn().mockResolvedValue({ ok: false, error: { message: "operator only" } });
    const gateway = { request } as unknown as GatewayClient;

    await expect(clearEngramCooldown(gateway)).rejects.toThrow("operator only");
  });
});
