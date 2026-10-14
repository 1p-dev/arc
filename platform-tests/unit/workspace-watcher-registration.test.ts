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

// Mutable so one case can move the base onto the Player One spelling while the
// persisted rows keep the old one (see the last describe).
const base = vi.hoisted(() => ({ path: "/base/workspaces" }));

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

// TWO factories now, not one. Before chunk 08 moved the watcher these names
// came from one seam (`player-one/plugin-sdk/player-one-domain-events`) and had to be one
// mock; the watcher is runtime code now and takes the bus and the publishers
// from their own modules, so each gets its own. Left as the single seam mock,
// both doubles are INERT -- the real subscriber runs, `capturedSubscriber`
// stays null, and the registration counts below come out wrong rather than the
// suite failing to load.
vi.mock("../../runtime/src/infra/domain-events/bus.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  subscribeDomainEvents: (callback: (event: Record<string, unknown>) => void) => {
    capturedSubscriber = callback;
    return () => {
      capturedSubscriber = null;
    };
  },
}));

vi.mock("../../runtime/src/infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitWorkspaceFilesUpdated: () => undefined,
}));

vi.mock("../../runtime/src/jobs/store/jobs.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  updatePlanTimestampForWorkspace: () => undefined,
}));

vi.mock("../../runtime/src/workspaces/files.js", () => ({
  resolveWorkspaceBase: () => base.path,
}));

vi.mock("../../runtime/src/events/fold-change-notifier.js", () => ({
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

vi.mock("../../runtime/src/workspaces/manager.js", () => ({
  workspaceList: async () => [...workspaces.values()],
  workspaceGet: async (id: string) => workspaces.get(id) ?? null,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, existsSync: () => true };
});

const { startWorkspaceWatcher } = await import("../../runtime/src/events/workspace-watcher.js");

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
    base.path = "/base/workspaces";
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

/**
 * CHARACTERISATION, not a wish (operator ruling of 2026-09-02, the spelling
 * flip). The resolver now answers `~/.1p/workspaces` as the base, while the
 * `workspaces.localPath` column keeps whatever spelling was current when the
 * row was written -- `~/.1p/workspaces/...` on every migrated host, and
 * never rewritten by design.
 *
 * So an existing workspace no longer tests as "under the base" and is watched
 * on a root of its own instead of sharing the base watcher. That is a cost (one
 * chokidar instance per workspace rather than one for all of them), not a
 * fault: the root, chokidar's event paths and the row all carry the SAME old
 * spelling, so events are still attributed and Fold is still notified.
 *
 * It is pinned because the tempting one-line "fix" -- matching the base over
 * both spellings so these fall back under it -- would make chokidar emit
 * Player One-spelled paths against old-spelled rows and silently stop matching
 * anything. Converging this needs the event-to-workspace match canonicalised
 * in the same change, and that is not this lane's.
 */
describe("workspace watcher after the config-home spelling flip", () => {
  beforeEach(() => {
    watcherInstances.length = 0;
    capturedSubscriber = null;
    base.path = "/home/x/.1p/workspaces";
    workspaces.clear();
    workspaces.set("ws-a", { id: "ws-a", localPath: "/home/x/.1p/workspaces/alpha" });
  });

  it("watches an old-spelled persisted workspace on its own root, not the Player One base", async () => {
    const watcher = startWorkspaceWatcher();
    await settle();

    const stats = watcher.stats();
    expect(stats.workspaceCount).toBe(1);
    // The root is the OLD spelling, which is what keeps the watcher's event
    // paths comparable with the row it has to attribute them to. The Player One
    // base gets no watcher at all, because nothing tests as under it.
    expect(stats.roots).toEqual([{ root: "/home/x/.1p/workspaces/alpha", workspaces: 1 }]);
    watcher.stop();
  });

  it("control: a row written under the NEW base still shares the base watcher", async () => {
    // Without this the pin above would pass for a watcher that had stopped
    // grouping under the base at all.
    workspaces.set("ws-b", { id: "ws-b", localPath: "/home/x/.1p/workspaces/beta" });
    const watcher = startWorkspaceWatcher();
    await settle();

    const stats = watcher.stats();
    expect(stats.workspaceCount).toBe(2);
    expect(stats.roots).toContainEqual({ root: "/home/x/.1p/workspaces", workspaces: 1 });
    watcher.stop();
  });
});
