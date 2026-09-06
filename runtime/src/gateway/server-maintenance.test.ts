import { afterEach, describe, expect, it, vi } from "vitest";
import type { HealthSummary } from "../commands/health.js";
import type { ChatAbortControllerEntry } from "./chat-abort.js";
import { HEALTH_REFRESH_INTERVAL_MS, MAINTENANCE_SWEEP_INTERVAL_MS, TICK_INTERVAL_MS } from "./server-constants.js";

const cleanOldMediaMock = vi.fn(async () => {});
const reapStaleManagedTempEntriesMock = vi.fn(async () => ({
  removed: 0,
  skipped: 0,
  failed: 0,
}));

vi.mock("../infra/managed-temp.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/managed-temp.js")>();
  return {
    ...actual,
    reapStaleManagedTempEntries: reapStaleManagedTempEntriesMock,
  };
});

vi.mock("../media/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../media/store.js")>();
  return {
    ...actual,
    cleanOldMedia: cleanOldMediaMock,
  };
});

const MEDIA_CLEANUP_TTL_MS = 24 * 60 * 60_000;
const TEMP_CLEANUP_INTERVAL_MS = 24 * 60 * 60_000;
const ABORTED_RUN_TTL_MS = 60 * 60_000;

function createActiveRun(sessionKey: string): ChatAbortControllerEntry {
  const now = Date.now();
  return {
    controller: new AbortController(),
    sessionId: "sess-1",
    sessionKey,
    startedAtMs: now,
    expiresAtMs: now + ABORTED_RUN_TTL_MS,
  };
}

function createMaintenanceTimerDeps() {
  return {
    broadcast: () => {},
    nodeSendToAllSubscribed: () => {},
    nodeSendEvent: () => {},
    getPresenceVersion: () => 1,
    getHealthVersion: () => 1,
    refreshGatewayHealthSnapshot: async () => ({ ok: true }) as HealthSummary,
    logHealth: { error: () => {} },
    dedupe: new Map(),
    chatAbortControllers: new Map(),
    chatRunState: { abortedRuns: new Map() },
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatDeltaLastBroadcastLen: new Map(),
    removeChatRun: () => undefined,
    agentRunSeq: new Map(),
    nodeSendToSession: () => {},
  };
}

function stopMaintenanceTimers(timers: {
  tickInterval: NodeJS.Timeout;
  healthInterval: NodeJS.Timeout;
  dedupeCleanup: NodeJS.Timeout;
  mediaCleanup: NodeJS.Timeout | null;
  routingMaintenance: NodeJS.Timeout;
  tempCleanup: NodeJS.Timeout;
}) {
  clearInterval(timers.tickInterval);
  clearInterval(timers.healthInterval);
  clearInterval(timers.dedupeCleanup);
  if (timers.mediaCleanup) {
    clearInterval(timers.mediaCleanup);
  }
  clearInterval(timers.routingMaintenance);
  clearInterval(timers.tempCleanup);
}

describe("startGatewayMaintenanceTimers", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  // Every timer starts in the same tick, so two of them coincide at each multiple
  // of the LCM of their periods. Asserting the periods are coprime to the refresh
  // pins the property that matters rather than the specific numbers: a later
  // "let's round it to 60s" edit fails here instead of silently restoring a
  // collision on every single cycle.
  it.each([
    ["maintenance sweep", MAINTENANCE_SWEEP_INTERVAL_MS],
    ["keepalive tick", TICK_INTERVAL_MS],
  ])("keeps the %s coprime to the health refresh period", (_label, periodMs) => {
    const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
    const refreshSecs = HEALTH_REFRESH_INTERVAL_MS / 1000;
    const periodSecs = periodMs / 1000;

    expect(periodMs).not.toBe(HEALTH_REFRESH_INTERVAL_MS);
    expect(gcd(periodSecs, refreshSecs)).toBe(1);
    // LCM in minutes, so the intent is legible when this fails.
    expect((periodSecs * refreshSecs) / gcd(periodSecs, refreshSecs) / 60).toBeGreaterThanOrEqual(30);
  });

  it("does not run the sweep on the health refresh's cadence", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-22T00:00:00Z"));
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");
    const deps = createMaintenanceTimerDeps();
    const runId = "run-orphaned";
    deps.chatRunBuffers.set(runId, "buffer");
    deps.chatDeltaSentAt.set(runId, Date.now() - ABORTED_RUN_TTL_MS - 1);

    const timers = startGatewayMaintenanceTimers(deps);

    await vi.advanceTimersByTimeAsync(HEALTH_REFRESH_INTERVAL_MS);
    expect(deps.chatRunBuffers.has(runId)).toBe(true);

    await vi.advanceTimersByTimeAsync(MAINTENANCE_SWEEP_INTERVAL_MS - HEALTH_REFRESH_INTERVAL_MS);
    expect(deps.chatRunBuffers.has(runId)).toBe(false);

    stopMaintenanceTimers(timers);
  });

  it("does not schedule recursive media cleanup unless ttl is configured", async () => {
    vi.useFakeTimers();
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");

    const timers = startGatewayMaintenanceTimers({
      ...createMaintenanceTimerDeps(),
    });

    expect(cleanOldMediaMock).not.toHaveBeenCalled();
    expect(timers.mediaCleanup).toBeNull();

    stopMaintenanceTimers(timers);
  });

  it("runs startup media cleanup and repeats it hourly", async () => {
    vi.useFakeTimers();
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");

    const timers = startGatewayMaintenanceTimers({
      ...createMaintenanceTimerDeps(),
      mediaCleanupTtlMs: MEDIA_CLEANUP_TTL_MS,
    });

    expect(cleanOldMediaMock).toHaveBeenCalledWith(MEDIA_CLEANUP_TTL_MS, {
      recursive: true,
      pruneEmptyDirs: true,
    });

    cleanOldMediaMock.mockClear();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(cleanOldMediaMock).toHaveBeenCalledWith(MEDIA_CLEANUP_TTL_MS, {
      recursive: true,
      pruneEmptyDirs: true,
    });

    stopMaintenanceTimers(timers);
  });

  it("runs managed temp cleanup at startup and then once per day", async () => {
    vi.useFakeTimers();
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");

    const timers = startGatewayMaintenanceTimers(createMaintenanceTimerDeps());

    expect(reapStaleManagedTempEntriesMock).toHaveBeenCalledTimes(1);
    reapStaleManagedTempEntriesMock.mockClear();

    await vi.advanceTimersByTimeAsync(TEMP_CLEANUP_INTERVAL_MS);
    expect(reapStaleManagedTempEntriesMock).toHaveBeenCalledTimes(1);

    stopMaintenanceTimers(timers);
  });

  it("skips overlapping managed temp cleanup runs", async () => {
    vi.useFakeTimers();
    let resolveCleanup = () => {};
    reapStaleManagedTempEntriesMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCleanup = () => resolve({ removed: 0, skipped: 0, failed: 0 });
        }),
    );
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");

    const timers = startGatewayMaintenanceTimers(createMaintenanceTimerDeps());
    expect(reapStaleManagedTempEntriesMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(TEMP_CLEANUP_INTERVAL_MS);
    expect(reapStaleManagedTempEntriesMock).toHaveBeenCalledTimes(1);

    resolveCleanup();
    await Promise.resolve();
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(TEMP_CLEANUP_INTERVAL_MS);
    expect(reapStaleManagedTempEntriesMock).toHaveBeenCalledTimes(2);

    stopMaintenanceTimers(timers);
  });

  it("skips overlapping media cleanup runs", async () => {
    vi.useFakeTimers();
    let resolveCleanup = () => {};
    let cleanupReady = false;
    cleanOldMediaMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveCleanup = resolve;
          cleanupReady = true;
        }),
    );
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");

    const timers = startGatewayMaintenanceTimers({
      ...createMaintenanceTimerDeps(),
      mediaCleanupTtlMs: MEDIA_CLEANUP_TTL_MS,
    });

    expect(cleanOldMediaMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(cleanOldMediaMock).toHaveBeenCalledTimes(1);

    if (cleanupReady) {
      resolveCleanup();
    }
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(cleanOldMediaMock).toHaveBeenCalledTimes(2);

    stopMaintenanceTimers(timers);
  });

  it("keeps stale buffers for active runs that still have abort controllers", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-22T00:00:00Z"));
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");
    const deps = createMaintenanceTimerDeps();
    const runId = "run-active";
    deps.chatAbortControllers.set(runId, createActiveRun("main"));
    deps.chatRunBuffers.set(runId, "buffer");
    deps.chatDeltaSentAt.set(runId, Date.now() - ABORTED_RUN_TTL_MS - 1);
    deps.chatDeltaLastBroadcastLen.set(runId, 6);

    const timers = startGatewayMaintenanceTimers(deps);

    await vi.advanceTimersByTimeAsync(MAINTENANCE_SWEEP_INTERVAL_MS);

    expect(deps.chatRunBuffers.get(runId)).toBe("buffer");
    expect(deps.chatDeltaSentAt.has(runId)).toBe(true);
    expect(deps.chatDeltaLastBroadcastLen.get(runId)).toBe(6);

    stopMaintenanceTimers(timers);
  });

  it("sweeps orphaned stale buffers once the abort controller is gone", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-22T00:00:00Z"));
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");
    const deps = createMaintenanceTimerDeps();
    const runId = "run-orphaned";
    deps.chatRunBuffers.set(runId, "buffer");
    deps.chatDeltaSentAt.set(runId, Date.now() - ABORTED_RUN_TTL_MS - 1);
    deps.chatDeltaLastBroadcastLen.set(runId, 6);

    const timers = startGatewayMaintenanceTimers(deps);

    await vi.advanceTimersByTimeAsync(MAINTENANCE_SWEEP_INTERVAL_MS);

    expect(deps.chatRunBuffers.has(runId)).toBe(false);
    expect(deps.chatDeltaSentAt.has(runId)).toBe(false);
    expect(deps.chatDeltaLastBroadcastLen.has(runId)).toBe(false);

    stopMaintenanceTimers(timers);
  });

  it("clears deltaLastBroadcastLen when aborted runs age out", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-22T00:00:00Z"));
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");
    const deps = createMaintenanceTimerDeps();
    const runId = "run-aborted";
    deps.chatRunState.abortedRuns.set(runId, Date.now() - ABORTED_RUN_TTL_MS - 1);
    deps.chatRunBuffers.set(runId, "buffer");
    deps.chatDeltaSentAt.set(runId, Date.now() - ABORTED_RUN_TTL_MS - 1);
    deps.chatDeltaLastBroadcastLen.set(runId, 6);

    const timers = startGatewayMaintenanceTimers(deps);

    await vi.advanceTimersByTimeAsync(MAINTENANCE_SWEEP_INTERVAL_MS);

    expect(deps.chatRunState.abortedRuns.has(runId)).toBe(false);
    expect(deps.chatRunBuffers.has(runId)).toBe(false);
    expect(deps.chatDeltaSentAt.has(runId)).toBe(false);
    expect(deps.chatDeltaLastBroadcastLen.has(runId)).toBe(false);

    stopMaintenanceTimers(timers);
  });
});
