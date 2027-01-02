import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getDiscoveredModels,
  maybeRefreshProviderDiscovery,
  refreshProviderDiscovery,
  resetDiscoveryCacheForTests,
  startProviderDiscovery,
  syncRouterProviderBackground,
  waitForProviderDiscoveryInFlight,
} from "../../agents/providers/discovery-cache.js";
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

const storeMocks = vi.hoisted(() => ({ records: [] as unknown[] }));

vi.mock("../../agents/providers/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/providers/store.js")>()),
  readProviders: () => storeMocks.records,
}));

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
  storeMocks.records = [];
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
    expect(job.intervalMs).toBe(60_000);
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
    expect(syncDerived).toHaveBeenCalledTimes(1);

    // Subsequent background read fails: derived accounts are untouched.
    shouldFail = true;
    const failResult = await runOne(1_000 + ROUTER_BACKGROUND_SYNC_INTERVAL_MS);
    expect(failResult).toEqual({ routers: 1, synced: 0, skipped: 0, failed: 1, failedIds: ["cliproxy"] });
    expect(syncDerived).toHaveBeenCalledTimes(1);
  });
});

describe("re-reading a router's list after a start", () => {
  const MINUTE = 60_000;
  const BUILT_IN = ["claude-opus-5-5"];
  const CURRENT = ["claude-opus-5-5", "claude-opus-5-6"];
  const row = (id: string) => ({
    id,
    name: id,
    reasoning: false,
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
  });

  /** One router behind the real job, scheduler, read floor and back-off; only its answers are made up. */
  function routerBehindTheJob() {
    vi.useFakeTimers();
    const provider = routerRecord();
    storeMocks.records = [provider];
    const router = { answer: BUILT_IN as string[] | "down" | "refused", reads: 0 };
    const syncDerived = vi.fn(async () => {});
    const opts = {
      providers: [provider],
      readManagement: async () => GOOD_VIEW,
      syncDerived,
      discover: {
        ollama: async () => [],
        openaiCompat: async (params: {
          onFailure?: (failure: { kind: "auth" | "error"; status?: number; detail: string }) => void;
        }) => {
          router.reads += 1;
          if (router.answer === "down") {
            params.onFailure?.({ kind: "error", detail: "ECONNREFUSED" });
            return [];
          }
          if (router.answer === "refused") {
            params.onFailure?.({ kind: "auth", status: 401, detail: "HTTP 401" });
            return [];
          }
          return router.answer.map(row);
        },
      },
    };
    const start = () =>
      startMaintenanceScheduler({
        jobs: [routerBackgroundSyncJob({ syncRouter: (id) => syncRouterProviderBackground(id, opts) })],
        log: { info: () => {}, warn: () => {}, error: () => {} },
      });
    const listed = () => getDiscoveredModels(provider.id).map((model) => model.id);
    return { router, opts, start, listed, syncDerived };
  }

  it("sees the current list within a minute of the router having it, then reads every 10 minutes again", async () => {
    const { router, opts, start, listed } = routerBehindTheJob();
    await refreshProviderDiscovery(opts);
    const scheduler = start();
    try {
      await vi.advanceTimersByTimeAsync(3.5 * MINUTE);
      expect(listed()).toEqual(BUILT_IN);
      router.answer = CURRENT;
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(listed()).toEqual(CURRENT);

      // The window that change opened ends; from then on one read every ten minutes.
      await vi.advanceTimersByTimeAsync(15.5 * MINUTE + 1_000);
      const settled = router.reads;
      await vi.advanceTimersByTimeAsync(9 * MINUTE);
      expect(router.reads).toBe(settled);
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(router.reads).toBe(settled + 1);

      // The router restarts alone: once Arc has read its built-in list, it is back within a minute too.
      router.answer = BUILT_IN;
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(listed()).toEqual(BUILT_IN);
      router.answer = CURRENT;
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(listed()).toEqual(CURRENT);
    } finally {
      await scheduler.stop();
    }
  });

  it("asks a router that is still down every minute after a gateway start, with no growing wait", async () => {
    const { router, start, listed } = routerBehindTheJob();
    router.answer = "down";
    startProviderDiscovery();
    const scheduler = start();
    try {
      await vi.advanceTimersByTimeAsync(6.5 * MINUTE);
      expect(router.reads).toBe(6);
      router.answer = CURRENT;
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(listed()).toEqual(CURRENT);
    } finally {
      await scheduler.stop();
    }
  });

  it("does not hold back the other providers' own refresh while it re-reads a router", async () => {
    const { router, opts, start } = routerBehindTheJob();
    await refreshProviderDiscovery(opts);
    const scheduler = start();
    try {
      await vi.advanceTimersByTimeAsync(5.5 * MINUTE);
      expect(router.reads).toBe(6);
      maybeRefreshProviderDiscovery();
      expect(await waitForProviderDiscoveryInFlight(0)).toBe(false);
    } finally {
      await scheduler.stop();
    }
  });

  it("never asks faster with a key the router refused", async () => {
    const { router, start } = routerBehindTheJob();
    router.answer = "refused";
    startProviderDiscovery();
    const scheduler = start();
    try {
      // The waits still double: 30 s, 1, 2 and 4 minutes, so minutes 1, 2, 3, 5 and 9.
      await vi.advanceTimersByTimeAsync(9.5 * MINUTE);
      expect(router.reads).toBe(5);
    } finally {
      await scheduler.stop();
    }
  });

  it("reads accounts when /v1/models is empty in the window, applying a removed account at once", async () => {
    const { router, opts, start, syncDerived } = routerBehindTheJob();
    await refreshProviderDiscovery(opts);
    const removedView: RouterManagementView = { observedAt: 200, accounts: [] };
    const readManagement = vi.fn(async (): Promise<RouterManagementView> => removedView);
    opts.readManagement = readManagement;
    router.answer = [];
    const scheduler = start();
    try {
      await vi.advanceTimersByTimeAsync(1.5 * MINUTE);
      expect(router.reads).toBe(2);
      expect(readManagement).toHaveBeenCalledTimes(1);
      expect(syncDerived).toHaveBeenCalledTimes(2);
      expect(syncDerived).toHaveBeenLastCalledWith("cliproxy", removedView);
    } finally {
      await scheduler.stop();
    }
  });
});
