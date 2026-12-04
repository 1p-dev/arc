import { afterEach, describe, expect, it, vi } from "vitest";
import { resetDiscoveryCacheForTests, syncRouterProviderBackground } from "../../agents/providers/discovery-cache.js";
import { getRouterManagementView } from "../../agents/providers/router-management-view.js";
import type { RouterManagementView } from "../../agents/providers/router-provider.types.js";
import type { ProviderRecord } from "../../agents/providers/store.js";
import { __resetPeriodicTasksForTest } from "../../infra/periodic-tasks.js";
import { startMaintenanceScheduler } from "../maintenance-scheduler.js";
import {
  listConnectedRouterIds,
  resetRouterBackgroundSyncForTests,
  ROUTER_BACKGROUND_SYNC_CEILING_MS,
  ROUTER_BACKGROUND_SYNC_INTERVAL_MS,
  ROUTER_BACKGROUND_SYNC_JOB,
  routerBackgroundSyncJob,
  runRouterBackgroundSync,
} from "./background-sync.js";

const GOOD_VIEW: RouterManagementView = {
  observedAt: 100,
  accounts: [
    {
      ref: "a1b2c3d4e5f60718",
      type: "antigravity",
      signIn: true,
      label: "d2@example.com",
      disabled: false,
      unavailable: false,
      requiresSignIn: false,
      quotaBlocked: false,
      cooldowns: [],
      prefix: "a8",
      models: [{ id: "gemini-3-pro", ownedBy: "google" }],
    },
  ],
};

function routerRecord(overrides: Partial<ProviderRecord> = {}): ProviderRecord {
  return {
    id: "cliproxy",
    type: "cliproxy",
    baseUrl: "http://127.0.0.1:8317/v1",
    enabled: true,
    discovery: true,
    position: 0,
    meta: { routerPanel: { managementKeyVaultItemId: "vault-mgmt-1" } },
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  resetRouterBackgroundSyncForTests();
  resetDiscoveryCacheForTests();
  __resetPeriodicTasksForTest();
});

describe("router background management read (T-1203)", () => {
  it("lists only enabled, discoverable, linked CLIProxyAPI routers and never scans", () => {
    const ids = listConnectedRouterIds(() => [
      routerRecord({ id: "cliproxy" }),
      routerRecord({ id: "cliproxy-2", baseUrl: "https://router-2.example.test/v1" }),
      routerRecord({ id: "cliproxy-disabled", enabled: false }),
      routerRecord({ id: "cliproxy-unlinked", meta: undefined }),
      routerRecord({ id: "cliproxy-no-url", baseUrl: undefined }),
      routerRecord({ id: "cliproxy-no-discovery", discovery: false }),
      {
        id: "vllm-local",
        type: "openai_compat",
        baseUrl: "http://127.0.0.1:8000/v1",
        enabled: true,
        discovery: true,
        position: 1,
      },
    ]);
    expect(ids).toEqual(["cliproxy", "cliproxy-2"]);
  });

  it("does nothing across intervals when no router is connected", async () => {
    vi.useFakeTimers();
    const syncRouter = vi.fn(async () => ({ read: "ok" as const }));
    const job = routerBackgroundSyncJob({
      listRouterIds: () => [],
      syncRouter,
    });
    expect(job.name).toBe(ROUTER_BACKGROUND_SYNC_JOB);
    expect(job.intervalMs).toBe(ROUTER_BACKGROUND_SYNC_INTERVAL_MS);
    expect(job.ceilingMs).toBe(ROUTER_BACKGROUND_SYNC_CEILING_MS);

    const scheduler = startMaintenanceScheduler({ jobs: [job] });
    try {
      await vi.advanceTimersByTimeAsync(3 * ROUTER_BACKGROUND_SYNC_INTERVAL_MS + 1_000);
      expect(syncRouter).not.toHaveBeenCalled();
    } finally {
      await scheduler.stop();
    }
  });

  it("fires once per interval per connected router and continues past a single router failure", async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const syncRouter = vi.fn(async (id: string) => {
      calls.push(id);
      return id === "cliproxy" ? { read: "failed" as const } : { read: "ok" as const };
    });

    const job = routerBackgroundSyncJob({
      listRouterIds: () => ["cliproxy", "cliproxy-2"],
      syncRouter,
    });
    const scheduler = startMaintenanceScheduler({ jobs: [job] });
    try {
      // First run is after one full interval (boot discovery handles startup).
      await vi.advanceTimersByTimeAsync(ROUTER_BACKGROUND_SYNC_INTERVAL_MS - 1_000);
      expect(calls).toEqual([]);

      // Interval 1: exactly one read per connected router, even when the first fails; failure surfaces on Background Tasks.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(calls).toEqual(["cliproxy", "cliproxy-2"]);
      expect(scheduler.tasks.listTasks().tasks[0]).toMatchObject({
        name: ROUTER_BACKGROUND_SYNC_JOB,
        lastRun: { result: "failed" },
        lastFailure: { message: expect.stringContaining("cliproxy") },
      });

      // Interval 2: one more read per connected router.
      await vi.advanceTimersByTimeAsync(ROUTER_BACKGROUND_SYNC_INTERVAL_MS + 1_000);
      expect(calls).toEqual(["cliproxy", "cliproxy-2", "cliproxy", "cliproxy-2"]);
    } finally {
      await scheduler.stop();
    }
  });

  it("keeps runs single-flight when concurrent or overlapping ticks arrive", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let active = 0;
    let maxConcurrent = 0;
    const syncRouter = vi.fn(async () => {
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      try {
        await gate;
        return { read: "ok" as const };
      } finally {
        active -= 1;
      }
    });

    const p1 = runRouterBackgroundSync({ listRouterIds: () => ["cliproxy"], syncRouter });
    const p2 = runRouterBackgroundSync({ listRouterIds: () => ["cliproxy"], syncRouter });
    release();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(maxConcurrent).toBe(1);
    expect(syncRouter).toHaveBeenCalledTimes(1);
    expect(r1).toEqual({ routers: 1, synced: 1, skipped: 0, failed: 0, failedIds: [] });
    expect(r2).toEqual(r1);
  });

  it("keeps the last good management view when a scheduled background read fails", async () => {
    const provider = routerRecord();
    const discover = {
      ollama: async () => [],
      openaiCompat: async () => [
        {
          id: "gemini-3-pro",
          name: "gemini-3-pro",
          reasoning: false,
          input: ["text" as const],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 8_192,
        },
      ],
    };
    const syncDerived = vi.fn(async () => {});
    let shouldFail = false;

    const runOne = (now: number) =>
      runRouterBackgroundSync({
        listRouterIds: () => [provider.id],
        syncRouter: (id) =>
          syncRouterProviderBackground(id, {
            discover,
            providers: [provider],
            isWithinFloor: () => false,
            readManagement: async () => (shouldFail ? undefined : GOOD_VIEW),
            syncDerived,
            now,
          }),
      });

    const okResult = await runOne(1_000);
    expect(okResult).toEqual({ routers: 1, synced: 1, skipped: 0, failed: 0, failedIds: [] });
    expect(getRouterManagementView("cliproxy")).toBe(GOOD_VIEW);
    expect(syncDerived).toHaveBeenCalledTimes(1);

    // Subsequent background read fails: last good view stays intact and derived accounts are untouched.
    shouldFail = true;
    const failResult = await runOne(1_000 + ROUTER_BACKGROUND_SYNC_INTERVAL_MS);
    expect(failResult).toEqual({ routers: 1, synced: 0, skipped: 0, failed: 1, failedIds: ["cliproxy"] });
    expect(getRouterManagementView("cliproxy")).toBe(GOOD_VIEW);
    expect(syncDerived).toHaveBeenCalledTimes(1);
  });
});
