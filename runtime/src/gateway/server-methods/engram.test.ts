import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  coordinator: {
    snapshot: vi.fn(),
    updateSettings: vi.fn(),
    clearCooldown: vi.fn(),
    resumeMemorySpace: vi.fn(),
    reenable: vi.fn(),
    updateMemorySettings: vi.fn(),
    listQueue: vi.fn(),
    cancelQueueItem: vi.fn(),
    listRuns: vi.fn(),
    trigger: vi.fn(),
  },
}));

vi.mock("../../engram/coordinator.js", () => ({
  getEngramCoordinator: () => mocks.coordinator,
}));

import { engramHandlers } from "./engram.js";
import type { RespondFn } from "./types.js";

type Result = { ok: boolean; payload?: unknown; error?: unknown };

async function invoke(method: keyof typeof engramHandlers, params: Record<string, unknown> = {}) {
  const responses: Result[] = [];
  const handler = engramHandlers[method];
  const respond: RespondFn = (ok, payload, error) => {
    responses.push({ ok, payload, error });
  };
  await handler({
    params,
    respond,
  } as unknown as Parameters<typeof handler>[0]);
  if (responses.length !== 1) {
    throw new Error("handler did not respond exactly once");
  }
  return responses[0];
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Engram coordinator RPC", () => {
  it("returns the bounded coordinator snapshot", async () => {
    const snapshot = { activeCount: 1, queuedCount: 2 };
    mocks.coordinator.snapshot.mockResolvedValue(snapshot);

    const result = await invoke("engram.coordinator.status", {
      memoryLimit: 25,
      memoryOffset: 50,
    });

    expect(result).toEqual({ ok: true, payload: snapshot, error: undefined });
    expect(mocks.coordinator.snapshot).toHaveBeenCalledWith({
      memoryLimit: 25,
      memoryOffset: 50,
    });
  });

  it("passes only supported coordinator settings through the mutation boundary", async () => {
    mocks.coordinator.updateSettings.mockReturnValue({ maxConcurrent: 2 });

    const result = await invoke("engram.coordinator.settings.update", {
      patch: {
        maxConcurrent: 2,
        consecutiveFailures: 0,
        cooldownUntil: null,
      },
    });

    expect(result.ok).toBe(true);
    expect(mocks.coordinator.updateSettings).toHaveBeenCalledWith({
      maxConcurrent: 2,
    });
  });

  it("rejects attempts to alter the fixed health watchdog", async () => {
    const result = await invoke("engram.coordinator.settings.update", {
      patch: { healthCheckIntervalMinutes: 10 },
    });

    expect(result).toMatchObject({
      ok: false,
      error: { message: "engram_health_watchdog_is_fixed" },
    });
    expect(mocks.coordinator.updateSettings).not.toHaveBeenCalled();
  });

  it("keeps cooldown clear and circuit re-enable as separate operator actions", async () => {
    mocks.coordinator.clearCooldown.mockReturnValue({ consecutiveFailures: 3 });
    mocks.coordinator.reenable.mockReturnValue({ consecutiveFailures: 0, enabled: true });

    expect((await invoke("engram.coordinator.cooldown.clear")).ok).toBe(true);
    expect((await invoke("engram.coordinator.reenable")).ok).toBe(true);
    expect(mocks.coordinator.clearCooldown).toHaveBeenCalledTimes(1);
    expect(mocks.coordinator.reenable).toHaveBeenCalledTimes(1);
  });

  it("lifts one parked Memory Space by slug and refuses a request without one (#775)", async () => {
    mocks.coordinator.resumeMemorySpace.mockReturnValue({ slug: "legal-memory", cooldownUntil: null });

    const missing = await invoke("engram.memory.cooldown.clear", {});
    expect(missing).toMatchObject({ ok: false, error: { message: "slug_required" } });
    expect(mocks.coordinator.resumeMemorySpace).not.toHaveBeenCalled();

    const lifted = await invoke("engram.memory.cooldown.clear", { slug: " legal-memory " });
    expect(lifted).toMatchObject({ ok: true, payload: { settings: { slug: "legal-memory", cooldownUntil: null } } });
    expect(mocks.coordinator.resumeMemorySpace).toHaveBeenCalledWith("legal-memory");
    // The global clear is a separate action and was not touched.
    expect(mocks.coordinator.clearCooldown).not.toHaveBeenCalled();
  });

  it("allows cancellation only by an existing queued item id", async () => {
    mocks.coordinator.cancelQueueItem.mockReturnValue(false);
    const missing = await invoke("engram.queue.cancel", { id: "queue:missing" });
    expect(missing.ok).toBe(false);

    mocks.coordinator.cancelQueueItem.mockReturnValue(true);
    const cancelled = await invoke("engram.queue.cancel", { id: "queue:1" });
    expect(cancelled).toMatchObject({ ok: true, payload: { cancelled: true, id: "queue:1" } });
  });

  it("returns capped daily Memory Space history through the existing runs method", async () => {
    const history = {
      items: [],
      total: 0,
      hasMore: false,
      limit: 40,
      offset: 80,
      daily: [
        {
          date: "2026-07-22",
          runs: 2,
          inboxItemsAdmitted: 3,
          inboxItemsCleared: 2,
          totalDurationMs: 90_000,
          averageDurationMs: 45_000,
          maxDurationMs: 60_000,
          terminalStatusCounts: {
            completed: 1,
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
    mocks.coordinator.listRuns.mockReturnValue(history);

    const result = await invoke("engram.runs.list", {
      limit: 40,
      offset: 80,
      slug: " legal-memory ",
    });

    expect(result).toEqual({ ok: true, payload: history, error: undefined });
    expect(mocks.coordinator.listRuns).toHaveBeenCalledWith({
      limit: 40,
      offset: 80,
      slug: "legal-memory",
    });
  });
});
