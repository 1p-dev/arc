import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const execFileAsync = promisify(execFile);

const WORKSPACE_COUNT = 359;
const MEMORY_SYSTEM_COUNT = 98;
const FOLDER_COUNT = 20;
const FILES_PER_FOLDER = 75; // 1500 regular files
const SYMLINKS_PER_FOLDER = 25; // 500 symlinks -> 2000 watched leaf entries (+ 20 dirs)

const state = vi.hoisted(() => ({
  baseDir: "",
  workspaces: [] as Array<{ id: string; localPath: string; kind: string }>,
  memorySystems: [] as Array<{ slug: string; system_root: string; fold_project_id: string | null }>,
  emitted: [] as Array<{ workspaceId: string; payload: unknown }>,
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
    recordChange: vi.fn(),
    recordRemoval: vi.fn(),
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
    // Keep outside /tmp because SKIP_PREFIXES ignores /tmp and /var/tmp.
    rootDir = fs.mkdtempSync(path.join(os.homedir(), ".ws-storm-repro-"));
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
