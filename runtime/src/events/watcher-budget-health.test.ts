import { afterEach, describe, expect, it } from "vitest";
import { buildWatcherBudgetHealthSummary, readWorkspaceWatcherBudgetHealth } from "./watcher-budget-health.js";
import type { WorkspaceWatcherStats } from "./workspace-watcher.js";

const EVENTS_BOOT_STATE_KEY = Symbol.for("player-one.events.plugin-boot");

function makeStats(overrides: Partial<WorkspaceWatcherStats> = {}): WorkspaceWatcherStats {
  return {
    watcherCount: 1,
    workspaceCount: 2,
    budgetExhausted: false,
    entries: 120,
    maxEntries: 50_000,
    refused: 0,
    pendingReadmit: 0,
    readmitOverflow: 0,
    roots: [
      {
        root: "/srv/workspaces",
        workspaces: 2,
        entries: 120,
        refused: 0,
      },
    ],
    foldNotifier: {
      pendingWorkspaces: 0,
      totalPendingFiles: 0,
      flushCount: 0,
    },
    ...overrides,
  };
}

describe("watcher-budget-health", () => {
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

  it("returns undefined when watcher stats are absent", () => {
    expect(buildWatcherBudgetHealthSummary(null)).toBeUndefined();
  });

  it("projects healthy and exhausted watcher budget stats", () => {
    expect(buildWatcherBudgetHealthSummary(makeStats())).toEqual({
      exhausted: false,
      entries: 120,
      maxEntries: 50_000,
      refused: 0,
      pendingReadmit: 0,
      readmitOverflow: 0,
    });

    expect(
      buildWatcherBudgetHealthSummary(
        makeStats({
          budgetExhausted: true,
          entries: 50_000,
          maxEntries: 50_000,
          refused: 42,
          pendingReadmit: 15,
          readmitOverflow: 0,
        }),
      ),
    ).toEqual({
      exhausted: true,
      entries: 50_000,
      maxEntries: 50_000,
      refused: 42,
      pendingReadmit: 15,
      readmitOverflow: 0,
    });

    // Overflow keeps exhausted=true even after entries drop below maxEntries and queue drains.
    expect(
      buildWatcherBudgetHealthSummary(
        makeStats({
          budgetExhausted: undefined,
          entries: 100,
          maxEntries: 50_000,
          refused: 2500,
          pendingReadmit: 0,
          readmitOverflow: 500,
        }),
      ),
    ).toEqual({
      exhausted: true,
      entries: 100,
      maxEntries: 50_000,
      refused: 2500,
      pendingReadmit: 0,
      readmitOverflow: 500,
    });
  });

  it("reads O(1) watcher budget state from the events boot singleton", () => {
    savedBootState = g[EVENTS_BOOT_STATE_KEY];
    delete g[EVENTS_BOOT_STATE_KEY];
    expect(readWorkspaceWatcherBudgetHealth()).toBeUndefined();

    g[EVENTS_BOOT_STATE_KEY] = {
      watcherInstance: {
        stats: () =>
          makeStats({
            budgetExhausted: true,
            entries: 50_000,
            refused: 7,
            pendingReadmit: 7,
            readmitOverflow: 0,
          }),
      },
    };
    expect(readWorkspaceWatcherBudgetHealth()).toEqual({
      exhausted: true,
      entries: 50_000,
      maxEntries: 50_000,
      refused: 7,
      pendingReadmit: 7,
      readmitOverflow: 0,
    });
  });
});
