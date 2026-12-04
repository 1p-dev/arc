import { afterEach, describe, expect, it } from "vitest";
import { buildWatcherHealthSummary, readWorkspaceWatcherHealth } from "./watcher-health.js";
import type { WorkspaceWatcherStats } from "./workspace-watcher.js";

const EVENTS_BOOT_STATE_KEY = Symbol.for("player-one.events.plugin-boot");

describe("watcher-health", () => {
  afterEach(() => {
    const g = globalThis as Record<PropertyKey, unknown>;
    delete g[EVENTS_BOOT_STATE_KEY];
  });

  it("returns undefined when the workspace watcher has not started", () => {
    expect(buildWatcherHealthSummary(null)).toBeUndefined();
    expect(readWorkspaceWatcherHealth()).toBeUndefined();
  });

  it("projects healthy native watcher stats without optional warning fields", () => {
    const stats: WorkspaceWatcherStats = {
      watcherCount: 1,
      workspaceCount: 359,
      backend: "parcel-watcher",
      degraded: false,
      overflowCount: 0,
      roots: [{ root: "/workspaces", workspaces: 359, entries: 0, refused: 0 }],
    };

    expect(buildWatcherHealthSummary(stats)).toEqual({
      backend: "parcel-watcher",
      degraded: false,
      watcherCount: 1,
      workspaceCount: 359,
      overflowCount: 0,
    });
  });

  it("surfaces degraded fallback, overflow counts, and catch-up status", () => {
    const stats: WorkspaceWatcherStats = {
      watcherCount: 2,
      workspaceCount: 12,
      backend: "mixed",
      degraded: true,
      overflowCount: 3,
      fallbackReasons: ["native_load_failed: missing prebuild"],
      catchup: [
        {
          root: "/workspaces",
          status: "reindex-queued",
          eventCount: 14_250,
          cap: 10_000,
          at: 1_700_000_000_000,
        },
      ],
      roots: [{ root: "/workspaces", workspaces: 12 }],
    };

    const g = globalThis as Record<PropertyKey, unknown>;
    g[EVENTS_BOOT_STATE_KEY] = {
      watcherInstance: { stats: () => stats },
    };

    expect(readWorkspaceWatcherHealth()).toEqual({
      backend: "mixed",
      degraded: true,
      watcherCount: 2,
      workspaceCount: 12,
      overflowCount: 3,
      fallbackReasons: ["native_load_failed: missing prebuild"],
      catchup: [
        {
          root: "/workspaces",
          status: "reindex-queued",
          eventCount: 14_250,
          cap: 10_000,
          at: 1_700_000_000_000,
        },
      ],
    });
  });

  it("surfaces inotifyQueueLimitLow when fs.inotify.max_queued_events is below 262,144", () => {
    const warning = {
      current: 16_384,
      recommended: 262_144,
      reason:
        "fs.inotify.max_queued_events is 16384 (recommended >= 262144); file changes during large bursts can be missed until a restart.",
    };
    const stats: WorkspaceWatcherStats = {
      watcherCount: 1,
      workspaceCount: 10,
      backend: "parcel-watcher",
      degraded: false,
      overflowCount: 0,
      inotifyQueueLimitLow: warning,
      roots: [{ root: "/workspaces", workspaces: 10, entries: 0, refused: 0 }],
    };

    expect(buildWatcherHealthSummary(stats)).toEqual({
      backend: "parcel-watcher",
      degraded: false,
      watcherCount: 1,
      workspaceCount: 10,
      overflowCount: 0,
      inotifyQueueLimitLow: warning,
    });
  });
});
