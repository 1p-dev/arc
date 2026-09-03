/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { createElement } from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { useSystemResources } from "@/monitors/hooks";
import {
  appendRingPoint,
  isStale,
  mergeResourceHistory,
  pressureTone,
  RECENT_RING_CAP,
  SystemResourcesMonitor,
  type ResourceSnapshot,
  type SystemResourcesRingPoint,
} from "@/monitors/system-resources";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeSnapshot(overrides: Partial<ResourceSnapshot> = {}): ResourceSnapshot {
  return {
    v: 1,
    atMs: 1_000_000,
    state: "ok",
    sampleIntervalMs: 10_000,
    cgroupMode: "v2",
    memory: {
      currentBytes: 900_000_000,
      workingSetBytes: 800_000_000,
      limitBytes: 2_000_000_000,
      fraction: 0.4,
      anonBytes: 720_000_000,
      fileBytes: 80_000_000,
    },
    cpu: { percent: 12.4, throttledPercent: 0, cpuLimit: 2 },
    activity: { activeTasks: 1, queuedTasks: 0 },
    topProcesses: [{
      pid: 42,
      ppid: 1,
      name: "faster-whisper",
      rssBytes: 300_000_000,
      owner: { runId: "run-42", sessionKey: "agent:main:aa:test", command: "transcribe" },
    }],
    gateway: {
      rssBytes: 500_000_000,
      heapTotalBytes: 240_000_000,
      heapUsedBytes: 160_000_000,
      externalBytes: 20_000_000,
      arrayBuffersBytes: 10_000_000,
      heapLimitBytes: 1_000_000_000,
      uptimeSeconds: 600,
    },
    recentPressurePeak: { atMs: 995_000, state: "high", fraction: 0.86 },
    projectedMsToLimit: null,
    ...overrides,
  };
}

const HISTORY_SAMPLES = [
  { atMs: 980_000, memUsedBytes: 780_000_000, memLimitBytes: 2_000_000_000, cpuPercent: 10 },
  { atMs: 990_000, memUsedBytes: 790_000_000, memLimitBytes: 2_000_000_000, cpuPercent: 11 },
];

class MockGatewayClient {
  status = "connected";
  error = null;
  snapshot = null;
  serverInfo = null;
  features: { methods: string[]; events: string[] } | null = {
    methods: ["system.resources.status", "system.resources.history", "system.resources.events"],
    events: ["system.resources.pressure"],
  };
  statusPayload: Record<string, unknown> = {
    available: true,
    stale: false,
    agentsRunning: 3,
    snapshot: makeSnapshot(),
    diskSafeguard: {
      active: false,
      episodeId: null,
      enteredAtMs: null,
      updatedAtMs: 1_000_000,
      recoverySamples: 0,
      triggerMounts: [],
    },
    diskTestOverride: {
      active: true,
      freePercent: 0.5,
      updatedAtMs: 999_000,
      clearing: false,
    },
    browser: {
      sessions: [
        {
          profile: "research",
          transportPid: 140,
          ageMs: 600_000,
          idleMs: 60_000,
          ready: true,
          activeCalls: 1,
          owned: true,
        },
      ],
      recentReleases: [
        {
          atMs: 990_000,
          profile: "default",
          tier: 1,
          note: "pages closed, logins kept",
        },
      ],
      profiles: [
        {
          profile: "research",
          transport: "chrome-mcp",
          tabCount: 2,
          processCount: 5,
          state: "running",
          connectionCount: 1,
          activeCalls: 1,
          idleMs: 60_000,
        },
      ],
      processes: { available: true, count: 5, privateBytes: 340_000_000, measuredCount: 5 },
    },
    governor: {
      enabled: true,
      mode: "enforce",
      posture: "conserve",
      pressureState: "elevated",
      stale: false,
      sinceMs: 990_000,
      restrictions: ["Background concurrency is reduced."],
      decisions: {},
    },
    execReservations: {
      reservationCount: 1,
      activeReservedBytes: 536_870_912,
      reservations: [],
      reconciliation: { checkedAtMs: 1_000_000, released: [] },
    },
  };
  statusFails = false;
  historyResponse: Promise<{
    ok: true;
    payload: { resolution: number; samples: typeof HISTORY_SAMPLES };
  }> | null = null;

  private eventSubs = new Map<string, Set<(payload: unknown) => void>>();
  private statusSubs = new Set<(status: string, error?: string) => void>();

  request = vi.fn(async (method: string) => {
    switch (method) {
      case "system.resources.status":
        if (this.statusFails) {
          return { ok: false, error: { code: "UNAVAILABLE", message: "boom" } };
        }
        return { ok: true, payload: this.statusPayload };
      case "system.resources.history":
        return this.historyResponse
          ?? { ok: true, payload: { resolution: 0, samples: HISTORY_SAMPLES } };
      default:
        return { ok: true, payload: {} };
    }
  });

  on(event: string, handler: (payload: unknown) => void) {
    let handlers = this.eventSubs.get(event);
    if (!handlers) {
      handlers = new Set();
      this.eventSubs.set(event, handlers);
    }
    handlers.add(handler);
    return () => {
      handlers?.delete(handler);
    };
  }

  onStatus(handler: (status: string, error?: string) => void) {
    this.statusSubs.add(handler);
    return () => {
      this.statusSubs.delete(handler);
    };
  }

  emitStatus(status: string, error?: string) {
    this.status = status;
    for (const handler of this.statusSubs) handler(status, error);
  }

  emit(event: string, payload: unknown) {
    const handlers = this.eventSubs.get(event);
    if (!handlers) return;
    for (const handler of handlers) handler(payload);
  }
}

// ---------------------------------------------------------------------------
// Monitor
// ---------------------------------------------------------------------------

describe("SystemResourcesMonitor", () => {
  it("maps the status payload and seeds the sparkline ring from raw history", async () => {
    const gateway = new MockGatewayClient();
    const monitor = new SystemResourcesMonitor();
    monitor.start(gateway as never);

    await vi.waitFor(() => expect(monitor.data?.recent).toHaveLength(3));
    const data = monitor.data!;
    expect(data.available).toBe(true);
    expect(data.stale).toBe(false);
    expect(data.agentsRunning).toBe(3);
    expect(data.snapshot?.atMs).toBe(1_000_000);
    expect(data.snapshot?.memory.fraction).toBe(0.4);
    expect(data.snapshot?.memory.anonBytes).toBe(720_000_000);
    expect(data.snapshot?.gateway?.heapUsedBytes).toBe(160_000_000);
    expect(data.snapshot?.topProcesses[0]?.owner?.command).toBe("transcribe");
    expect(data.diskSafeguard?.active).toBe(false);
    expect(data.diskTestOverride?.freePercent).toBe(0.5);
    expect(data.browser?.processes).toMatchObject({ count: 5, privateBytes: 340_000_000 });
    expect(data.browser?.sessions[0]?.profile).toBe("research");
    expect(data.browser?.profiles?.[0]).toMatchObject({
      profile: "research",
      state: "running",
      tabCount: 2,
      processCount: 5,
    });
    expect(data.governor?.posture).toBe("conserve");
    expect(data.execReservations?.activeReservedBytes).toBe(536_870_912);
    expect(typeof data.lastReceivedAtMs).toBe("number");
    // 2 history points + the live snapshot appended (deduped by atMs).
    expect(data.recent.map((p) => p.atMs)).toEqual([980_000, 990_000, 1_000_000]);
    expect(gateway.request).toHaveBeenCalledWith("system.resources.status", {});
    expect(gateway.request).toHaveBeenCalledWith(
      "system.resources.history",
      expect.objectContaining({ resolution: 0 }),
    );
  });

  it("maps safe-mode status through, and reads its absence as unsupported", async () => {
    const gateway = new MockGatewayClient();
    gateway.statusPayload = {
      ...gateway.statusPayload,
      safeMode: {
        active: true,
        locked: true,
        cause: "breaker-locked",
        sinceMs: 900_000,
        expiresAtMs: null,
        probableOomBootsInWindow: 3,
      },
    };
    const monitor = new SystemResourcesMonitor();
    monitor.start(gateway as never);
    await vi.waitFor(() => expect(monitor.data).toBeTruthy());
    expect(monitor.data?.safeMode).toMatchObject({ active: true, locked: true });

    // Older gateways omit the field entirely: null, never a fake "inactive".
    const bare = new MockGatewayClient();
    delete bare.statusPayload.safeMode;
    delete bare.statusPayload.browser;
    delete bare.statusPayload.governor;
    delete bare.statusPayload.execReservations;
    const older = new SystemResourcesMonitor();
    older.start(bare as never);
    await vi.waitFor(() => expect(older.data).toBeTruthy());
    expect(older.data?.safeMode).toBeNull();
    expect(older.data?.browser).toBeNull();
    expect(older.data?.governor).toBeNull();
    expect(older.data?.execReservations).toBeNull();
  });

  it("requests an explicit fresh disk sample without changing ordinary status reads", async () => {
    const gateway = new MockGatewayClient();
    const monitor = new SystemResourcesMonitor();
    monitor.start(gateway as never);
    await vi.waitFor(() => expect(monitor.data).not.toBeNull());

    await monitor.refreshDisk();

    expect(gateway.request).toHaveBeenCalledWith("system.resources.status", { refresh: true });
  });

  it("publishes the live snapshot before a slow history seed completes", async () => {
    const gateway = new MockGatewayClient();
    let releaseHistory!: () => void;
    gateway.historyResponse = new Promise((resolve) => {
      releaseHistory = () => resolve({
        ok: true,
        payload: { resolution: 0, samples: HISTORY_SAMPLES },
      });
    });
    const monitor = new SystemResourcesMonitor();
    monitor.start(gateway as never);

    await vi.waitFor(() => expect(monitor.data?.snapshot?.atMs).toBe(1_000_000));
    expect(monitor.data?.recent.map((point) => point.atMs)).toEqual([1_000_000]);
    expect(gateway.request).toHaveBeenCalledWith("system.resources.history", expect.anything());

    releaseHistory();
    await vi.waitFor(() => {
      expect(monitor.data?.recent.map((point) => point.atMs)).toEqual([
        980_000,
        990_000,
        1_000_000,
      ]);
    });
  });

  it("surfaces the RPC error message when status fails", async () => {
    const gateway = new MockGatewayClient();
    gateway.statusFails = true;
    const monitor = new SystemResourcesMonitor();
    monitor.start(gateway as never);

    await vi.waitFor(() => expect(monitor.error).toBe("boom"));
    expect(monitor.data).toBeNull();
  });

  it("applyEvent replaces the snapshot from a pressure broadcast and extends the ring", async () => {
    const gateway = new MockGatewayClient();
    const monitor = new SystemResourcesMonitor();
    monitor.start(gateway as never);
    await vi.waitFor(() => expect(monitor.data?.recent).toHaveLength(3));

    gateway.emit("system.resources.pressure", {
      snapshot: makeSnapshot({ atMs: 1_010_000, state: "high" }),
      previous: "ok",
    });

    expect(monitor.data?.snapshot?.state).toBe("high");
    expect(monitor.data?.recent.at(-1)?.atMs).toBe(1_010_000);
    expect(monitor.data?.stale).toBe(false);
  });

  it("applyEvent keeps safeMode when a pressure broadcast replaces the snapshot", async () => {
    // The pressure event payload carries no safeMode, so a rebuild that fails
    // to spread the previous state silently drops the field -- the same
    // mistake that once cost diskSafeguard. A dropped field un-renders the
    // safe-mode banner in the middle of the exact situation it exists for.
    const gateway = new MockGatewayClient();
    gateway.statusPayload = {
      ...gateway.statusPayload,
      safeMode: {
        active: true,
        locked: true,
        cause: "breaker-locked",
        sinceMs: 900_000,
        expiresAtMs: null,
        probableOomBootsInWindow: 3,
      },
    };
    const monitor = new SystemResourcesMonitor();
    monitor.start(gateway as never);
    await vi.waitFor(() => expect(monitor.data?.safeMode?.locked).toBe(true));

    gateway.emit("system.resources.pressure", {
      snapshot: { ...(monitor.data!.snapshot as object), atMs: 2_000_000 },
      previous: "ok",
    });

    expect(monitor.data?.safeMode?.locked).toBe(true);
  });

  it("ignores pressure broadcasts before any baseline snapshot exists", async () => {
    const gateway = new MockGatewayClient();
    gateway.statusFails = true;
    const monitor = new SystemResourcesMonitor();
    monitor.start(gateway as never);
    await vi.waitFor(() => expect(monitor.error).toBe("boom"));

    gateway.emit("system.resources.pressure", {
      snapshot: makeSnapshot({ atMs: 1_010_000, state: "critical" }),
      previous: "ok",
    });

    expect(monitor.data).toBeNull();
  });

  it("re-baselines after a reconnect (data cleared, then refetched)", async () => {
    const gateway = new MockGatewayClient();
    const monitor = new SystemResourcesMonitor();
    monitor.start(gateway as never);
    await vi.waitFor(() => expect(monitor.data?.recent).toHaveLength(3));

    gateway.emitStatus("disconnected");
    expect(monitor.data).toBeNull();

    gateway.emitStatus("connected");
    await vi.waitFor(() => expect(monitor.data).not.toBeNull());
    // Status fetched once per connection.
    const statusCalls = gateway.request.mock.calls.filter(
      (c) => c[0] === "system.resources.status",
    );
    expect(statusCalls).toHaveLength(2);
    // Ring reseeded from history after the wipe, not carried across.
    expect(monitor.data?.recent.map((p) => p.atMs)).toEqual([980_000, 990_000, 1_000_000]);
  });
});

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe("isStale", () => {
  it("flips strictly beyond 2.5x the sample interval for long intervals", () => {
    // 60s interval -> 150s threshold (the multiplier dominates the floor).
    expect(isStale(0, 60_000, 149_999)).toBe(false);
    expect(isStale(0, 60_000, 150_000)).toBe(false); // boundary is not stale
    expect(isStale(0, 60_000, 150_001)).toBe(true);
  });

  it("floors the threshold at 45s so short sample intervals cannot out-pace the 15s poll", () => {
    // Default 10s interval: 2.5x would be 25s, under the poll cadence -- the
    // 45s floor wins, so a single slow poll does not flicker the chip stale.
    expect(isStale(0, 10_000, 44_999)).toBe(false);
    expect(isStale(0, 10_000, 45_000)).toBe(false);
    expect(isStale(0, 10_000, 45_001)).toBe(true);
    // Minimum configurable interval (2s) behaves the same.
    expect(isStale(0, 2_000, 44_999)).toBe(false);
    expect(isStale(0, 2_000, 45_001)).toBe(true);
  });
});

describe("pressureTone", () => {
  it("maps the four server states onto the three UI tones", () => {
    expect(pressureTone("ok")).toBe("ok");
    expect(pressureTone("elevated")).toBe("warn");
    expect(pressureTone("high")).toBe("bad");
    expect(pressureTone("critical")).toBe("bad");
  });
});

describe("appendRingPoint", () => {
  it("dedupes on atMs and caps the ring length", () => {
    const snap = makeSnapshot({ atMs: 5_000 });
    let ring: SystemResourcesRingPoint[] = [];
    ring = appendRingPoint(ring, snap);
    expect(ring).toHaveLength(1);
    // Same sample again (poll faster than the sampler) -- no duplicate.
    ring = appendRingPoint(ring, snap);
    expect(ring).toHaveLength(1);

    for (let i = 1; i <= RECENT_RING_CAP + 5; i++) {
      ring = appendRingPoint(ring, makeSnapshot({ atMs: 5_000 + i * 10_000 }));
    }
    expect(ring).toHaveLength(RECENT_RING_CAP);
    // Oldest points dropped, newest kept.
    expect(ring.at(-1)?.atMs).toBe(5_000 + (RECENT_RING_CAP + 5) * 10_000);
  });

  it("returns the ring unchanged for a null snapshot", () => {
    const ring = [{ atMs: 1, cpuPercent: null, memUsedBytes: null, memLimitBytes: null }];
    expect(appendRingPoint(ring, null)).toBe(ring);
  });
});

describe("mergeResourceHistory", () => {
  it("keeps live points received during seeding and lets them win duplicates", () => {
    const history: SystemResourcesRingPoint[] = [
      { atMs: 10, cpuPercent: 1, memUsedBytes: 10, memLimitBytes: 100 },
      { atMs: 20, cpuPercent: 2, memUsedBytes: 20, memLimitBytes: 100 },
    ];
    const live: SystemResourcesRingPoint[] = [
      { atMs: 20, cpuPercent: 22, memUsedBytes: 22, memLimitBytes: 100 },
      { atMs: 30, cpuPercent: 3, memUsedBytes: 30, memLimitBytes: 100 },
    ];

    expect(mergeResourceHistory(history, live)).toEqual([
      history[0],
      live[0],
      live[1],
    ]);
  });
});

// ---------------------------------------------------------------------------
// useSystemResources capability gate
// ---------------------------------------------------------------------------

function createWrapper(gateway: MockGatewayClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(GatewayContext.Provider, { value: gateway as never }, children);
  };
}

describe("useSystemResources", () => {
  // Order matters: the lazy-start flag in monitors/hooks.ts is module-level,
  // so the "does not start" case must run before the "starts" case.
  it("does NOT start the monitor when the runtime lacks the capability", async () => {
    const gateway = new MockGatewayClient();
    gateway.features = { methods: ["health"], events: [] };
    const { result } = renderHook(() => useSystemResources(), {
      wrapper: createWrapper(gateway),
    });

    // Give any wrongly-scheduled fetch a beat to fire.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(gateway.request).not.toHaveBeenCalled();
    expect(result.current.data).toBeNull();
  });

  it("starts the monitor once connected with the capability advertised", async () => {
    const gateway = new MockGatewayClient();
    const { result } = renderHook(() => useSystemResources(), {
      wrapper: createWrapper(gateway),
    });

    await waitFor(() => expect(result.current.data).not.toBeNull());
    expect(gateway.request).toHaveBeenCalledWith("system.resources.status", {});
    expect(result.current.data?.snapshot?.state).toBe("ok");
  });
});
