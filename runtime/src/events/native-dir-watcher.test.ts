import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isWorkspaceIgnoredRelativePath } from "../workspaces/watch-ignore.js";
import {
  resetNativeDirWatcherLogStateForTests,
  snapshotPathForRoot,
  watchDirectory,
  type DirWatchEvent,
  type DirWatcherHandle,
  type ParcelWatcherEvent,
  type ParcelWatcherModule,
} from "./native-dir-watcher.js";

const openHandles: DirWatcherHandle[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  resetNativeDirWatcherLogStateForTests();
  await Promise.all(openHandles.splice(0).map((h) => h.close()));
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

/** Count total kernel inotify watches currently held by this Linux process. */
function countProcessInotifyWatches(): number | null {
  if (process.platform !== "linux") {
    return null;
  }
  let fdNames: string[];
  try {
    fdNames = fs.readdirSync("/proc/self/fdinfo");
  } catch {
    return null;
  }
  let watches = 0;
  for (const fd of fdNames) {
    try {
      const content = fs.readFileSync(`/proc/self/fdinfo/${fd}`, "utf8");
      if (!content.includes("inotify wd:")) {
        continue;
      }
      for (const line of content.split("\n")) {
        if (line.startsWith("inotify wd:")) {
          watches += 1;
        }
      }
    } catch {
      // fd closed while scanning
    }
  }
  return watches;
}

async function waitForEvent(
  events: DirWatchEvent[],
  predicate: (ev: DirWatchEvent) => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (events.some(predicate)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(
    `Timed out waiting for matching watcher event (received ${events.length} events: ${events.map((e) => `${e.type}:${e.path}`).join(", ")})`,
  );
}

describe("native-dir-watcher (@parcel/watcher + chokidar fallback)", () => {
  it("watches a root nested inside /tmp and a dot-dir while ignoring tmp/, dot-dirs, node_modules, __pycache__, venv, and captures below root", async () => {
    // Both /tmp AND .1p sit ABOVE the watched root; neither may cause the root to be ignored.
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-watch-")));
    tempDirs.push(outer);
    const root = path.join(outer, ".1p", "workspaces");
    fs.mkdirSync(path.join(root, "main"), { recursive: true });
    fs.mkdirSync(path.join(root, "daedalus", "tmp", "sub"), { recursive: true });
    fs.mkdirSync(path.join(root, "daedalus", "nested", "tmp"), { recursive: true });
    fs.mkdirSync(path.join(root, "daedalus", ".git", "objects"), { recursive: true });
    fs.mkdirSync(path.join(root, "daedalus", ".cache"), { recursive: true });
    fs.mkdirSync(path.join(root, "daedalus", "node_modules", "pkg"), { recursive: true });
    fs.mkdirSync(path.join(root, "daedalus", "__pycache__"), { recursive: true });
    fs.mkdirSync(path.join(root, "daedalus", "venv", "lib"), { recursive: true });
    fs.mkdirSync(path.join(root, "daedalus", "captures"), { recursive: true });

    const events: DirWatchEvent[] = [];
    const handle = watchDirectory({
      root,
      onBatch: (batch) => {
        events.push(...batch);
      },
    });
    openHandles.push(handle);
    await handle.ready;

    expect(handle.state().backend).toBe("parcel-watcher");
    expect(handle.state().degraded).toBe(false);
    expect(handle.state().refused).toBe(0);

    // Write ignored files first:
    fs.writeFileSync(path.join(root, "daedalus", "tmp", "sub", "ignored.txt"), "x");
    fs.writeFileSync(path.join(root, "daedalus", "nested", "tmp", "ignored2.txt"), "x");
    fs.writeFileSync(path.join(root, "daedalus", ".git", "objects", "aa"), "x");
    fs.writeFileSync(path.join(root, "daedalus", ".cache", "c.bin"), "x");
    fs.writeFileSync(path.join(root, "daedalus", "node_modules", "pkg", "index.js"), "x");
    fs.writeFileSync(path.join(root, "daedalus", "__pycache__", "m.pyc"), "x");
    fs.writeFileSync(path.join(root, "daedalus", "venv", "lib", "s.py"), "x");
    fs.writeFileSync(path.join(root, "daedalus", "captures", "0123456789abcdef0123456789abcdef.json"), "{}");

    // Write watched files (including tmp.txt and captures/photo.png):
    const liveNote = path.join(root, "main", "notes.md");
    const tmpFile = path.join(root, "daedalus", "tmp.txt");
    const photoFile = path.join(root, "daedalus", "captures", "photo.png");
    fs.writeFileSync(liveNote, "hello");
    fs.writeFileSync(tmpFile, "not a dir");
    fs.writeFileSync(photoFile, "img");

    await waitForEvent(events, (e) => e.path === liveNote);
    await waitForEvent(events, (e) => e.path === tmpFile);
    await waitForEvent(events, (e) => e.path === photoFile);

    // Delete liveNote and confirm delete event arrives:
    fs.unlinkSync(liveNote);
    await waitForEvent(events, (e) => e.path === liveNote && e.type === "delete");

    // None of the ignored paths may have been delivered:
    const rels = events.map((e) => path.relative(root, e.path).replace(/\\/g, "/"));
    expect(rels.some((r) => r.includes("/tmp/") || r.startsWith("tmp/"))).toBe(false);
    expect(rels.some((r) => r.includes(".git") || r.includes(".cache"))).toBe(false);
    expect(rels.some((r) => r.includes("node_modules") || r.includes("__pycache__") || r.includes("venv"))).toBe(false);
    expect(rels.some((r) => r.includes("0123456789abcdef0123456789abcdef.json"))).toBe(false);
  });

  it("prunes tmp/, .git/, and node_modules/ BEFORE allocating Linux kernel inotify watches", async () => {
    const before = countProcessInotifyWatches();
    if (before === null) {
      return; // Linux-only kernel fdinfo check
    }

    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-inotify-prune-")));
    tempDirs.push(outer);
    const root = path.join(outer, ".1p", "workspaces");
    fs.mkdirSync(path.join(root, "main", "docs"), { recursive: true });
    for (let i = 0; i < 30; i++) {
      fs.mkdirSync(path.join(root, "daedalus", "tmp", `gwt-${i}`), { recursive: true });
      fs.mkdirSync(path.join(root, "daedalus", ".git", "objects", `o-${i}`), { recursive: true });
      fs.mkdirSync(path.join(root, "daedalus", "node_modules", `pkg-${i}`), { recursive: true });
    }

    const handle = watchDirectory({
      root,
      onBatch: () => {},
    });
    openHandles.push(handle);
    await handle.ready;

    expect(handle.state().backend).toBe("parcel-watcher");
    const after = countProcessInotifyWatches()!;
    const allocated = after - before;
    console.log(JSON.stringify({ inotifyBefore: before, inotifyAfter: after, allocatedFor90IgnoredDirs: allocated }));

    // Only root + main + main/docs + daedalus = 4 non-ignored dirs (far below the 90+ ignored dirs).
    expect(allocated).toBeGreaterThanOrEqual(1);
    expect(allocated).toBeLessThan(15);
  });

  it("does not loop or escape through out-of-root and self-referential symlinks", async () => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-symlink-")));
    tempDirs.push(outer);
    const root = path.join(outer, "workspaces");
    const outside = path.join(outer, "outside");
    fs.mkdirSync(path.join(root, "ws"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, path.join(root, "ws", "ext-link"));
    fs.symlinkSync(root, path.join(root, "ws", "loop-link"));

    const events: DirWatchEvent[] = [];
    const handle = watchDirectory({
      root,
      onBatch: (batch) => events.push(...batch),
    });
    openHandles.push(handle);
    await handle.ready;

    fs.writeFileSync(path.join(outside, "secret.txt"), "nope");
    const okFile = path.join(root, "ws", "ok.md");
    fs.writeFileSync(okFile, "ok");
    await waitForEvent(events, (e) => e.path === okFile);

    expect(events.some((e) => e.path.startsWith(outside))).toBe(false);
  });

  it("chunks large native batches across event-loop turns and handles overflow/ENOSPC errors", async () => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-chunk-")));
    tempDirs.push(outer);
    const root = path.join(outer, "workspaces");
    fs.mkdirSync(root, { recursive: true });

    const captured: { cb: ((err: Error | null, events: ParcelWatcherEvent[]) => unknown) | null } = { cb: null };
    const fakeParcel: ParcelWatcherModule = {
      subscribe: async (_dir, fn) => {
        captured.cb = fn;
        return { unsubscribe: async () => {} };
      },
    };

    const sliceSizes: number[] = [];
    const errors: Array<{ overflow: boolean; enospc: boolean }> = [];
    const handle = watchDirectory({
      root,
      batchSliceSize: 250,
      parcelLoader: async () => fakeParcel,
      onBatch: (batch) => sliceSizes.push(batch.length),
      onError: (_err, info) => errors.push(info),
    });
    openHandles.push(handle);
    await handle.ready;

    const synthetic: ParcelWatcherEvent[] = Array.from({ length: 1_100 }, (_, i) => ({
      type: "delete",
      path: path.join(root, "ws", `f-${i}.txt`),
    }));
    captured.cb?.(null, synthetic);

    // Wait for chunked setImmediate slices to finish:
    await vi.waitFor(() => {
      const total = sliceSizes.reduce((acc, n) => acc + n, 0);
      expect(total).toBe(1_100);
    });
    expect(sliceSizes).toEqual([250, 250, 250, 250, 100]);

    // Simulate IN_Q_OVERFLOW and ENOSPC:
    captured.cb?.(new Error("inotify queue overflow (IN_Q_OVERFLOW)"), []);
    expect(handle.state().overflowCount).toBe(1);
    const enospcErr = Object.assign(new Error("ENOSPC: System limit for number of file watchers reached"), {
      code: "ENOSPC",
    });
    captured.cb?.(enospcErr, []);
    expect(handle.state().degraded).toBe(true);
    expect(errors).toEqual([
      { overflow: true, enospc: false },
      { overflow: false, enospc: true },
    ]);
  });

  it("falls back cleanly to bounded chokidar when @parcel/watcher fails to load", async () => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-fallback-")));
    tempDirs.push(outer);
    const root = path.join(outer, "workspaces");
    fs.mkdirSync(path.join(root, "main"), { recursive: true });

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const events: DirWatchEvent[] = [];
    const handle = watchDirectory({
      root,
      logger,
      parcelLoader: async () => {
        throw new Error("No prebuild found for test-arch");
      },
      onBatch: (batch) => events.push(...batch),
    });
    openHandles.push(handle);
    await handle.ready;

    expect(handle.state().backend).toBe("chokidar-fallback");
    expect(handle.state().degraded).toBe(true);
    expect(handle.state().fallbackReason).toContain("No prebuild found");
    expect(logger.warn).toHaveBeenCalledTimes(1);

    const file = path.join(root, "main", "fallback-check.md");
    fs.writeFileSync(file, "works");
    await waitForEvent(events, (e) => e.path === file);
  });

  it("persists a restart snapshot and replays offline create/update/delete via getEventsSince", async () => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-snapshot-")));
    tempDirs.push(outer);
    const root = path.join(outer, ".1p", "workspaces");
    const snapDir = path.join(outer, "state", "watcher-snapshots");
    fs.mkdirSync(path.join(root, "main"), { recursive: true });
    fs.mkdirSync(path.join(root, "daedalus", "tmp"), { recursive: true });

    const existingFile = path.join(root, "main", "existing.md");
    const removedFile = path.join(root, "main", "to-delete.md");
    fs.writeFileSync(existingFile, "v1");
    fs.writeFileSync(removedFile, "bye");

    // Boot 1: establishes baseline snapshot on disk.
    const boot1 = watchDirectory({
      root,
      snapshot: { dir: snapDir, refreshIntervalMs: 0 },
      onBatch: () => {},
    });
    openHandles.push(boot1);
    await boot1.ready;
    expect(boot1.state().catchup?.status).toBe("baseline");
    const snapFile = snapshotPathForRoot(snapDir, root);
    expect(fs.existsSync(snapFile)).toBe(true);
    await boot1.close();

    // Offline mutations while watcher is stopped (including an ignored tmp/ write):
    const createdFile = path.join(root, "main", "offline-created.md");
    fs.writeFileSync(createdFile, "created while stopped");
    fs.writeFileSync(existingFile, "v2 updated while stopped");
    fs.unlinkSync(removedFile);
    fs.writeFileSync(path.join(root, "daedalus", "tmp", "ignored-offline.txt"), "skip me");

    // Boot 2: replays offline changes via getEventsSince without dropping them.
    const replayed: DirWatchEvent[] = [];
    const boot2 = watchDirectory({
      root,
      snapshot: { dir: snapDir, refreshIntervalMs: 0 },
      onBatch: (batch) => replayed.push(...batch),
    });
    openHandles.push(boot2);
    await boot2.ready;

    expect(boot2.state().catchup?.status).toBe("replayed");
    expect(boot2.state().catchup?.eventCount).toBe(3);
    expect(replayed.some((e) => e.path === createdFile && e.type === "create")).toBe(true);
    expect(replayed.some((e) => e.path === existingFile && e.type === "update")).toBe(true);
    expect(replayed.some((e) => e.path === removedFile && e.type === "delete")).toBe(true);
    expect(replayed.some((e) => e.path.includes("ignored-offline.txt"))).toBe(false);
  });

  it("queues incremental Fold reindex above replay cap and only advances snapshot if queueing succeeds", async () => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-cap-")));
    tempDirs.push(outer);
    const root = path.join(outer, "workspaces");
    const snapDir = path.join(outer, "snapshots");
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(snapDir, { recursive: true });
    const snapFile = snapshotPathForRoot(snapDir, root);
    fs.writeFileSync(snapFile, "old-snapshot-bytes");

    let writeSnapshotCalls = 0;
    const hugeDiff: ParcelWatcherEvent[] = Array.from({ length: 12 }, (_, i) => ({
      type: "update",
      path: path.join(root, "ws", `f-${i}.md`),
    }));
    const fakeParcel: ParcelWatcherModule = {
      subscribe: async () => ({ unsubscribe: async () => {} }),
      getEventsSince: async () => hugeDiff,
      writeSnapshot: async (_dir, target) => {
        if (target.startsWith(`${snapFile}.`)) {
          writeSnapshotCalls += 1;
        }
        fs.writeFileSync(target, "new-snapshot-bytes");
        return target;
      },
    };

    // Case 1: onReplayCapExceeded returns false -> snapshot MUST NOT be overwritten, degraded=true.
    const failedEvents: DirWatchEvent[] = [];
    const failHandle = watchDirectory({
      root,
      parcelLoader: async () => fakeParcel,
      snapshot: {
        dir: snapDir,
        maxReplayEvents: 10,
        refreshIntervalMs: 0,
        onReplayCapExceeded: async () => false,
      },
      onBatch: (batch) => failedEvents.push(...batch),
    });
    openHandles.push(failHandle);
    await failHandle.ready;

    expect(failHandle.state().catchup?.status).toBe("reindex-failed");
    expect(failHandle.state().degraded).toBe(true);
    expect(writeSnapshotCalls).toBe(0);
    expect(fs.readFileSync(snapFile, "utf8")).toBe("old-snapshot-bytes");
    expect(failedEvents).toHaveLength(0);
    await failHandle.close();

    // Case 2: onReplayCapExceeded returns true -> health reports reindex-queued and snapshot advances.
    const okHandle = watchDirectory({
      root,
      parcelLoader: async () => fakeParcel,
      snapshot: {
        dir: snapDir,
        maxReplayEvents: 10,
        refreshIntervalMs: 0,
        commitSettleMs: 10,
        onReplayCapExceeded: async () => true,
      },
      onBatch: () => {},
    });
    openHandles.push(okHandle);
    await okHandle.ready;

    expect(okHandle.state().catchup?.status).toBe("reindex-queued");
    expect(okHandle.state().degraded).toBe(false);
    await vi.waitFor(() => {
      expect(writeSnapshotCalls).toBeGreaterThanOrEqual(1);
      expect(fs.readFileSync(snapFile, "utf8")).toBe("new-snapshot-bytes");
    });
  });

  it("holds snapshot commits until Fold is quiescent, sweeps stale *.tmp files, and routes diff errors to diff-failed", async () => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-barrier-")));
    tempDirs.push(outer);
    const root = path.join(outer, "workspaces");
    const snapDir = path.join(outer, "snapshots");
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(snapDir, { recursive: true });
    const snapFile = snapshotPathForRoot(snapDir, root);
    fs.writeFileSync(snapFile, "prev-snap");
    const staleTmp = `${snapFile}.99999.deadbeef.tmp`;
    fs.writeFileSync(staleTmp, "leftover");

    let quiescent = false;
    let writes = 0;
    const fakeParcel: ParcelWatcherModule = {
      subscribe: async () => ({ unsubscribe: async () => {} }),
      getEventsSince: async () => [{ type: "update", path: path.join(root, "note.md") }],
      writeSnapshot: async (_dir, target) => {
        writes += 1;
        fs.writeFileSync(target, "committed-after-idle");
        return target;
      },
    };

    const handle = watchDirectory({
      root,
      parcelLoader: async () => fakeParcel,
      snapshot: {
        dir: snapDir,
        refreshIntervalMs: 0,
        commitSettleMs: 10,
        isQuiescent: () => quiescent,
      },
      onBatch: () => {},
    });
    openHandles.push(handle);
    await handle.ready;

    // Stale *.tmp from prior crash was swept on startup.
    expect(fs.existsSync(staleTmp)).toBe(false);
    // Not quiescent -> snapshot must NOT have advanced.
    expect(fs.readFileSync(snapFile, "utf8")).toBe("prev-snap");
    expect(await handle.writeSnapshotNow()).toBe(false);

    // Once Fold becomes quiescent, notifyQuiescent() commits the snapshot.
    quiescent = true;
    handle.notifyQuiescent();
    await vi.waitFor(() => expect(fs.readFileSync(snapFile, "utf8")).toBe("committed-after-idle"));
    expect(writes).toBeGreaterThanOrEqual(1);
    await handle.close();

    // Now simulate corrupt snapshot / getEventsSince failure -> routes to diff-failed + freezes commits.
    let capReason = "";
    const brokenParcel: ParcelWatcherModule = {
      subscribe: async () => ({ unsubscribe: async () => {} }),
      getEventsSince: async () => {
        throw new Error("corrupt snapshot");
      },
      writeSnapshot: async (_dir, target) => {
        fs.writeFileSync(target, "should-not-overwrite");
        return target;
      },
    };
    const brokenHandle = watchDirectory({
      root,
      parcelLoader: async () => brokenParcel,
      snapshot: {
        dir: snapDir,
        refreshIntervalMs: 0,
        commitSettleMs: 10,
        retryBackoffMs: 60_000,
        onReplayCapExceeded: async ({ reason }) => {
          capReason = reason;
          return false;
        },
      },
      onBatch: () => {},
    });
    openHandles.push(brokenHandle);
    await brokenHandle.ready;

    expect(capReason).toBe("diff-failed");
    expect(brokenHandle.state().catchup?.status).toBe("diff-failed");
    expect(brokenHandle.state().degraded).toBe(true);
    expect(fs.readFileSync(snapFile, "utf8")).toBe("committed-after-idle");
  });

  it("logs a shared native load failure warning only once across multiple roots", async () => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-warn-once-")));
    tempDirs.push(outer);
    const r1 = path.join(outer, "r1");
    const r2 = path.join(outer, "r2");
    fs.mkdirSync(r1, { recursive: true });
    fs.mkdirSync(r2, { recursive: true });

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const failLoader = async () => {
      throw new Error("missing prebuild for test");
    };
    const h1 = watchDirectory({ root: r1, logger, parcelLoader: failLoader, onBatch: () => {} });
    const h2 = watchDirectory({ root: r2, logger, parcelLoader: failLoader, onBatch: () => {} });
    openHandles.push(h1, h2);
    await Promise.all([h1.ready, h2.ready]);

    expect(h1.state().backend).toBe("chokidar-fallback");
    expect(h2.state().backend).toBe("chokidar-fallback");
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("honors PLAYER_ONE_WATCHER_BACKEND=chokidar forced fallback while preserving shared ignores", async () => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-env-fallback-")));
    tempDirs.push(outer);
    const root = path.join(outer, "workspaces");
    fs.mkdirSync(path.join(root, "main"), { recursive: true });
    fs.mkdirSync(path.join(root, "main", "tmp"), { recursive: true });

    const prevBackend = process.env.PLAYER_ONE_WATCHER_BACKEND;
    process.env.PLAYER_ONE_WATCHER_BACKEND = "chokidar";
    try {
      const events: DirWatchEvent[] = [];
      const handle = watchDirectory({
        root,
        onBatch: (batch) => events.push(...batch),
      });
      openHandles.push(handle);
      await handle.ready;

      expect(handle.state().backend).toBe("chokidar-fallback");
      expect(handle.state().degraded).toBe(false);
      expect(handle.state().fallbackReason).toBeUndefined();

      const ignoredFile = path.join(root, "main", "tmp", "scratch.txt");
      const watchedFile = path.join(root, "main", "keep.md");
      fs.writeFileSync(ignoredFile, "ignore");
      fs.writeFileSync(watchedFile, "watch");

      await waitForEvent(events, (e) => e.path === watchedFile);
      expect(events.some((e) => e.path === ignoredFile)).toBe(false);
    } finally {
      if (prevBackend === undefined) {
        delete process.env.PLAYER_ONE_WATCHER_BACKEND;
      } else {
        process.env.PLAYER_ONE_WATCHER_BACKEND = prevBackend;
      }
    }
  });

  it("normalizes Windows backslash paths consistently in shared ignore matching", () => {
    expect(isWorkspaceIgnoredRelativePath("daedalus\\tmp\\scratch.txt")).toBe(true);
    expect(isWorkspaceIgnoredRelativePath("daedalus\\node_modules\\pkg\\index.js")).toBe(true);
    expect(isWorkspaceIgnoredRelativePath("daedalus\\.git\\HEAD")).toBe(true);
    expect(isWorkspaceIgnoredRelativePath("daedalus\\tmp.txt")).toBe(false);
    expect(isWorkspaceIgnoredRelativePath("daedalus\\work\\notes.md")).toBe(false);
  });

  it("keeps @parcel/watcher external in tsdown and uses prebuilt binaries without postinstall compile", () => {
    const runtimeRoot = path.resolve(import.meta.dirname, "../..");
    const pkg = JSON.parse(fs.readFileSync(path.join(runtimeRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      pnpm?: { ignoredBuiltDependencies?: string[]; onlyBuiltDependencies?: string[] };
    };
    expect(pkg.dependencies?.["@parcel/watcher"]).toBeTruthy();
    expect(pkg.pnpm?.ignoredBuiltDependencies).toContain("@parcel/watcher");
    expect(pkg.pnpm?.onlyBuiltDependencies ?? []).not.toContain("@parcel/watcher");

    const tsdownConfig = fs.readFileSync(path.join(runtimeRoot, "tsdown.config.ts"), "utf8");
    expect(tsdownConfig).toContain('"@parcel/watcher"');
  });

  it("scopes delivery-failed snapshot freeze to the failed binding key(s) on that root (P2-4)", async () => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-p2-4-")));
    tempDirs.push(outer);
    const root = path.join(outer, "workspaces");
    const snapDir = path.join(outer, "snaps");
    fs.mkdirSync(root, { recursive: true });

    const seenBindings: Array<readonly string[] | undefined> = [];
    const fakeParcel: ParcelWatcherModule = {
      subscribe: async () => ({ unsubscribe: async () => {} }),
      getEventsSince: async () => [],
      writeSnapshot: async (_dir, target) => {
        fs.writeFileSync(target, "snap");
        return target;
      },
    };

    const handle = watchDirectory({
      root,
      parcelLoader: async () => fakeParcel,
      snapshot: {
        dir: snapDir,
        refreshIntervalMs: 0,
        commitSettleMs: 10,
        retryBackoffMs: 50,
        onReplayCapExceeded: async ({ failedBindings }) => {
          seenBindings.push(failedBindings);
          return true;
        },
      },
      onBatch: () => {},
    });
    openHandles.push(handle);
    await handle.ready;

    handle.freezeSnapshots("delivery-failed", "ms:alpha");
    expect(handle.state().degraded).toBe(true);

    await vi.waitFor(() => {
      expect(seenBindings).toEqual([["ms:alpha"]]);
      expect(handle.state().degraded).toBe(false);
    });
  });

  it("delivers every unique .md delete on an async rm -rf of a nested folder tree (S14c)", async () => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-s14c-")));
    tempDirs.push(outer);
    const root = path.join(outer, "workspaces");
    const snapDir = path.join(outer, "snaps");
    const dirCount = 40;
    const filesPerDir = 50;
    const totalFiles = dirCount * filesPerDir;
    for (let d = 0; d < dirCount; d++) {
      const sub = path.join(root, "big", `d${d}`, "inner");
      fs.mkdirSync(sub, { recursive: true });
      for (let f = 0; f < filesPerDir; f++) {
        fs.writeFileSync(path.join(sub, `f${f}.md`), "x");
      }
    }

    const deletedMd = new Set<string>();
    const createdMd = new Set<string>();
    const handle = watchDirectory({
      root,
      backend: "parcel-watcher",
      snapshot: { dir: snapDir, refreshIntervalMs: 0 },
      onBatch: (batch) => {
        for (const ev of batch) {
          if (ev.type === "delete" && ev.path.endsWith(".md")) {
            deletedMd.add(ev.path);
          } else if (ev.type === "create" && ev.path.endsWith(".md")) {
            createdMd.add(ev.path);
          }
        }
      },
    });
    openHandles.push(handle);
    await handle.ready;

    await new Promise<void>((resolve, reject) => {
      const child = spawn("rm", ["-rf", path.join(root, "big")]);
      child.on("error", reject);
      child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`rm exited ${code}`))));
    });

    await vi.waitFor(() => expect(deletedMd.size).toBe(totalFiles), { timeout: 15_000 });
    // Post-burst reconcile must never invent phantom creates during a pure delete (P2-5).
    await new Promise((r) => setTimeout(r, 400));
    expect(createdMd.size).toBe(0);
  }, 25_000);

  it("recovers every missing delete when Linux IN_Q_OVERFLOW silently drops half a folder delete and its rmdir", async () => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-overflow-recover-")));
    tempDirs.push(outer);
    const root = path.join(outer, "workspaces");
    const snapDir = path.join(outer, "snaps");
    const allFiles: string[] = [];
    const allDirs: string[] = [path.join(root, "big")];
    for (let d = 0; d < 10; d++) {
      const dPath = path.join(root, "big", `d${d}`);
      const sub = path.join(dPath, "inner");
      allDirs.push(dPath, sub);
      fs.mkdirSync(sub, { recursive: true });
      for (let f = 0; f < 10; f++) {
        const fp = path.join(sub, `f${f}.md`);
        fs.writeFileSync(fp, "x");
        allFiles.push(fp);
      }
    }

    const nativeCallbacks: Array<(err: Error | null, events: ParcelWatcherEvent[]) => void> = [];
    const writeDirTree = (target: string, dirs: string[], files: string[]) => {
      const rows = [
        ...dirs.map((p) => `${Buffer.byteLength(p)}${p}1 1`),
        ...files.map((p) => `${Buffer.byteLength(p)}${p}1 0`),
      ];
      fs.writeFileSync(target, `${rows.length}\n${rows.join("\n")}\n`, "utf8");
    };
    const fakeParcel: ParcelWatcherModule = {
      subscribe: async (_dir, cb) => {
        nativeCallbacks.push(cb);
        return { unsubscribe: async () => {} };
      },
      getEventsSince: async () => [],
      writeSnapshot: async (_dir, target) => {
        const liveDirs = allDirs.filter((p) => fs.existsSync(p));
        const liveFiles = allFiles.filter((p) => fs.existsSync(p));
        writeDirTree(target, liveDirs, liveFiles);
        return target;
      },
    };

    const deletedMd = new Set<string>();
    const handle = watchDirectory({
      root,
      backend: "parcel-watcher",
      parcelLoader: async () => fakeParcel,
      snapshot: { dir: snapDir, refreshIntervalMs: 0 },
      onBatch: (batch) => {
        for (const ev of batch) {
          if (ev.type === "delete" && ev.path.endsWith(".md")) {
            deletedMd.add(ev.path);
          }
        }
      },
    });
    openHandles.push(handle);
    await handle.ready;

    // Remove the entire folder on disk, then deliver only the first half of
    // file deletes (no delete for root/big or the second half of files).
    fs.rmSync(path.join(root, "big"), { recursive: true, force: true });
    nativeCallbacks[0]?.(
      null,
      allFiles.slice(0, 50).map((p) => ({ type: "delete", path: p })),
    );

    await vi.waitFor(() => expect(deletedMd.size).toBe(allFiles.length), { timeout: 5_000 });
  });

  it("recovers missing creates in an existing folder via touched-folder readdir when IN_Q_OVERFLOW drops half (P2-5 / F1)", async () => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-f1-recover-")));
    tempDirs.push(outer);
    const root = path.join(outer, "workspaces");
    const flat = path.join(root, "flat");
    fs.mkdirSync(flat, { recursive: true });
    const keep = path.join(flat, "keep.md");
    fs.writeFileSync(keep, "k");

    const nativeCallbacks: Array<(err: Error | null, events: ParcelWatcherEvent[]) => void> = [];
    const fakeParcel: ParcelWatcherModule = {
      subscribe: async (_dir, cb) => {
        nativeCallbacks.push(cb);
        return { unsubscribe: async () => {} };
      },
      getEventsSince: async () => [],
      writeSnapshot: async (_dir, target) => {
        const rows = [`${Buffer.byteLength(flat)}${flat}1 1`, `${Buffer.byteLength(keep)}${keep}1 0`];
        fs.writeFileSync(target, `${rows.length}\n${rows.join("\n")}\n`, "utf8");
        return target;
      },
    };

    const createdMd = new Set<string>();
    const handle = watchDirectory({
      root,
      backend: "parcel-watcher",
      parcelLoader: async () => fakeParcel,
      onBatch: (batch) => {
        for (const ev of batch) {
          if (ev.type === "create" && ev.path.endsWith(".md")) {
            createdMd.add(ev.path);
          }
        }
      },
    });
    openHandles.push(handle);
    await handle.ready;

    // Write 100 new files into the existing `flat` folder, but only deliver 50
    // native create events (simulating silent IN_Q_OVERFLOW dropping the other 50).
    const added: string[] = [];
    for (let i = 0; i < 100; i++) {
      const fp = path.join(flat, `f${i}.md`);
      fs.writeFileSync(fp, "x");
      added.push(fp);
    }
    nativeCallbacks[0]?.(
      null,
      added.slice(0, 50).map((p) => ({ type: "create", path: p })),
    );

    await vi.waitFor(() => expect(createdMd.size).toBe(100), { timeout: 5_000 });
    expect(createdMd.has(keep)).toBe(false);
  });

  it("native callback only enqueues and never drains synchronously across back-to-back single-event bursts (#1193)", async () => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-async-enqueue-")));
    tempDirs.push(outer);
    const root = path.join(outer, "workspaces");
    fs.mkdirSync(root, { recursive: true });

    const captured: { cb: ((err: Error | null, events: ParcelWatcherEvent[]) => unknown) | null } = { cb: null };
    const fakeParcel: ParcelWatcherModule = {
      subscribe: async (_dir, fn) => {
        captured.cb = fn;
        return { unsubscribe: async () => {} };
      },
    };

    const sliceSizes: number[] = [];
    const handle = watchDirectory({
      root,
      batchSliceSize: 100,
      parcelLoader: async () => fakeParcel,
      onBatch: (batch) => sliceSizes.push(batch.length),
    });
    openHandles.push(handle);
    await handle.ready;

    // Fire 350 back-to-back single-event native callbacks synchronously (mai's JSArray[1] pattern).
    for (let i = 0; i < 350; i++) {
      captured.cb?.(null, [{ type: "delete", path: path.join(root, "ws", `f-${i}.txt`) }]);
    }
    // Must not have drained synchronously inside any native callback.
    expect(sliceSizes).toHaveLength(0);

    await vi.waitFor(() => {
      const total = sliceSizes.reduce((acc, n) => acc + n, 0);
      expect(total).toBe(350);
    });
    expect(sliceSizes).toEqual([100, 100, 100, 50]);
  });

  it("avoids overlapping sub-subscriptions for natively watched subdirs and tears down only matching prefixes (#1193)", async () => {
    if (process.platform !== "linux") {
      return;
    }
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-prefix-overlap-")));
    tempDirs.push(outer);
    const root = path.join(outer, "workspaces");
    const pipe = path.join(root, "pipe");
    const pipeWatched = path.join(pipe, "already-watched");
    const pipeUnwatched = path.join(pipe, "needs-sub");
    const pipe2 = path.join(root, "pipe2");
    const pipe2Sub = path.join(pipe2, "keep-sub");
    fs.mkdirSync(pipeWatched, { recursive: true });
    fs.mkdirSync(pipeUnwatched, { recursive: true });
    fs.mkdirSync(pipe2Sub, { recursive: true });

    const subscribedDirs: string[] = [];
    const unsubscribedDirs: string[] = [];
    const callbacks = new Map<string, (err: Error | null, events: ParcelWatcherEvent[]) => unknown>();

    const fakeParcel: ParcelWatcherModule = {
      subscribe: async (dir, fn) => {
        subscribedDirs.push(dir);
        callbacks.set(dir, fn);
        return {
          unsubscribe: async () => {
            unsubscribedDirs.push(dir);
            callbacks.delete(dir);
          },
        };
      },
    };

    const events: DirWatchEvent[] = [];
    const handle = watchDirectory({
      root,
      backend: "parcel-watcher",
      parcelLoader: async () => fakeParcel,
      onBatch: (batch) => events.push(...batch),
    });
    openHandles.push(handle);
    await handle.ready;

    const rootCb = callbacks.get(root);
    expect(rootCb).toBeDefined();

    // Deliver native creates for `pipe`, `pipe/already-watched` (so root already watches it), and `pipe2`.
    rootCb?.(null, [
      { type: "create", path: pipe },
      { type: "create", path: pipeWatched },
      { type: "create", path: pipe2 },
    ]);

    await vi.waitFor(() => {
      expect(subscribedDirs).toContain(pipeUnwatched);
      expect(subscribedDirs).toContain(pipe2Sub);
    });
    // `pipe/already-watched` was already watched natively by root -> must NOT get an overlapping sub-subscription.
    expect(subscribedDirs).not.toContain(pipeWatched);

    // Deleting a file under `pipe/needs-sub` must NOT tear down `pipe/needs-sub`.
    rootCb?.(null, [{ type: "delete", path: path.join(pipeUnwatched, "leaf.txt") }]);
    await vi.waitFor(() => expect(events.some((e) => e.path === path.join(pipeUnwatched, "leaf.txt"))).toBe(true));
    expect(unsubscribedDirs).toEqual([]);

    // Deleting `pipe` must tear down `pipe/needs-sub`, but NEVER sibling prefix `pipe2/keep-sub`.
    rootCb?.(null, [{ type: "delete", path: pipe }]);
    await vi.waitFor(() => expect(unsubscribedDirs).toContain(pipeUnwatched));
    expect(unsubscribedDirs).not.toContain(pipe2Sub);
    expect(callbacks.has(pipe2Sub)).toBe(true);
  });

  it("cancels and unsubscribes an in-flight sub-subscription if its ancestor is deleted mid-subscribe (#1193)", async () => {
    if (process.platform !== "linux") {
      return;
    }
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-inflight-race-")));
    tempDirs.push(outer);
    const root = path.join(outer, "workspaces");
    const pipe = path.join(root, "pipe");
    const subDir = path.join(pipe, "sub");
    fs.mkdirSync(subDir, { recursive: true });

    const captured: {
      rootCb: ((err: Error | null, events: ParcelWatcherEvent[]) => unknown) | null;
      subCb: ((err: Error | null, events: ParcelWatcherEvent[]) => unknown) | null;
    } = { rootCb: null, subCb: null };
    let resolveSub!: () => void;
    let subStarted = false;
    let subUnsubscribed = false;

    const fakeParcel: ParcelWatcherModule = {
      subscribe: async (dir, fn) => {
        if (dir === root) {
          captured.rootCb = fn;
          return { unsubscribe: async () => {} };
        }
        subStarted = true;
        captured.subCb = fn;
        await new Promise<void>((r) => {
          resolveSub = r;
        });
        return {
          unsubscribe: async () => {
            subUnsubscribed = true;
          },
        };
      },
    };

    const events: DirWatchEvent[] = [];
    const handle = watchDirectory({
      root,
      backend: "parcel-watcher",
      parcelLoader: async () => fakeParcel,
      onBatch: (batch) => events.push(...batch),
    });
    openHandles.push(handle);
    await handle.ready;

    captured.rootCb?.(null, [{ type: "create", path: pipe }]);
    await vi.waitFor(() => expect(subStarted).toBe(true));

    // Delete `pipe` BEFORE the in-flight `subscribe(pipe/sub)` resolves.
    captured.rootCb?.(null, [{ type: "delete", path: pipe }]);
    await vi.waitFor(() => expect(events.some((e) => e.path === pipe && e.type === "delete")).toBe(true));

    // Now resolve the in-flight subscribe: it must unsubscribe immediately and ignore late callbacks.
    resolveSub();
    await vi.waitFor(() => expect(subUnsubscribed).toBe(true));

    const beforeLate = events.length;
    captured.subCb?.(null, [{ type: "delete", path: path.join(subDir, "late.txt") }]);
    await new Promise((r) => setTimeout(r, 50));
    expect(events.length).toBe(beforeLate);
  });

  it("createExpiringPathTracker expires entries by TTL, clears per-path, and bounds size under huge bursts", async () => {
    const { createExpiringPathTracker } = await import("./native-dir-watcher.js");
    const tracker = createExpiringPathTracker(2_000, 100);
    for (let i = 0; i < 500; i++) {
      tracker.add(`/root/f-${i}.txt`, 1_000 + i);
    }
    // Hard cap prevents unbounded memory growth on huge bursts; newest entries win.
    expect(tracker.size).toBe(100);
    expect(tracker.has("/root/f-0.txt", 1_500)).toBe(false);
    expect(tracker.has("/root/f-399.txt", 1_500)).toBe(false);
    expect(tracker.has("/root/f-400.txt", 1_500)).toBe(true);
    expect(tracker.has("/root/f-499.txt", 1_500)).toBe(true);

    // Explicit delete clears immediately (e.g. on recreate/update).
    expect(tracker.delete("/root/f-450.txt")).toBe(true);
    expect(tracker.has("/root/f-450.txt", 1_500)).toBe(false);
    expect(tracker.size).toBe(99);

    // Partial prune removes only expired entries and keeps fresher ones.
    // f-400 expires at 1_400 + 2_000 = 3_400; f-449 expires at 1_449 + 2_000 = 3_449.
    const pruned = tracker.prune(3_450);
    expect(pruned).toBe(50);
    expect(tracker.size).toBe(49);
    expect(tracker.has("/root/f-449.txt", 3_450)).toBe(false);
    expect(tracker.has("/root/f-451.txt", 3_450)).toBe(true);

    // Once past the newest expiry (1_499 + 2_000 = 3_499), prune empties completely.
    expect(tracker.prune(3_500)).toBe(49);
    expect(tracker.size).toBe(0);
    expect(tracker.earliestExpiry()).toBeUndefined();
  });

  it("deduplicates late native deletes arriving after post-burst reconcile drains and keeps directory typing (T-1211)", async () => {
    if (process.platform !== "linux") {
      return;
    }
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-reconcile-dup-")));
    tempDirs.push(outer);
    const root = path.join(outer, "workspaces");
    const pipe = path.join(root, "pipe");
    const a0 = path.join(pipe, "a0");
    const ks = path.join(a0, "ks");
    const f0 = path.join(ks, "f0.txt");
    fs.mkdirSync(ks, { recursive: true });
    fs.writeFileSync(f0, "hello");

    const callbacks = new Map<string, (err: Error | null, events: ParcelWatcherEvent[]) => unknown>();
    const fakeParcel: ParcelWatcherModule = {
      subscribe: async (dir, fn) => {
        callbacks.set(dir, fn);
        return {
          unsubscribe: async () => {
            callbacks.delete(dir);
          },
        };
      },
    };

    const events: DirWatchEvent[] = [];
    const handle = watchDirectory({
      root,
      backend: "parcel-watcher",
      parcelLoader: async () => fakeParcel,
      onBatch: (batch) => events.push(...batch),
    });
    openHandles.push(handle);
    await handle.ready;

    const rootCb = callbacks.get(root);
    expect(rootCb).toBeDefined();

    // Create burst populates `burstTouchedParents` (with `pipe`) and arms the 600 ms reconcile timer.
    rootCb?.(null, [
      { type: "create", path: pipe },
      { type: "create", path: a0 },
    ]);
    await vi.waitFor(() => expect(events.some((e) => e.path === f0 && e.type === "create")).toBe(true), {
      timeout: 5_000,
    });

    // Delete `pipe/a0` on disk BEFORE the reconcile timer fires and BEFORE parcel's 500 ms debounce delivers.
    fs.rmSync(a0, { recursive: true, force: true });

    // Wait for `runPostBurstReconcile()` to recover deletes for `f0`, `ks`, `a0`.
    await vi.waitFor(
      () => {
        const dels = events.filter((e) => e.type === "delete");
        expect(dels.some((e) => e.path === f0)).toBe(true);
        expect(dels.some((e) => e.path === ks)).toBe(true);
        expect(dels.some((e) => e.path === a0)).toBe(true);
      },
      { timeout: 5_000 },
    );

    // Let `drainSlice()` go completely idle (`burstTouchedParents.size === 0`) — on base this wiped `burstEmittedDeletes`.
    await new Promise((r) => setTimeout(r, 150));

    // Now deliver root's late 500 ms-debounced native deletes for the exact same paths.
    rootCb?.(null, [
      { type: "delete", path: f0 },
      { type: "delete", path: ks },
      { type: "delete", path: a0 },
    ]);
    await new Promise((r) => setTimeout(r, 150));

    const deletes = events.filter((e) => e.type === "delete");
    expect(deletes.filter((e) => e.path === f0)).toHaveLength(1);
    expect(deletes.filter((e) => e.path === ks)).toHaveLength(1);
    expect(deletes.filter((e) => e.path === a0)).toHaveLength(1);
    expect(deletes).toHaveLength(3);
    // Directory deletes must never be mis-typed as files.
    expect(deletes.find((e) => e.path === ks)?.isDirectory).toBe(true);
    expect(deletes.find((e) => e.path === a0)?.isDirectory).toBe(true);
    expect(deletes.find((e) => e.path === f0)?.isDirectory).toBe(false);
  });

  it("delivers delete -> recreate -> delete within the dedup TTL for both native and reconciled creates (T-1211)", async () => {
    if (process.platform !== "linux") {
      return;
    }
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-del-recreate-del-")));
    tempDirs.push(outer);
    const root = path.join(outer, "workspaces");
    const folder = path.join(root, "folder");
    const nativeFile = path.join(folder, "native.md");
    const reconciledFile = path.join(folder, "reconciled.md");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(nativeFile, "v1");
    fs.writeFileSync(reconciledFile, "v1");

    const callbacks = new Map<string, (err: Error | null, events: ParcelWatcherEvent[]) => unknown>();
    const fakeParcel: ParcelWatcherModule = {
      subscribe: async (dir, fn) => {
        callbacks.set(dir, fn);
        return { unsubscribe: async () => {} };
      },
      writeSnapshot: async (_dir, target) => {
        const rows = [
          `${Buffer.byteLength(folder)}${folder}1 1`,
          `${Buffer.byteLength(nativeFile)}${nativeFile}1 0`,
          `${Buffer.byteLength(reconciledFile)}${reconciledFile}1 0`,
        ];
        fs.writeFileSync(target, `${rows.length}\n${rows.join("\n")}\n`, "utf8");
        return target;
      },
    };

    const events: DirWatchEvent[] = [];
    const handle = watchDirectory({
      root,
      backend: "parcel-watcher",
      parcelLoader: async () => fakeParcel,
      onBatch: (batch) => events.push(...batch),
    });
    openHandles.push(handle);
    await handle.ready;

    const rootCb = callbacks.get(root);
    expect(rootCb).toBeDefined();

    // Part A: delete -> native create -> delete well inside the 2 s dedup TTL.
    fs.unlinkSync(nativeFile);
    rootCb?.(null, [{ type: "delete", path: nativeFile }]);
    await vi.waitFor(() => expect(events.filter((e) => e.path === nativeFile && e.type === "delete")).toHaveLength(1));

    fs.writeFileSync(nativeFile, "v2");
    rootCb?.(null, [{ type: "create", path: nativeFile }]);
    await vi.waitFor(() => expect(events.filter((e) => e.path === nativeFile && e.type === "create")).toHaveLength(1));

    fs.unlinkSync(nativeFile);
    rootCb?.(null, [{ type: "delete", path: nativeFile }]);
    await vi.waitFor(() => expect(events.filter((e) => e.path === nativeFile && e.type === "delete")).toHaveLength(2));

    // Part B: delete -> recreated on disk without native create (recovered by reconcile) -> delete within 2 s TTL.
    fs.unlinkSync(reconciledFile);
    rootCb?.(null, [{ type: "delete", path: reconciledFile }]);
    await vi.waitFor(() =>
      expect(events.filter((e) => e.path === reconciledFile && e.type === "delete")).toHaveLength(1),
    );

    // Recreate on disk with NO native create event; post-burst reconcile (600 ms) recovers the create and clears dedup.
    fs.writeFileSync(reconciledFile, "v2");
    await vi.waitFor(
      () => expect(events.filter((e) => e.path === reconciledFile && e.type === "create")).toHaveLength(1),
      { timeout: 5_000 },
    );

    // Delete again immediately (still within 2 s of the 1st delete) — must NOT be suppressed.
    fs.unlinkSync(reconciledFile);
    rootCb?.(null, [{ type: "delete", path: reconciledFile }]);
    await vi.waitFor(() =>
      expect(events.filter((e) => e.path === reconciledFile && e.type === "delete")).toHaveLength(2),
    );
  });

  it("passes a late delete of a file that was written again on as a change, and a real delete as a delete", async () => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-late-delete-")));
    tempDirs.push(outer);
    const root = path.join(outer, "workspaces");
    const note = path.join(root, "note.md");
    const folder = path.join(root, "folder");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(note, "v1");

    const captured: { cb: ((err: Error | null, events: ParcelWatcherEvent[]) => unknown) | null } = { cb: null };
    const fakeParcel: ParcelWatcherModule = {
      subscribe: async (dir, fn) => {
        if (dir === root) {
          captured.cb = fn;
        }
        return { unsubscribe: async () => {} };
      },
    };

    const events: DirWatchEvent[] = [];
    const handle = watchDirectory({
      root,
      backend: "parcel-watcher",
      parcelLoader: async () => fakeParcel,
      onBatch: (batch) => events.push(...batch),
    });
    openHandles.push(handle);
    await handle.ready;

    // Deleted and written again before the backend delivers: the create comes first, the delete after it.
    fs.unlinkSync(note);
    fs.writeFileSync(note, "v2");
    captured.cb?.(null, [{ type: "create", path: note }]);
    await vi.waitFor(() => expect(events.some((e) => e.path === note && e.type === "create")).toBe(true));

    captured.cb?.(null, [{ type: "delete", path: note }]);
    await vi.waitFor(() => expect(events.some((e) => e.path === note && e.type === "update")).toBe(true));
    expect(events.some((e) => e.path === note && e.type === "delete")).toBe(false);

    // Controls: a file that is gone, and a folder's delete, are still deletes.
    fs.unlinkSync(note);
    captured.cb?.(null, [
      { type: "delete", path: note },
      { type: "delete", path: folder },
    ]);
    await vi.waitFor(() => {
      expect(events.filter((e) => e.path === note && e.type === "delete")).toHaveLength(1);
      expect(events.filter((e) => e.path === folder && e.type === "delete")).toHaveLength(1);
    });
  });

  describe("a folder deleted and created again within one burst", () => {
    type NativeCallback = (err: Error | null, events: ParcelWatcherEvent[]) => unknown;

    /** A seeded tree `d/e/old.md` under a fake backend that records every subscription. */
    async function watchSeededFolder() {
      const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-recreated-")));
      tempDirs.push(outer);
      const root = path.join(outer, "workspaces");
      const folder = path.join(root, "d");
      const sub = path.join(folder, "e");
      const oldNote = path.join(sub, "old.md");
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(oldNote, "v1");

      const callbacks = new Map<string, NativeCallback>();
      const fakeParcel: ParcelWatcherModule = {
        subscribe: async (dir, fn) => {
          callbacks.set(dir, fn);
          return { unsubscribe: async () => {} };
        },
        writeSnapshot: async (_dir, target) => {
          const rows = [
            `${Buffer.byteLength(folder)}${folder}1 1`,
            `${Buffer.byteLength(sub)}${sub}1 1`,
            `${Buffer.byteLength(oldNote)}${oldNote}1 0`,
          ];
          fs.writeFileSync(target, `${rows.length}\n${rows.join("\n")}\n`, "utf8");
          return target;
        },
      };
      const events: DirWatchEvent[] = [];
      const handle = watchDirectory({
        root,
        backend: "parcel-watcher",
        parcelLoader: async () => fakeParcel,
        onBatch: (batch) => events.push(...batch),
      });
      openHandles.push(handle);
      await handle.ready;
      const native = (batch: ParcelWatcherEvent[]) => callbacks.get(root)?.(null, batch);
      const has = (type: DirWatchEvent["type"], target: string, isDirectory: boolean) =>
        events.some((e) => e.type === type && e.path === target && Boolean(e.isDirectory) === isDirectory);
      return { root, folder, sub, oldNote, callbacks, events, native, has };
    }

    it.runIf(process.platform === "linux")("watches the subfolders made before the new watch landed", async () => {
      const { folder, sub, oldNote, callbacks, native, has } = await watchSeededFolder();
      const deep = path.join(sub, "f");
      const newNote = path.join(deep, "new.md");
      fs.rmSync(folder, { recursive: true });
      fs.mkdirSync(deep, { recursive: true });
      fs.writeFileSync(newNote, "v1");

      native([
        { type: "update", path: folder },
        { type: "delete", path: sub },
        { type: "delete", path: oldNote },
      ]);

      await vi.waitFor(() => expect(has("create", newNote, false)).toBe(true), { timeout: 5_000 });
      expect(has("delete", oldNote, false)).toBe(true);
      // The subfolder itself is watched, so a later write straight into it is seen.
      const lateNote = path.join(sub, "late.md");
      fs.writeFileSync(lateNote, "v1");
      callbacks.get(sub)?.(null, [{ type: "create", path: lateNote }]);
      await vi.waitFor(() => expect(has("create", lateNote, false)).toBe(true));
    });

    it.runIf(process.platform === "linux")(
      "reads a folder whose delete was already delivered as a folder",
      async () => {
        const { folder, sub, callbacks, native, has } = await watchSeededFolder();
        fs.rmSync(folder, { recursive: true });
        native([{ type: "delete", path: folder }]);
        await vi.waitFor(() => expect(has("delete", folder, true)).toBe(true));

        const newNote = path.join(sub, "new.md");
        fs.mkdirSync(sub, { recursive: true });
        fs.writeFileSync(newNote, "v1");
        native([{ type: "update", path: folder }]);

        await vi.waitFor(() => expect(has("create", newNote, false)).toBe(true), { timeout: 5_000 });
        expect(has("create", folder, true)).toBe(true);
        expect(has("create", folder, false)).toBe(false);
        expect(callbacks.has(sub)).toBe(true);
      },
    );

    it.runIf(process.platform === "linux")("reads a folder replaced by a file as a file", async () => {
      const { folder, oldNote, native, has } = await watchSeededFolder();
      fs.rmSync(folder, { recursive: true });
      fs.writeFileSync(folder, "a file now");
      native([{ type: "update", path: folder }]);

      await vi.waitFor(() => expect(has("create", folder, false)).toBe(true));
      expect(has("delete", oldNote, false)).toBe(true);
    });

    it.runIf(process.platform === "linux")("adds no watch and no create for a folder that only changed", async () => {
      const { root, folder, callbacks, events, native, has } = await watchSeededFolder();
      native([{ type: "update", path: folder }]);
      await vi.waitFor(() => expect(has("update", folder, true)).toBe(true));
      await new Promise((r) => setTimeout(r, 100));
      expect([...callbacks.keys()]).toEqual([root]);
      expect(events.filter((e) => e.type === "create")).toEqual([]);
    });
  });

  it("keeps isDirectory: true on a stalled directory delete past the 2 s dedup TTL, and clears it if recreated as a file (T-1211)", async () => {
    if (process.platform !== "linux") {
      return;
    }
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-late-dir-type-")));
    tempDirs.push(outer);
    const root = path.join(outer, "workspaces");
    const doomedDir = path.join(root, "doomed-dir");
    fs.mkdirSync(doomedDir, { recursive: true });

    const callbacks = new Map<string, (err: Error | null, events: ParcelWatcherEvent[]) => unknown>();
    const fakeParcel: ParcelWatcherModule = {
      subscribe: async (dir, fn) => {
        callbacks.set(dir, fn);
        return { unsubscribe: async () => {} };
      },
      writeSnapshot: async (_dir, target) => {
        const rows = [`${Buffer.byteLength(doomedDir)}${doomedDir}1 1`];
        fs.writeFileSync(target, `${rows.length}\n${rows.join("\n")}\n`, "utf8");
        return target;
      },
    };

    const events: DirWatchEvent[] = [];
    const handle = watchDirectory({
      root,
      backend: "parcel-watcher",
      parcelLoader: async () => fakeParcel,
      onBatch: (batch) => events.push(...batch),
    });
    openHandles.push(handle);
    await handle.ready;

    const rootCb = callbacks.get(root);
    expect(rootCb).toBeDefined();

    // First delete untracks `doomed-dir` as a directory.
    fs.rmSync(doomedDir, { recursive: true, force: true });
    rootCb?.(null, [{ type: "delete", path: doomedDir }]);
    await vi.waitFor(() => expect(events.filter((e) => e.path === doomedDir && e.type === "delete")).toHaveLength(1));
    expect(events.find((e) => e.path === doomedDir && e.type === "delete")?.isDirectory).toBe(true);

    // Wait past the 2 s dedup TTL so `burstEmittedDeletes` expires and prunes while idle.
    await new Promise((r) => setTimeout(r, 2_150));

    // A stalled late native delete past 2 s must STILL preserve `isDirectory: true` (never mis-typed as a file).
    rootCb?.(null, [{ type: "delete", path: doomedDir }]);
    await vi.waitFor(() => expect(events.filter((e) => e.path === doomedDir && e.type === "delete")).toHaveLength(2));
    const stalled = events.filter((e) => e.path === doomedDir && e.type === "delete")[1];
    expect(stalled?.isDirectory).toBe(true);

    // If the same path is later recreated as a regular file and deleted, it must emit `isDirectory: false`.
    fs.writeFileSync(doomedDir, "now-a-file");
    rootCb?.(null, [{ type: "create", path: doomedDir }]);
    await vi.waitFor(() => expect(events.some((e) => e.path === doomedDir && e.type === "create")).toBe(true));

    fs.unlinkSync(doomedDir);
    rootCb?.(null, [{ type: "delete", path: doomedDir }]);
    await vi.waitFor(() => expect(events.filter((e) => e.path === doomedDir && e.type === "delete")).toHaveLength(3));
    const fileDel = events.filter((e) => e.path === doomedDir && e.type === "delete")[2];
    expect(fileDel?.isDirectory).toBe(false);
  }, 15_000);

  it("serializes concurrent root parcel.subscribe calls so boot watchers hold at most one thread", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "native-dir-watcher-serial-"));
    tempDirs.push(tempDir);
    const roots = [1, 2, 3, 4].map((n) => {
      const dir = path.join(tempDir, `serial-root-${n}`);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    });
    let inFlight = 0;
    let maxInFlight = 0;
    const subscribedRoots: string[] = [];
    const resolvers: Array<() => void> = [];

    const fakeParcel: ParcelWatcherModule = {
      subscribe: async (dir) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        subscribedRoots.push(dir);
        await new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
        inFlight -= 1;
        return { unsubscribe: async () => {} };
      },
    };

    const h1 = watchDirectory({
      root: roots[0],
      backend: "parcel-watcher",
      parcelLoader: async () => fakeParcel,
      onBatch: () => {},
    });
    const h2 = watchDirectory({
      root: roots[1],
      backend: "parcel-watcher",
      parcelLoader: async () => fakeParcel,
      onBatch: () => {},
    });
    const h3 = watchDirectory({
      root: roots[2],
      backend: "parcel-watcher",
      parcelLoader: async () => fakeParcel,
      onBatch: () => {},
    });
    const h4 = watchDirectory({
      root: roots[3],
      backend: "parcel-watcher",
      parcelLoader: async () => fakeParcel,
      onBatch: () => {},
    });
    openHandles.push(h1, h2, h3, h4);

    // Wait for the first subscribe to enter; the others must wait behind it.
    await vi.waitFor(() => expect(resolvers).toHaveLength(1));
    expect(maxInFlight).toBe(1);
    expect(subscribedRoots).toHaveLength(1);

    // Close h3 while it is still queued: it must never invoke parcel.subscribe.
    await h3.close();

    resolvers[0]();
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));
    expect(maxInFlight).toBe(1);

    resolvers[1]();
    await vi.waitFor(() => expect(resolvers).toHaveLength(3));
    expect(maxInFlight).toBe(1);

    resolvers[2]();
    await Promise.all([h1.ready, h2.ready, h3.ready, h4.ready]);
    expect(maxInFlight).toBe(1);
    expect(subscribedRoots).toHaveLength(3);
    expect(subscribedRoots).not.toContain(fs.realpathSync(roots[2]));
  });
});
