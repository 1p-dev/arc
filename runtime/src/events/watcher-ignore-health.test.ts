import { afterEach, describe, expect, it } from "vitest";
import { buildWatcherIgnoreHealthSummary, readWorkspaceWatcherIgnoreHealth } from "./watcher-ignore-health.js";
import type { WorkspaceWatcherStats } from "./workspace-watcher.js";

const EVENTS_BOOT_STATE_KEY = Symbol.for("player-one.events.plugin-boot");

function makeStats(overrides: Partial<WorkspaceWatcherStats> = {}): WorkspaceWatcherStats {
  return {
    watcherCount: 1,
    workspaceCount: 1,
    roots: [{ root: "/srv/workspaces", workspaces: 1, entries: 10, refused: 0 }],
    foldNotifier: {
      pendingWorkspaces: 0,
      totalPendingFiles: 0,
      flushCount: 0,
    },
    ...overrides,
  };
}

describe("watcher-ignore-health", () => {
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

  it("returns undefined when watcher stats or custom watchIgnore patterns are absent", () => {
    expect(buildWatcherIgnoreHealthSummary(null)).toBeUndefined();
    expect(buildWatcherIgnoreHealthSummary(makeStats())).toBeUndefined();
    expect(buildWatcherIgnoreHealthSummary(makeStats({ watchIgnore: { patterns: [], overlaps: [] } }))).toBeUndefined();
  });

  it("projects configured watchIgnore patterns and covered root overlaps", () => {
    const stats = makeStats({
      watchIgnore: {
        patterns: ["notes", "**/arc/arc-repos"],
        overlaps: [{ rule: "notes", kind: "workspace", label: "notes", path: "notes" }],
      },
    });
    expect(buildWatcherIgnoreHealthSummary(stats)).toEqual({
      patterns: ["notes", "**/arc/arc-repos"],
      overlaps: [{ rule: "notes", kind: "workspace", label: "notes", path: "notes" }],
    });
  });

  it("reads O(1) watchIgnore health from the events boot singleton", () => {
    savedBootState = g[EVENTS_BOOT_STATE_KEY];
    delete g[EVENTS_BOOT_STATE_KEY];
    expect(readWorkspaceWatcherIgnoreHealth()).toBeUndefined();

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
                  label: "div-arc",
                  path: "memory-systems/memories/div-arc/memory",
                },
              ],
            },
          }),
      },
    };
    expect(readWorkspaceWatcherIgnoreHealth()).toEqual({
      patterns: ["memory"],
      overlaps: [
        {
          rule: "memory",
          kind: "memory-system",
          label: "div-arc",
          path: "memory-systems/memories/div-arc/memory",
        },
      ],
    });
  });
});
