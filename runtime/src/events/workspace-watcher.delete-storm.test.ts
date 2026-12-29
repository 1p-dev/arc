import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isWithin } from "../canon/paths.js";
import { watchDirectory, type ParcelWatcherEvent, type ParcelWatcherModule } from "./native-dir-watcher.js";

const execFileAsync = promisify(execFile);

const SKIPPED_TEMP_PREFIXES = ["/tmp", "/var/tmp"] as const;

function isUnderSkippedTempPrefix(dir: string): boolean {
  return SKIPPED_TEMP_PREFIXES.some((prefix) => isWithin(prefix, dir));
}

// workspace-watcher skips workspaces under /tmp and /var/tmp. Test setup points
// HOME at a directory inside os.tmpdir(), so when TMPDIR is unset on Linux,
// os.homedir() lands under /tmp and every workspace in the test is skipped.
// Pick the first writable parent directory outside those prefixes.
function makeWatchedTempRoot(prefix: string): string {
  const candidates: string[] = [os.homedir(), path.resolve(process.cwd(), ".local")];
  try {
    candidates.push(os.userInfo().homedir);
  } catch {
    // Containers running under an unlisted UID may have no passwd entry.
  }
  for (const candidate of candidates) {
    if (!candidate || isUnderSkippedTempPrefix(candidate)) {
      continue;
    }
    try {
      fs.mkdirSync(candidate, { recursive: true });
      const created = fs.realpathSync(fs.mkdtempSync(path.join(candidate, prefix)));
      if (!isUnderSkippedTempPrefix(created)) {
        return created;
      }
      fs.rmSync(created, { recursive: true, force: true });
    } catch {
      // Try the next writable location outside /tmp and /var/tmp.
    }
  }
  throw new Error(`Could not create a writable directory outside ${SKIPPED_TEMP_PREFIXES.join(" and ")}`);
}

const WORKSPACE_COUNT = 359;
const MEMORY_SYSTEM_COUNT = 98;
const FOLDER_COUNT = 20;
const FILES_PER_FOLDER = 75; // 1500 regular files
const SYMLINKS_PER_FOLDER = 25; // 500 symlinks -> 2000 watched leaf entries (+ 20 dirs)

const state = vi.hoisted(() => ({
  baseDir: "",
  workspaces: [] as Array<{ id: string; localPath: string; kind: string; foldProjectId?: string }>,
  memorySystems: [] as Array<{ slug: string; system_root: string; fold_project_id: string | null }>,
  emitted: [] as Array<{ workspaceId: string; payload: unknown }>,
  wsChanges: [] as Array<{ workspaceId: string; indexedRoot: string; filePath: string; rel?: string }>,
  wsRemovals: [] as Array<{ workspaceId: string; indexedRoot: string; filePath: string; rel?: string }>,
  msChanges: [] as Array<{ slug: string; indexedRoot: string; filePath: string; rel?: string }>,
  msRemovals: [] as Array<{ slug: string; indexedRoot: string; filePath: string; rel?: string }>,
  onDomainEvent: null as null | ((event: { type: string; workspaceId?: string }) => void),
}));

vi.mock("../workspaces/manager.js", () => ({
  workspaceList: async () => state.workspaces,
  workspaceGet: async (id: string) => state.workspaces.find((w) => w.id === id) ?? null,
}));

vi.mock("../workspaces/files.js", () => ({
  resolveWorkspaceBase: () => state.baseDir,
}));

vi.mock("../infra/domain-events/bus.js", () => ({
  subscribeDomainEvents: (handler: (event: { type: string; workspaceId?: string }) => void) => {
    state.onDomainEvent = handler;
    return () => {
      if (state.onDomainEvent === handler) {
        state.onDomainEvent = null;
      }
    };
  },
}));

vi.mock("../infra/domain-events/publishers.js", () => ({
  emitWorkspaceFilesUpdated: (workspaceId: string, payload: unknown) => {
    state.emitted.push({ workspaceId, payload });
  },
}));

vi.mock("./fold-change-notifier.js", () => ({
  createFoldChangeNotifier: () => ({
    stop: vi.fn(),
    stats: () => ({}),
    recordChange: (workspaceId: string, indexedRoot: string, filePath: string, _eventType?: string, rel?: string) => {
      state.wsChanges.push({ workspaceId, indexedRoot, filePath, rel });
    },
    recordRemoval: (workspaceId: string, indexedRoot: string, filePath: string, rel?: string) => {
      state.wsRemovals.push({ workspaceId, indexedRoot, filePath, rel });
    },
    recordMemorySystemChange: (slug: string, indexedRoot: string, filePath: string, rel?: string) => {
      state.msChanges.push({ slug, indexedRoot, filePath, rel });
    },
    recordMemorySystemRemoval: (slug: string, indexedRoot: string, filePath: string, rel?: string) => {
      state.msRemovals.push({ slug, indexedRoot, filePath, rel });
    },
  }),
}));

vi.mock("../jobs/store/jobs.js", () => ({
  updatePlanTimestampForWorkspace: vi.fn(async () => undefined),
}));

vi.mock("../knowledge/memory-systems.js", () => ({
  listMemorySystems: () => state.memorySystems,
  foldIndexedRoot: (root: string) => path.join(root, "memory"),
}));

const { startWorkspaceWatcher } = await import("./workspace-watcher.js");

describe("workspace-watcher delete storm reproduction (mai shape: 359 ws + 98 ms)", () => {
  let rootDir = "";
  let daedalusTmp = "";

  beforeAll(() => {
    rootDir = makeWatchedTempRoot(".ws-storm-repro-");
    const workspacesRoot = path.join(rootDir, "workspaces");
    fs.mkdirSync(workspacesRoot, { recursive: true });
    state.baseDir = workspacesRoot;

    // Symlinked alias like mai's ~/.openclaw -> ~/.1p for memory systems
    const aliasRoot = path.join(rootDir, "openclaw-alias");
    fs.symlinkSync(workspacesRoot, aliasRoot, process.platform === "win32" ? "junction" : "dir");

    // 359 workspaces under workspacesRoot (including daedalus)
    state.workspaces = [];
    for (let i = 0; i < WORKSPACE_COUNT; i++) {
      const name = i === 0 ? "daedalus" : `ws-${String(i).padStart(3, "0")}`;
      const wsDir = path.join(workspacesRoot, name);
      fs.mkdirSync(wsDir, { recursive: true });
      state.workspaces.push({ id: `id-${name}`, localPath: wsDir, kind: "agent" });
    }

    // 98 memory systems registered through the symlinked alias (like mai)
    state.memorySystems = [];
    const msBase = path.join(workspacesRoot, "memory-systems", "memories");
    fs.mkdirSync(msBase, { recursive: true });
    for (let i = 0; i < MEMORY_SYSTEM_COUNT; i++) {
      const slug = `ms-${String(i).padStart(2, "0")}`;
      const realRoot = path.join(msBase, slug, "memory");
      fs.mkdirSync(realRoot, { recursive: true });
      state.memorySystems.push({
        slug,
        system_root: path.join(aliasRoot, "memory-systems", "memories", slug),
        fold_project_id: `fold-${slug}`,
      });
    }

    // Populate a watched subfolder (outside tmp/, which watch-ignore skips) with real files + symlinks to /bin/sh
    daedalusTmp = path.join(workspacesRoot, "daedalus", "work");
    fs.mkdirSync(daedalusTmp, { recursive: true });
    const symTarget = fs.existsSync("/bin/sh") ? "/bin/sh" : process.execPath;
    for (let f = 0; f < FOLDER_COUNT; f++) {
      const sub = path.join(daedalusTmp, `gwt-${f}`);
      fs.mkdirSync(sub, { recursive: true });
      for (let i = 0; i < FILES_PER_FOLDER; i++) {
        fs.writeFileSync(path.join(sub, `f-${i}.txt`), "x");
      }
      for (let s = 0; s < SYMLINKS_PER_FOLDER; s++) {
        fs.symlinkSync(symTarget, path.join(sub, `bin-${s}`));
      }
    }
  });

  afterAll(() => {
    if (rootDir) {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("measures event-loop lag and CPU during rm -rf of 2,000 watched files + symlinks", async () => {
    let scanReadyResolve!: () => void;
    const scanReady = new Promise<void>((resolve) => {
      scanReadyResolve = resolve;
    });

    const logger = {
      info: (msg: string) => {
        if (msg.includes("initial scan done")) {
          scanReadyResolve();
        }
      },
      warn: () => {},
      error: () => {},
      debug: () => {},
    };

    const handle = startWorkspaceWatcher(logger, { snapshotDir: path.join(rootDir, "snapshots") });
    try {
      await scanReady;
      const beforeStats = handle.stats();
      expect(beforeStats.backend).toBe("parcel-watcher");
      expect(beforeStats.degraded).toBe(false);
      expect(beforeStats.roots[0]?.refused).toBe(0);

      // Event-loop lag sampler (20ms ticks)
      let maxLagMs = 0;
      let totalLagOver50Ms = 0;
      let blocksOver200Ms = 0;
      let lastTick = performance.now();
      const lagTimer = setInterval(() => {
        const now = performance.now();
        const lag = Math.max(0, now - lastTick - 20);
        if (lag > maxLagMs) {
          maxLagMs = lag;
        }
        if (lag > 50) {
          totalLagOver50Ms += lag;
        }
        if (lag > 200) {
          blocksOver200Ms += 1;
        }
        lastTick = now;
      }, 20);

      const cpuStart = process.cpuUsage();
      const wallStart = performance.now();

      // Child rm -rf (mirrors Daedalus's child process delete)
      await execFileAsync("rm", ["-rf", "--", daedalusTmp]);

      // Wait for batched watcher events to settle (debounce is 3s; give native batch + chunked slices time to drain)
      await new Promise((r) => setTimeout(r, 600));

      const wallMs = performance.now() - wallStart;
      const cpuDelta = process.cpuUsage(cpuStart);
      clearInterval(lagTimer);

      console.log(
        JSON.stringify(
          {
            backend: handle.stats().backend,
            workspaces: WORKSPACE_COUNT,
            memorySystems: MEMORY_SYSTEM_COUNT,
            wallMs: Number(wallMs.toFixed(1)),
            cpuUserMs: Number((cpuDelta.user / 1000).toFixed(1)),
            cpuSystemMs: Number((cpuDelta.system / 1000).toFixed(1)),
            maxLagMs: Number(maxLagMs.toFixed(1)),
            totalLagOver50Ms: Number(totalLagOver50Ms.toFixed(1)),
            blocksOver200Ms,
          },
          null,
          2,
        ),
      );

      // Native directory watcher + chunked dispatch keeps main-thread lag low.
      expect(maxLagMs).toBeLessThan(2_000);

      // Verify symlinked memory-system create AND delete notifications work
      // with precomputed relative paths and ZERO realpathSync syscalls.
      const msNote = path.join(state.baseDir, "memory-systems", "memories", "ms-12", "memory", "live-check.md");
      fs.writeFileSync(msNote, "hello");
      const msDeadline = Date.now() + 5_000;
      while (Date.now() < msDeadline && !state.msChanges.some((c) => c.slug === "ms-12")) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(
        state.msChanges.some((c) => c.slug === "ms-12" && c.filePath === msNote && c.rel === "live-check.md"),
      ).toBe(true);

      const deleteRealpathSpy = vi.spyOn(fs, "realpathSync");
      try {
        fs.unlinkSync(msNote);
        const delDeadline = Date.now() + 5_000;
        while (Date.now() < delDeadline && !state.msRemovals.some((c) => c.slug === "ms-12")) {
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(
          state.msRemovals.some((c) => c.slug === "ms-12" && c.filePath === msNote && c.rel === "live-check.md"),
        ).toBe(true);
        expect(deleteRealpathSpy).toHaveBeenCalledTimes(0);
      } finally {
        deleteRealpathSpy.mockRestore();
      }

      // Verify workspace.updated (forget + add) across 359 roots reuses cached
      // canonical roots instead of re-resolving all 359 roots twice (718 calls).
      const realpathSpy = vi.spyOn(fs, "realpathSync");
      try {
        expect(state.onDomainEvent).not.toBeNull();
        state.onDomainEvent?.({ type: "workspace.updated", workspaceId: "id-daedalus" });
        await new Promise((r) => setTimeout(r, 50));
        // Only the updated workspace root (plus at most one check) may call realpathSync.
        expect(realpathSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
        expect(realpathSpy.mock.calls.length).toBeLessThanOrEqual(2);
      } finally {
        realpathSpy.mockRestore();
      }
    } finally {
      handle.stop();
    }
  }, 120_000);

  it("handles 50,000 delete-event lookups against 359 workspaces + 98 symlinked memory systems with zero realpathSync syscalls", async () => {
    const { createContainingPathIndex } = await import("../canon/paths.js");
    const wsIndex = createContainingPathIndex(state.workspaces, (w) => w.localPath);
    const msIndex = createContainingPathIndex(
      state.memorySystems.map((m) => ({ ...m, indexedRoot: path.join(m.system_root, "memory") })),
      (m) => m.indexedRoot,
    );

    const samplePaths = Array.from({ length: 50_000 }, (_, i) =>
      path.join(state.baseDir, "daedalus", "tmp", `gwt-${i % 79}`, `sub-${i % 10}`, `f-${i}.txt`),
    );

    const realpathSpy = vi.spyOn(fs, "realpathSync");
    const cpuStart = process.cpuUsage();
    const t0 = performance.now();
    let matchedCount = 0;
    for (const p of samplePaths) {
      const ms = msIndex.match(p, { excludeSelf: true, canonicalCandidate: p });
      const ws = wsIndex.match(p, { canonicalCandidate: p });
      if (!ms && ws?.entry.id === "id-daedalus") {
        matchedCount += 1;
      }
    }
    const wallMs = performance.now() - t0;
    const cpuDelta = process.cpuUsage(cpuStart);
    const realpathCalls = realpathSpy.mock.calls.length;
    realpathSpy.mockRestore();

    console.log(
      JSON.stringify(
        {
          synthetic50kStorm: {
            events: samplePaths.length,
            matchedCount,
            realpathCalls,
            wallMs: Number(wallMs.toFixed(1)),
            cpuUserMs: Number((cpuDelta.user / 1000).toFixed(1)),
            cpuSystemMs: Number((cpuDelta.system / 1000).toFixed(1)),
            usPerEvent: Number(((wallMs * 1000) / samplePaths.length).toFixed(2)),
          },
        },
        null,
        2,
      ),
    );

    expect(matchedCount).toBe(50_000);
    expect(realpathCalls).toBe(0);
  }, 30_000);
});

describe("native-dir-watcher sub-subscription delete burst scaling (#1193 / T-1210)", () => {
  it("keeps delete teardown bounded and sub-linear across 1k vs 10k sub-subscriptions", async () => {
    if (process.platform !== "linux") {
      return;
    }

    async function measureSubSubscriptionDeleteBurst(subDirCount: number, deleteCount: number) {
      const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t1210-scale-")));
      const root = path.join(outer, "root");
      const keepDir = path.join(root, "keep");
      fs.mkdirSync(keepDir, { recursive: true });
      for (let i = 0; i < subDirCount; i++) {
        fs.mkdirSync(path.join(keepDir, `s${i}`));
      }

      const subCallbacks = new Map<string, (err: Error | null, events: ParcelWatcherEvent[]) => unknown>();
      let activeSubs = 0;
      let totalUnsubscribes = 0;

      const fakeParcel: ParcelWatcherModule = {
        subscribe: async (dir, fn) => {
          activeSubs += 1;
          subCallbacks.set(dir, fn);
          return {
            unsubscribe: async () => {
              activeSubs -= 1;
              totalUnsubscribes += 1;
              subCallbacks.delete(dir);
            },
          };
        },
      };

      let deliveredCreates = 0;
      let deliveredDeletes = 0;
      let resolveDeletesDone: (() => void) | null = null;
      let targetDeletes = Infinity;
      const handle = watchDirectory({
        root,
        backend: "parcel-watcher",
        parcelLoader: async () => fakeParcel,
        onBatch: (batch) => {
          for (const ev of batch) {
            if (ev.type === "create") {
              deliveredCreates += 1;
            } else if (ev.type === "delete") {
              deliveredDeletes += 1;
              if (deliveredDeletes >= targetDeletes && resolveDeletesDone) {
                const done = resolveDeletesDone;
                resolveDeletesDone = null;
                done();
              }
            }
          }
        },
      });

      try {
        await handle.ready;
        const rootCb = subCallbacks.get(root);
        expect(rootCb).toBeDefined();

        // Trigger expandCreatedDirectory(keep) so all `subDirCount` immediate subdirs get sub-subscriptions
        // and finish their initial BFS create walk before measuring deletes.
        rootCb?.(null, [{ type: "create", path: keepDir }]);
        await vi.waitFor(
          () => {
            expect(activeSubs).toBe(subDirCount + 1);
            expect(deliveredCreates).toBeGreaterThanOrEqual(subDirCount);
          },
          { timeout: 30_000 },
        );

        // Measure event-loop delay across `deleteCount` single-event native callbacks
        // (matching mai's JSArray[1] gdb stack) plus tearing down the entire `keep` subtree.
        const eld = monitorEventLoopDelay({ resolution: 10 });
        eld.enable();
        const deletesDone = new Promise<void>((resolve) => {
          targetDeletes = deleteCount;
          resolveDeletesDone = resolve;
        });
        const t0 = performance.now();

        for (let i = 0; i < deleteCount; i++) {
          rootCb?.(null, [{ type: "delete", path: path.join(root, "victim", `f-${i}.txt`) }]);
        }
        const syncEnqueueMs = performance.now() - t0;
        await deletesDone;
        const unrelatedWallMs = performance.now() - t0;

        // Now delete `keep` itself, tearing down all `subDirCount` sub-subscriptions.
        const tTeardown = performance.now();
        rootCb?.(null, [{ type: "delete", path: keepDir }]);
        await vi.waitFor(() => expect(activeSubs).toBe(1), { timeout: 30_000, interval: 10 });
        const teardownWallMs = performance.now() - tTeardown;

        eld.disable();
        const maxBlockMs = Number(Math.max(syncEnqueueMs, eld.max / 1e6).toFixed(1));
        return {
          subDirCount,
          deleteCount,
          syncEnqueueMs: Number(syncEnqueueMs.toFixed(1)),
          unrelatedWallMs: Number(unrelatedWallMs.toFixed(1)),
          teardownWallMs: Number(teardownWallMs.toFixed(1)),
          eldMaxMs: Number((eld.max / 1e6).toFixed(1)),
          maxBlockMs,
          totalUnsubscribes,
          activeSubs,
        };
      } finally {
        await handle.close();
        fs.rmSync(outer, { recursive: true, force: true });
      }
    }

    const r1k = await measureSubSubscriptionDeleteBurst(1_000, 2_000);
    const r10k = await measureSubSubscriptionDeleteBurst(10_000, 2_000);
    console.log(JSON.stringify({ subScaling1kVs10k: { r1k, r10k } }, null, 2));

    expect(r1k.totalUnsubscribes).toBe(1_000);
    expect(r10k.totalUnsubscribes).toBe(10_000);
    // Max single event-loop block (including synchronous native callback work) must stay well below 200 ms even at 10k sub-subscriptions.
    expect(r1k.maxBlockMs).toBeLessThan(200);
    expect(r10k.maxBlockMs).toBeLessThan(200);
    // Unrelated delete cost must not scale linearly with total sub-subscription count (10x subs != 10x cost).
    expect(r10k.unrelatedWallMs).toBeLessThan(Math.max(r1k.unrelatedWallMs * 4, 300));
  }, 60_000);

  it("handles real @parcel/watcher rm -rf over 1,000 runtime-created sub-subscriptions without blocking or duplicating deletes", async () => {
    if (process.platform !== "linux") {
      return;
    }
    const dirCount = 1_000;
    const filesPerDir = 3;
    const expectedUniqueDeletes = 1 + dirCount * (2 + filesPerDir); // pipe + a{i} + ks + 3 files

    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t1210-real-")));
    const root = path.join(outer, "root");
    fs.mkdirSync(root, { recursive: true });

    const realParcelMod = (await import("@parcel/watcher")) as {
      default?: ParcelWatcherModule;
    } & ParcelWatcherModule;
    const realParcel: ParcelWatcherModule = realParcelMod.default ?? realParcelMod;

    let totalSubs = 0;
    let activeSubs = 0;
    let totalUnsubs = 0;
    const wrappedParcel: ParcelWatcherModule = {
      ...realParcel,
      subscribe: async (dir, fn, opts) => {
        totalSubs += 1;
        activeSubs += 1;
        const sub = await realParcel.subscribe(dir, fn, opts);
        return {
          unsubscribe: async () => {
            totalUnsubs += 1;
            activeSubs -= 1;
            return sub.unsubscribe();
          },
        };
      },
    };

    let deliveredDeletes = 0;
    const uniqueDeletes = new Set<string>();
    const misTypedDirDeletes: string[] = [];
    const handle = watchDirectory({
      root,
      backend: "parcel-watcher",
      parcelLoader: async () => wrappedParcel,
      onBatch: (batch) => {
        for (const ev of batch) {
          if (ev.type === "delete") {
            deliveredDeletes += 1;
            uniqueDeletes.add(ev.path);
            if (!ev.path.endsWith(".txt") && ev.isDirectory !== true) {
              misTypedDirDeletes.push(ev.path);
            }
          }
        }
      },
    });

    try {
      await handle.ready;
      const pipeDir = path.join(root, "pipe");
      fs.mkdirSync(pipeDir, { recursive: true });
      // Allow root's watch on `pipe` to attach before creating nested `a{i}/ks` subtrees.
      await new Promise((r) => setTimeout(r, 700));

      for (let i = 0; i < dirCount; i++) {
        const ks = path.join(pipeDir, `a${i}`, "ks");
        fs.mkdirSync(ks, { recursive: true });
        for (let f = 0; f < filesPerDir; f++) {
          fs.writeFileSync(path.join(ks, `f${f}.txt`), "x");
        }
      }

      // Wait for runtime sub-subscriptions to finish attaching.
      let prevSubs = -1;
      for (let t = 0; t < 40; t++) {
        await new Promise((r) => setTimeout(r, 200));
        if (totalSubs === prevSubs && totalSubs > 500 && t >= 4) {
          break;
        }
        prevSubs = totalSubs;
      }
      const subsBeforeDelete = activeSubs;
      expect(subsBeforeDelete).toBeGreaterThan(500);

      deliveredDeletes = 0;
      uniqueDeletes.clear();
      misTypedDirDeletes.length = 0;

      const eld = monitorEventLoopDelay({ resolution: 10 });
      eld.enable();
      const t0 = performance.now();
      await execFileAsync("rm", ["-rf", "--", pipeDir]);

      await vi.waitFor(
        () => {
          expect(uniqueDeletes.size).toBe(expectedUniqueDeletes);
          expect(activeSubs).toBe(1);
        },
        { timeout: 20_000 },
      );
      const wallMs = performance.now() - t0;
      eld.disable();

      // Wait past @parcel/watcher's 500 ms C++ debounce so any late duplicate
      // callback from root or a sub-watcher lands before asserting exact counts.
      await new Promise((r) => setTimeout(r, 1_500));

      const eldMaxMs = Number((eld.max / 1e6).toFixed(1));
      console.log(
        JSON.stringify(
          {
            realParcelBurst: {
              dirCount,
              subsBeforeDelete,
              totalUnsubs,
              activeAfterDelete: activeSubs,
              deliveredDeletes,
              uniqueDeletes: uniqueDeletes.size,
              misTypedDirDeletes: misTypedDirDeletes.length,
              wallMs: Number(wallMs.toFixed(1)),
              eldMaxMs,
            },
          },
          null,
          2,
        ),
      );

      expect(eldMaxMs).toBeLessThan(200);
      expect(deliveredDeletes).toBe(expectedUniqueDeletes);
      expect(misTypedDirDeletes).toEqual([]);
      expect(totalUnsubs).toBe(subsBeforeDelete - 1);
    } finally {
      await handle.close();
      fs.rmSync(outer, { recursive: true, force: true });
    }
  }, 60_000);

  it("never forwards a deleted directory to Fold's notifier as a file removal on late native deletes (T-1211)", async () => {
    if (process.platform !== "linux") {
      return;
    }
    const prevBase = state.baseDir;
    const prevWorkspaces = state.workspaces;
    const prevMemorySystems = state.memorySystems;
    const outer = makeWatchedTempRoot(".t1211-fold-dir-type-");
    const wsRoot = path.join(outer, "workspaces");
    const wsDir = path.join(wsRoot, "agent-ws");
    const wsParent = path.join(wsDir, "notes");
    const wsSubdir = path.join(wsParent, "sub");
    const wsDoc = path.join(wsSubdir, "doc.md");
    const msRoot = path.join(wsRoot, "memory-systems", "memories", "ms-test");
    const msMemParent = path.join(msRoot, "memory", "topic");
    const msMemSub = path.join(msMemParent, "nested");
    const msDoc = path.join(msMemSub, "entry.md");
    fs.mkdirSync(wsSubdir, { recursive: true });
    fs.writeFileSync(wsDoc, "workspace note");
    fs.mkdirSync(msMemSub, { recursive: true });
    fs.writeFileSync(msDoc, "memory note");

    state.baseDir = wsRoot;
    state.workspaces = [{ id: "ws-fold-1", localPath: wsDir, kind: "agent", foldProjectId: "fold-ws-1" }];
    state.memorySystems = [{ slug: "ms-test", system_root: msRoot, fold_project_id: "fold-ms-test" }];
    state.wsChanges.length = 0;
    state.wsRemovals.length = 0;
    state.msChanges.length = 0;
    state.msRemovals.length = 0;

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

    let scanReadyResolve!: () => void;
    const scanReady = new Promise<void>((resolve) => {
      scanReadyResolve = resolve;
    });
    const logger = {
      info: (msg: string) => {
        if (msg.includes("initial scan done")) {
          scanReadyResolve();
        }
      },
      warn: () => {},
      error: () => {},
      debug: () => {},
    };

    const handle = startWorkspaceWatcher(logger, {
      backend: "parcel-watcher",
      snapshotDir: null,
      parcelLoader: async () => fakeParcel,
    });
    try {
      await scanReady;
      const rootCb = callbacks.get(wsRoot);
      expect(rootCb).toBeDefined();

      // Create burst tracks both directory trees and arms post-burst reconcile.
      rootCb?.(null, [
        { type: "create", path: wsParent },
        { type: "create", path: wsSubdir },
        { type: "create", path: msMemParent },
        { type: "create", path: msMemSub },
      ]);
      await vi.waitFor(
        () => {
          expect(state.wsChanges.some((c) => c.filePath === wsDoc)).toBe(true);
          expect(state.msChanges.some((c) => c.filePath === msDoc)).toBe(true);
        },
        { timeout: 5_000 },
      );

      // Remove both subdirs on disk BEFORE reconcile fires and BEFORE parcel's 500 ms debounce delivers.
      fs.rmSync(wsSubdir, { recursive: true, force: true });
      fs.rmSync(msMemSub, { recursive: true, force: true });

      // Wait for post-burst reconcile to emit the real file removals (and directory deletes filtered by !isDirEvent).
      await vi.waitFor(
        () => {
          expect(state.wsRemovals.some((r) => r.filePath === wsDoc)).toBe(true);
          expect(state.msRemovals.some((r) => r.filePath === msDoc)).toBe(true);
        },
        { timeout: 5_000 },
      );

      // Let `drainSlice()` go completely idle (`burstTouchedParents.size === 0`).
      await new Promise((r) => setTimeout(r, 150));

      // Late native deletes within 2 s TTL (reproducing the exact `reconcile -> raw:root` race).
      rootCb?.(null, [
        { type: "delete", path: wsDoc },
        { type: "delete", path: wsSubdir },
        { type: "delete", path: msDoc },
        { type: "delete", path: msMemSub },
      ]);
      await new Promise((r) => setTimeout(r, 150));

      // Also wait past 2 s dedup TTL and send a stalled native directory delete:
      // `recentlyDeletedDirs` must still type it as a directory so Fold never sees it.
      await new Promise((r) => setTimeout(r, 2_100));
      rootCb?.(null, [
        { type: "delete", path: wsSubdir },
        { type: "delete", path: msMemSub },
      ]);
      await new Promise((r) => setTimeout(r, 150));

      // Fold must see only the real files, exactly once each, and NEVER any deleted directory path.
      expect(state.wsRemovals.map((r) => r.filePath)).toEqual([wsDoc]);
      expect(state.msRemovals.map((r) => r.filePath)).toEqual([msDoc]);
    } finally {
      handle.stop();
      state.baseDir = prevBase;
      state.workspaces = prevWorkspaces;
      state.memorySystems = prevMemorySystems;
      fs.rmSync(outer, { recursive: true, force: true });
    }
  }, 20_000);
});
