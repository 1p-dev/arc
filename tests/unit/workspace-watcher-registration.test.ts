import { beforeEach, describe, expect, it, vi } from "vitest";

// Regression cover for the duplicate-registration leak found on 2026-08-15.
//
// `workspace.updated` fires on every scheduled sync pass -- once a minute per
// mounted workspace, whether or not the sync moved a file -- and the watcher's
// re-add path pushed onto the covering root's entry array without checking
// whether the workspace was already registered. A tenant idle for 5.4 hours
// held 376 entries for 52 real workspaces. The array is also walked by
// matchWorkspace() on every filesystem event, so the duplicates cost CPU per
// event, not just bytes.
//
// These tests drive the real domain-event handler and read the same
// `stats().workspaceCount` that `search.index.status` exposes, which is the
// counter the live diagnosis used.

const watcherInstances: Array<{ root: string; closed: boolean }> = [];
let capturedSubscriber: ((event: Record<string, unknown>) => void) | null = null;

vi.mock("chokidar", () => ({
  default: {
    watch: (root: string) => {
      const instance = { root, closed: false };
      watcherInstances.push(instance);
      return {
        on: () => undefined,
        close: () => {
          instance.closed = true;
        },
      };
    },
  },
}));

// One factory, not two: the bus and the publishers are one seam now, so a
// second vi.mock on the same specifier would simply replace the first and the
// captured subscriber would never be set. importOriginal plus overrides,
// because the seam also carries the store and the maintenance pass.
vi.mock("easy/plugin-sdk/easy-domain-events", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  subscribeDomainEvents: (callback: (event: Record<string, unknown>) => void) => {
    capturedSubscriber = callback;
    return () => {
      capturedSubscriber = null;
    };
  },
  emitWorkspaceFilesUpdated: () => undefined,
}));

vi.mock("../../plugin/src/registry.js", () => ({
  updatePlanTimestampForWorkspace: () => undefined,
}));

vi.mock("../../easyclaw/src/workspaces/files.js", () => ({
  resolveWorkspaceBase: () => "/base/workspaces",
}));

vi.mock("../../plugin/src/events/fold-change-notifier.js", () => ({
  createFoldChangeNotifier: () => ({
    recordChange: () => undefined,
    recordRemoval: () => undefined,
    recordMemorySystemChange: () => undefined,
    recordMemorySystemRemoval: () => undefined,
    stop: () => undefined,
    stats: () => ({ pendingWorkspaces: 0, totalPendingFiles: 0, flushCount: 0 }),
  }),
}));

const workspaces = new Map<string, { id: string; localPath: string; kind?: string }>([
  ["ws-a", { id: "ws-a", localPath: "/base/workspaces/alpha" }],
]);

vi.mock("../../plugin/src/tools/workspace-manager.js", () => ({
  workspaceList: async () => [...workspaces.values()],
  workspaceGet: async (id: string) => workspaces.get(id) ?? null,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, existsSync: () => true };
});

const { startWorkspaceWatcher } = await import("../../plugin/src/events/workspace-watcher.js");

/** Let the watcher's `workspaceList().then(...)` and each `workspaceGet` settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

async function emitWorkspaceUpdated(workspaceId: string): Promise<void> {
  capturedSubscriber?.({ type: "workspace.updated", workspaceId });
  await settle();
}

describe("workspace watcher registration", () => {
  beforeEach(() => {
    watcherInstances.length = 0;
    capturedSubscriber = null;
    workspaces.clear();
    workspaces.set("ws-a", { id: "ws-a", localPath: "/base/workspaces/alpha" });
  });

  it("registers each workspace once no matter how often workspace.updated fires", async () => {
    const watcher = startWorkspaceWatcher();
    await settle();
    expect(watcher.stats().workspaceCount).toBe(1);

    // One scheduled sync pass an hour, at the real one-per-minute cadence.
    for (let minute = 0; minute < 60; minute++) await emitWorkspaceUpdated("ws-a");

    // Pre-fix this was 61: the initial registration plus one push per event.
    expect(watcher.stats().workspaceCount).toBe(1);
    expect(watcher.stats().roots).toEqual([{ root: "/base/workspaces", workspaces: 1 }]);
    watcher.stop();
  });

  it("still registers a workspace it has not seen before", async () => {
    const watcher = startWorkspaceWatcher();
    await settle();

    workspaces.set("ws-b", { id: "ws-b", localPath: "/base/workspaces/beta" });
    await emitWorkspaceUpdated("ws-b");
    await emitWorkspaceUpdated("ws-b");

    // Deduping must not turn into "drop everything after the first".
    expect(watcher.stats().workspaceCount).toBe(2);
    watcher.stop();
  });

  it("moves a workspace between roots when its localPath changes", async () => {
    const watcher = startWorkspaceWatcher();
    await settle();

    workspaces.set("ws-a", { id: "ws-a", localPath: "/elsewhere/alpha" });
    await emitWorkspaceUpdated("ws-a");

    const stats = watcher.stats();
    expect(stats.workspaceCount).toBe(1);
    expect(stats.roots).toContainEqual({ root: "/elsewhere/alpha", workspaces: 1 });

    // The base root keeps its watcher even with no entries left: workspaces
    // created under it later must still be seen without a restart. Only a
    // custom per-workspace root is torn down when it empties.
    expect(stats.roots).toContainEqual({ root: "/base/workspaces", workspaces: 0 });
    watcher.stop();
  });

  it("drops the registration when a workspace moves onto a skipped path", async () => {
    const watcher = startWorkspaceWatcher();
    await settle();

    // /tmp is in SKIP_PREFIXES: the old entry must go rather than linger
    // pointing at a tree the workspace no longer occupies.
    workspaces.set("ws-a", { id: "ws-a", localPath: "/tmp/alpha" });
    await emitWorkspaceUpdated("ws-a");

    expect(watcher.stats().workspaceCount).toBe(0);
    watcher.stop();
  });
});
