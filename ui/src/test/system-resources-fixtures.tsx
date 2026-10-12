/**
 * Fixtures for the resources chip and its corner readout: one snapshot with
 * every field the panel reads, the gateway that answers the monitor, and a
 * probe for the route a click lands on. The resources monitor is module-level
 * and starts once per test file with the first connected gateway, so each
 * test file that drives it gets its own copy of the monitor by being its own
 * file; the fixtures are shared here instead of copied.
 */
import { useLocation } from "react-router-dom";
import { vi } from "vitest";
import type { ResourceSnapshot } from "@/monitors/system-resources";

// eslint-disable-next-line react-refresh/only-export-components -- a test fixture, never hot-reloaded.
export function resourceSnapshot(overrides: Partial<ResourceSnapshot> = {}): ResourceSnapshot {
  return {
    v: 1,
    atMs: Date.now(),
    state: "ok",
    sampleIntervalMs: 10_000,
    cgroupMode: "v2",
    memory: {
      currentBytes: 900_000_000,
      workingSetBytes: 760_000_000,
      limitBytes: 2_000_000_000,
      fraction: 0.38,
    },
    cpu: { percent: 12.2, throttledPercent: 0, cpuLimit: 2 },
    activity: { activeTasks: 2, queuedTasks: 1 },
    topProcesses: [
      { pid: 51, ppid: 1, name: "chrome", rssBytes: 180_000_000 },
    ],
    projectedMsToLimit: null,
    disk: {
      state: "ok",
      atMs: Date.now(),
      fraction: 0.42,
      mounts: [
        {
          path: "/data/state",
          label: "state",
          totalBytes: 20_000_000_000,
          freeBytes: 11_600_000_000,
          fraction: 0.42,
        },
      ],
    },
    ...overrides,
  };
}

export class MockGatewayClient {
  status = "connected";
  error = null;
  snapshot = null;
  serverInfo = null;
  features: { methods: string[]; events: string[] } | null = {
    methods: ["system.resources.status", "system.resources.history", "system.resources.events"],
    events: ["system.resources.pressure"],
  };

  private statusSubs = new Set<(status: string, error?: string) => void>();
  private eventSubs = new Map<string, Set<(payload: unknown) => void>>();

  request = vi.fn(async (method: string) => {
    switch (method) {
      case "system.resources.status":
        return {
          ok: true,
          payload: {
            available: true,
            stale: false,
            agentsRunning: 4,
            snapshot: resourceSnapshot(),
            browser: {
              sessions: [
                {
                  profile: "research",
                  transportPid: 50,
                  ageMs: 600_000,
                  idleMs: 120_000,
                  ready: true,
                  activeCalls: 0,
                  owned: true,
                },
              ],
              recentReleases: [],
              profiles: [
                {
                  profile: "research",
                  transport: "chrome-mcp",
                  tabCount: 3,
                  processCount: 6,
                  state: "running",
                  connectionCount: 1,
                  activeCalls: 0,
                  idleMs: 120_000,
                },
              ],
              processes: {
                available: true,
                count: 6,
                privateBytes: 420_000_000,
                measuredCount: 6,
              },
            },
            execReservations: {
              reservationCount: 1,
              activeReservedBytes: 536_870_912,
              reservations: [],
              reconciliation: { checkedAtMs: Date.now(), released: [] },
            },
          },
        };
      case "system.resources.history":
        return { ok: true, payload: { resolution: 0, samples: [] } };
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

  emit(event: string, payload: unknown) {
    for (const handler of this.eventSubs.get(event) ?? []) handler(payload);
  }
}

export function LocationProbe() {
  const location = useLocation();
  return <output aria-label="Current route">{location.pathname}{location.search}{location.hash}</output>;
}
