import { afterEach, describe, expect, it } from "vitest";
import { buildWatcherHealthSummary, readWorkspaceWatcherHealth } from "./watcher-health.js";
import type { WorkspaceWatcherStats } from "./workspace-watcher.js";

const EVENTS_BOOT_STATE_KEY = Symbol.for("player-one.events.plugin-boot");

function makeStats(overrides: Partial<WorkspaceWatcherStats> = {}): WorkspaceWatcherStats {
  return {
    watcherCount: 1,
    workspaceCount: 1,
    backend: "parcel-watcher",
    degraded: false,
    overflowCount: 0,
    roots: [{ root: "/srv/workspaces", workspaces: 1, entries: 0, refused: 0 }],
    foldNotifier: {
      pendingWorkspaces: 0,
      totalPendingFiles: 0,
      flushCount: 0,
    },
    ...overrides,
  };
}

describe("watcher-ignore-health (unified HealthSummary.watcher)", () => {
  const g = globalThis as Record<symbol, unknown>;
  let savedBootState: unknown;

  afterEach(() => {
    if (savedBootState === undefined) {
      delete g[EVENTS_BOOT_STATE_KEY];
    } else {
      g[EVENTS_BOOT_STATE_KEY] = savedBootState;
    }
    savedBootState = undefined;
  });

  it("omits ignore summary when watcher stats or custom watchIgnore patterns are absent", () => {
    expect(buildWatcherHealthSummary(null)).toBeUndefined();
    expect(buildWatcherHealthSummary(makeStats())?.ignore).toBeUndefined();
    expect(
      buildWatcherHealthSummary(makeStats({ watchIgnore: { patterns: [], overlaps: [] } }))?.ignore,
    ).toBeUndefined();
  });

  it("projects configured watchIgnore patterns and covered root overlaps onto HealthSummary.watcher", () => {
    const stats = makeStats({
      watchIgnore: {
        patterns: ["notes", "**/arc/arc-repos"],
        overlaps: [{ rule: "notes", kind: "workspace", label: "notes", path: "notes" }],
      },
    });
    expect(buildWatcherHealthSummary(stats)?.ignore).toEqual({
      patterns: ["notes", "**/arc/arc-repos"],
      overlaps: [{ rule: "notes", kind: "workspace", label: "notes", path: "notes" }],
    });
  });

  it("reads O(1) watchIgnore health from the events boot singleton via readWorkspaceWatcherHealth", () => {
    savedBootState = g[EVENTS_BOOT_STATE_KEY];
    delete g[EVENTS_BOOT_STATE_KEY];
    expect(readWorkspaceWatcherHealth()).toBeUndefined();

    g[EVENTS_BOOT_STATE_KEY] = {
      watcherInstance: {
        stats: () =>
          makeStats({
            watchIgnore: {
              patterns: ["memory"],
              overlaps: [
                {
                  rule: "memory",
                  kind: "memory-system",
                  label: "div-example",
                  path: "memory-systems/memories/div-example/memory",
                },
              ],
            },
          }),
      },
    };
    expect(readWorkspaceWatcherHealth()?.ignore).toEqual({
      patterns: ["memory"],
      overlaps: [
        {
          rule: "memory",
          kind: "memory-system",
          label: "div-example",
          path: "memory-systems/memories/div-example/memory",
        },
      ],
    });
  });
});
