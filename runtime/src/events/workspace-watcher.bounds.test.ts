import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The workspace watch is bounded whatever a workspace holds.
 *
 * chokidar walks every directory under its root and keeps an fs.watch handle
 * per file and folder, all on the main thread. On 2026-10-14 a job on a customer
 * tenant left about 146,000 entries of hostile-input fixtures in its
 * workspace (directory chains 1,500 levels deep, symlinks into
 * /usr/lib/python3.11); every boot walked them, starved /healthz until the
 * liveness probe killed the gateway, and finally ran the heap out of memory.
 * These cases pin the three limits against a real chokidar on real trees:
 * symlinks are not followed (out of the root, or in a loop), the walk stops
 * at a depth, and one root holds at most its budget of entries. The wiring
 * cases pin that the gateway's watch uses those options, says where the
 * budget ran out, and frees room when chokidar reports a path gone.
 */

const fakes = vi.hoisted(() => ({
  fakeChokidar: false,
  watchCalls: [] as Array<{
    root: string;
    options: { ignored: (p: string) => boolean } & Record<string, unknown>;
    handlers: Map<string, (...args: unknown[]) => void>;
  }>,
  workspaceList: vi.fn(),
  memorySystems: [] as Array<{ slug: string; system_root: string; fold_project_id?: string | null }>,
  /** Called as the fake watch is created, to read state at that instant. */
  onWatch: null as null | (() => void),
  // Not under /tmp: the watcher skips temp paths, so the tree is faked to exist.
  base: "/srv/workspace-watch-bounds-test/workspaces",
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const existsSync = (file: import("node:fs").PathLike) =>
    (typeof file === "string" && file.startsWith(fakes.base)) || actual.existsSync(file);
  return { ...actual, existsSync, default: { ...actual, existsSync } };
});

// Real chokidar unless a wiring case asks for the recording fake.
vi.mock("chokidar", async (importOriginal) => {
  const real = await importOriginal<typeof import("chokidar")>();
  return {
    default: {
      watch: (root: string, options: (typeof fakes.watchCalls)[number]["options"]) => {
        if (!fakes.fakeChokidar) {
          return real.default.watch(root, options);
        }
        fakes.onWatch?.();
        const handlers = new Map<string, (...args: unknown[]) => void>();
        fakes.watchCalls.push({ root, options, handlers });
        return {
          on: (event: string, callback: (...args: unknown[]) => void) => handlers.set(event, callback),
          close: async () => undefined,
        };
      },
    },
  };
});
vi.mock("../workspaces/manager.js", () => ({
  workspaceList: fakes.workspaceList,
  workspaceGet: vi.fn(async () => null),
}));
vi.mock("../workspaces/files.js", () => ({
  resolveWorkspaceBase: () => fakes.base,
}));
vi.mock("../infra/domain-events/bus.js", () => ({
  subscribeDomainEvents: () => () => {},
}));
vi.mock("../infra/domain-events/publishers.js", () => ({ emitWorkspaceFilesUpdated: vi.fn() }));
vi.mock("./fold-change-notifier.js", () => ({
  createFoldChangeNotifier: () => ({
    stop: vi.fn(),
    stats: () => ({}),
    recordChange: vi.fn(),
    recordRemoval: vi.fn(),
    recordMemorySystemChange: vi.fn(),
    recordMemorySystemRemoval: vi.fn(),
  }),
}));
vi.mock("../jobs/store/jobs.js", () => ({ updatePlanTimestampForWorkspace: vi.fn(async () => undefined) }));
vi.mock("../knowledge/memory-systems.js", () => ({
  listMemorySystems: () => fakes.memorySystems,
  foldIndexedRoot: (root: string) => root,
}));

const chokidar = (await import("chokidar")).default;
const { openLateBootStepNames, setBootLogger } = await import("../infra/boot-profiler.js");
const {
  WATCH_MAX_DEPTH,
  WATCH_MAX_ENTRIES,
  WORKSPACE_WATCH_SCAN_STEP,
  makeWatchIgnoreFilter,
  startWorkspaceWatcher,
  workspaceWatchOptions,
} = await import("./workspace-watcher.js");

type RealWatcher = ReturnType<typeof chokidar.watch>;

let tmp = "";
const open: RealWatcher[] = [];

beforeEach(() => {
  fakes.fakeChokidar = false;
  fakes.onWatch = null;
  fakes.watchCalls.length = 0;
  fakes.workspaceList.mockReset();
  fakes.memorySystems = [];
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-watch-bounds-")));
});

afterEach(async () => {
  await Promise.all(open.splice(0).map((w) => w.close()));
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function watchTree(root: string, ignored: (p: string) => boolean): Promise<RealWatcher> {
  const watcher = chokidar.watch(root, workspaceWatchOptions(ignored));
  open.push(watcher);
  await new Promise<void>((resolve, reject) => {
    watcher.on("ready", () => resolve());
    watcher.on("error", reject);
  });
  return watcher;
}

/** Every path the watch holds below `root`. */
function watchedPaths(watcher: RealWatcher, root: string): string[] {
  const out = new Set<string>();
  for (const [dir, names] of Object.entries(watcher.getWatched())) {
    for (const name of names) {
      const full = path.resolve(dir, name);
      if (full.startsWith(root + path.sep)) {
        out.add(full);
      }
    }
  }
  return [...out];
}

function writeFiles(dir: string, count: number): void {
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < count; i++) {
    fs.writeFileSync(path.join(dir, `f${i}.txt`), "x");
  }
}

describe("makeWatchIgnoreFilter", () => {
  const root = "/srv/ws-root";

  it("ignores dot paths, node_modules, __pycache__, venv, tmp, and captures below the root", () => {
    const ignored = makeWatchIgnoreFilter(root);
    expect(ignored(`${root}/agent/.git/objects/ab`)).toBe(true);
    expect(ignored(`${root}/agent/.cache/pip/wheel`)).toBe(true);
    expect(ignored(`${root}/agent/app/node_modules/x/index.js`)).toBe(true);
    expect(ignored(`${root}/agent/engine/__pycache__`)).toBe(true);
    expect(ignored(`${root}/agent/engine/__pycache__/x.cpython-311.pyc`)).toBe(true);
    expect(ignored(`${root}/agent/venv/lib/site.py`)).toBe(true);
    expect(ignored(`${root}/agent/tmp`)).toBe(true);
    expect(ignored(`${root}/agent/tmp/scratch.txt`)).toBe(true);
    expect(ignored(`${root}/agent/nested/deep/tmp/fixture.ts`)).toBe(true);
    expect(ignored(`${root}/agent/captures/0123456789abcdef0123456789abcdef.json`)).toBe(true);
    expect(ignored(`${root}/agent/captures/photo.png`)).toBe(false);
    expect(ignored(`${root}/agent/tmp.txt`)).toBe(false);
    expect(ignored(`${root}/agent/engine/profiles.py`)).toBe(false);
  });

  it("never ignores the root itself, even inside a dot directory or /tmp", () => {
    const dotRoot = "/home/node/.openclaw/workspaces";
    expect(makeWatchIgnoreFilter(dotRoot)(dotRoot)).toBe(false);
    expect(makeWatchIgnoreFilter(dotRoot)(`${dotRoot}/main/notes.md`)).toBe(false);

    const tmpRoot = "/tmp/player-one-test/workspaces";
    expect(makeWatchIgnoreFilter(tmpRoot)(tmpRoot)).toBe(false);
    expect(makeWatchIgnoreFilter(tmpRoot)(`${tmpRoot}/main/notes.md`)).toBe(false);
    expect(makeWatchIgnoreFilter(tmpRoot)(`${tmpRoot}/main/tmp/scratch.txt`)).toBe(true);
  });

  it("admits paths up to the budget, then refuses new ones and reports once", () => {
    const onExhausted = vi.fn();
    const ignored = makeWatchIgnoreFilter(root, { maxEntries: 3, onExhausted });
    expect(ignored(`${root}/projects/p1/a.md`)).toBe(false);
    expect(ignored(`${root}/projects/p1/b.md`)).toBe(false);
    expect(ignored(`${root}/main/c.md`)).toBe(false);
    // An admitted path asked again stays admitted (chokidar asks several times).
    expect(ignored(`${root}/projects/p1/a.md`)).toBe(false);
    expect(ignored(`${root}/main/d.md`)).toBe(true);
    expect(ignored(`${root}/main/e.md`)).toBe(true);
    expect(onExhausted).toHaveBeenCalledTimes(1);
    expect(onExhausted).toHaveBeenCalledWith({
      maxEntries: 3,
      firstRefused: path.join("main", "d.md"),
      largest: [
        { area: "projects/p1", entries: 2 },
        { area: "main", entries: 1 },
      ],
    });
    expect(ignored.budget?.size).toBe(3);
    expect(ignored.budget?.refused).toBe(2);
  });

  it("frees room when a path is released", () => {
    const ignored = makeWatchIgnoreFilter(root, { maxEntries: 1 });
    expect(ignored(`${root}/a.md`)).toBe(false);
    expect(ignored(`${root}/b.md`)).toBe(true);
    ignored.budget?.release(`${root}/a.md`);
    expect(ignored.budget?.size).toBe(0);
    expect(ignored(`${root}/b.md`)).toBe(false);
  });

  it("spends no budget on ignored paths, the root, or paths outside the root", () => {
    const ignored = makeWatchIgnoreFilter(root, { maxEntries: 1 });
    expect(ignored(`${root}/.git/HEAD`)).toBe(true);
    expect(ignored(`${root}/x/__pycache__/y.pyc`)).toBe(true);
    expect(ignored(root)).toBe(false);
    expect(ignored(`${root}/../elsewhere/secret`)).toBe(false);
    expect(ignored("/etc/passwd")).toBe(false);
    expect(ignored.budget?.size).toBe(0);
    // Releasing something never admitted (or outside) changes nothing.
    ignored.budget?.release("/etc/passwd");
    ignored.budget?.release(`${root}/../elsewhere/secret`);
    expect(ignored.budget?.size).toBe(0);
    expect(ignored(`${root}/real.md`)).toBe(false);
    expect(ignored.budget?.size).toBe(1);
  });
});

describe("workspace watch options against real trees", () => {
  it("reports a symlink out of the root but never walks what it leads to", async () => {
    const root = path.join(tmp, "workspaces");
    const outside = path.join(tmp, "outside");
    writeFiles(outside, 30);
    writeFiles(path.join(root, "ws"), 2);
    fs.symlinkSync(outside, path.join(root, "ws", "pylib"));
    fs.symlinkSync("/", path.join(root, "ws", "rootlink"));

    const watched = watchedPaths(await watchTree(root, makeWatchIgnoreFilter(root, { maxEntries: 1000 })), root);

    expect(watched).toContain(path.join(root, "ws", "pylib"));
    expect(watched.filter((p) => p.startsWith(path.join(root, "ws", "pylib") + path.sep))).toEqual([]);
    expect(watched.filter((p) => p.startsWith(path.join(root, "ws", "rootlink") + path.sep))).toEqual([]);
    expect(watched.filter((p) => p.startsWith(outside))).toEqual([]);
  });

  it("does not loop through a symlink back into its own tree", async () => {
    const root = path.join(tmp, "workspaces");
    writeFiles(path.join(root, "ws", "sub"), 3);
    fs.symlinkSync(root, path.join(root, "ws", "sub", "loop"));

    const watched = watchedPaths(await watchTree(root, makeWatchIgnoreFilter(root, { maxEntries: 1000 })), root);

    // ws, sub, three files and the link itself.
    expect(watched).toHaveLength(6);
    expect(watched.some((p) => p.includes(`${path.sep}loop${path.sep}`))).toBe(false);
  });

  it("stops walking a directory chain at the depth limit", async () => {
    const root = path.join(tmp, "workspaces");
    const levels = WATCH_MAX_DEPTH + 16;
    const deepest = path.join(root, ...Array.from({ length: levels }, () => "d"));
    fs.mkdirSync(deepest, { recursive: true });
    fs.writeFileSync(path.join(deepest, "bottom.txt"), "x");

    const watched = watchedPaths(await watchTree(root, makeWatchIgnoreFilter(root, { maxEntries: 1000 })), root);
    const depthOf = (p: string) => path.relative(root, p).split(path.sep).length;

    expect(Math.max(...watched.map(depthOf))).toBeLessThanOrEqual(WATCH_MAX_DEPTH + 1);
    expect(watched).not.toContain(path.join(deepest, "bottom.txt"));
  });

  it("holds at most its budget of entries however wide the tree is", async () => {
    const root = path.join(tmp, "workspaces");
    writeFiles(path.join(root, "projects", "big", "fixtures"), 200);
    writeFiles(path.join(root, "main"), 5);
    const onExhausted = vi.fn();
    const ignored = makeWatchIgnoreFilter(root, { maxEntries: 40, onExhausted });

    const watched = watchedPaths(await watchTree(root, ignored), root);

    expect(watched.length).toBeLessThanOrEqual(40);
    expect(ignored.budget?.size).toBe(40);
    expect(onExhausted).toHaveBeenCalledTimes(1);
  });

  it("skips tmp/ at workspace root and nested depths without spending watch budget", async () => {
    const root = path.join(tmp, "workspaces");
    writeFiles(path.join(root, "daedalus", "tmp", "gwt-fixture"), 120);
    writeFiles(path.join(root, "daedalus", "sub", "tmp"), 50);
    writeFiles(path.join(root, "memory-systems", "memories", "shared"), 3);
    const onExhausted = vi.fn();
    const ignored = makeWatchIgnoreFilter(root, { maxEntries: 40, onExhausted });

    const watched = watchedPaths(await watchTree(root, ignored), root);

    expect(onExhausted).not.toHaveBeenCalled();
    expect(ignored.budget?.refused).toBe(0);
    expect(watched.some((p) => path.relative(root, p).split(path.sep).includes("tmp"))).toBe(false);
    expect(watched).toContain(path.join(root, "memory-systems", "memories", "shared", "f0.txt"));
  });

  it("skips configured workspaces.watchIgnore subtrees without spending watch budget", async () => {
    const root = path.join(tmp, "workspaces");
    writeFiles(path.join(root, "websites", "arc", "arc-repos", "arc-arc"), 120);
    writeFiles(path.join(root, "websites", "arc", "arc-repos", "ops-arc"), 80);
    writeFiles(path.join(root, "websites", "arc", "docs"), 3);
    const onExhausted = vi.fn();
    const ignored = makeWatchIgnoreFilter(root, {
      maxEntries: 40,
      extraIgnore: ["**/arc/arc-repos"],
      onExhausted,
    });

    const watched = watchedPaths(await watchTree(root, ignored), root);

    expect(onExhausted).not.toHaveBeenCalled();
    expect(ignored.budget?.refused).toBe(0);
    expect(watched.some((p) => path.relative(root, p).includes("arc-repos"))).toBe(false);
    expect(watched).toContain(path.join(root, "websites", "arc", "docs", "f0.txt"));
  });
});

describe("startWorkspaceWatcher bounds its watch", () => {
  const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() });

  async function startFake(log: ReturnType<typeof logger>, deps?: Parameters<typeof startWorkspaceWatcher>[1]) {
    fakes.fakeChokidar = true;
    fakes.workspaceList.mockResolvedValue([{ id: "alpha", localPath: `${fakes.base}/alpha`, kind: "agent" }]);
    const handle = startWorkspaceWatcher(log as never, { backend: "chokidar", ...deps });
    await vi.waitFor(() => expect(fakes.watchCalls).toHaveLength(1));
    return { handle, call: fakes.watchCalls[0] };
  }

  it("watches without following symlinks, to the depth limit, within the budget", async () => {
    const log = logger();
    const { handle, call } = await startFake(log);
    try {
      expect(call.root).toBe(path.resolve(fakes.base));
      expect(call.options).toMatchObject({ followSymlinks: false, depth: WATCH_MAX_DEPTH, ignoreInitial: true });

      for (let i = 0; i < WATCH_MAX_ENTRIES; i++) {
        expect(call.options.ignored(`${fakes.base}/alpha/f${i}.md`)).toBe(false);
      }
      expect(call.options.ignored(`${fakes.base}/alpha/over.md`)).toBe(true);
      expect(call.options.ignored(`${fakes.base}/alpha/over2.md`)).toBe(true);

      const budgetWarnings = log.warn.mock.calls
        .map((c) => String(c[0]))
        .filter((w) => w.includes("reached its budget"));
      expect(budgetWarnings).toHaveLength(1);
      expect(budgetWarnings[0]).toContain(`budget of ${WATCH_MAX_ENTRIES} files and folders`);
      expect(budgetWarnings[0]).toContain(`First refused: ${path.join("alpha", "over.md")}`);
      expect(budgetWarnings[0]).toContain(`alpha (${WATCH_MAX_ENTRIES})`);

      call.handlers.get("ready")?.();
      await vi.waitFor(() =>
        expect(log.info).toHaveBeenCalledWith(
          expect.stringContaining(
            `initial scan done root=${path.resolve(fakes.base)} entries=${WATCH_MAX_ENTRIES} refused=2`,
          ),
        ),
      );
      expect(handle.stats().roots[0]).toMatchObject({ entries: WATCH_MAX_ENTRIES, refused: 2 });
    } finally {
      handle.stop();
    }
  });

  it("frees budget when chokidar reports a file or folder gone", async () => {
    const { handle, call } = await startFake(logger());
    try {
      for (let i = 0; i < WATCH_MAX_ENTRIES; i++) {
        call.options.ignored(`${fakes.base}/alpha/f${i}.md`);
      }
      expect(call.options.ignored(`${fakes.base}/alpha/new.md`)).toBe(true);

      call.handlers.get("all")?.("unlink", `${fakes.base}/alpha/f0.md`);
      call.handlers.get("all")?.("unlinkDir", `${fakes.base}/alpha/f1.md`);

      expect(handle.stats().roots[0]?.entries).toBe(WATCH_MAX_ENTRIES - 2);
      expect(call.options.ignored(`${fakes.base}/alpha/new.md`)).toBe(false);
    } finally {
      handle.stop();
    }
  });

  it("applies watchIgnore rules passed to startWorkspaceWatcher", async () => {
    const { handle, call } = await startFake(logger(), {
      watchIgnore: ["**/arc/arc-repos", "alpha/vendor-mirror"],
    });
    try {
      expect(call.options.ignored(`${fakes.base}/alpha/arc/arc-repos/arc-arc/README.md`)).toBe(true);
      expect(call.options.ignored(`${fakes.base}/alpha/vendor-mirror/pkg/index.js`)).toBe(true);
      expect(call.options.ignored(`${fakes.base}/alpha/arc/rules.md`)).toBe(false);
      expect(handle.stats().roots[0]?.entries).toBe(1);
    } finally {
      handle.stop();
    }
  });

  it("warns and surfaces watchIgnore overlaps on workspace, Fold, and Memory Space roots plus invalid globs", async () => {
    const log = logger();
    fakes.fakeChokidar = true;
    fakes.workspaceList.mockResolvedValue([
      { id: "notes", localPath: `${fakes.base}/notes`, kind: "agent" },
      {
        id: "proj-fold",
        localPath: `${fakes.base}/projects/p1`,
        kind: "project",
        foldProjectId: "fp-1",
        foldSubdir: "docs",
      },
    ]);
    fakes.memorySystems = [
      {
        slug: "div-arc",
        system_root: `${fakes.base}/memory-systems/memories/div-arc/memory`,
        fold_project_id: "fp-ms",
      },
    ];
    const handle = startWorkspaceWatcher(log as never, {
      watchIgnore: ["notes", "docs", "memory", "*.log"],
    });
    try {
      await vi.waitFor(() => expect(fakes.watchCalls).toHaveLength(1));
      await vi.waitFor(() => expect(handle.stats().watchIgnore?.overlaps).toHaveLength(3));

      const warnings = log.warn.mock.calls.map((c) => String(c[0]));
      expect(warnings.some((w) => w.includes("invalid workspaces.watchIgnore") && w.includes("*.log"))).toBe(true);
      expect(warnings.some((w) => w.includes('"notes"') && w.includes("workspace"))).toBe(true);
      expect(warnings.some((w) => w.includes('"docs"') && w.includes("fold-workspace"))).toBe(true);
      expect(warnings.some((w) => w.includes('"memory"') && w.includes("memory-system"))).toBe(true);

      expect(handle.stats().watchIgnore).toEqual({
        patterns: ["notes", "docs", "memory"],
        overlaps: expect.arrayContaining([
          { rule: "notes", kind: "workspace", label: "notes", path: "notes" },
          { rule: "docs", kind: "fold-workspace", label: "proj-fold", path: "projects/p1/docs" },
          {
            rule: "memory",
            kind: "memory-system",
            label: "div-arc",
            path: "memory-systems/memories/div-arc/memory",
          },
        ]),
      });
    } finally {
      handle.stop();
    }
  });

  /**
   * #64. The walk runs after readiness, under the liveness probe, and on
   * 2026-10-14 its blocks were named by nothing. As a late boot step it is
   * named on the lag monitor's lines and recorded by a stop that arrives
   * during it, from the moment the watch starts walking until `ready`.
   */
  describe("its first walk is a named late boot step", () => {
    let savedProfiler: unknown;

    beforeEach(() => {
      const g = globalThis as Record<string, unknown>;
      savedProfiler = g.__playerOneBootProfiler;
      delete g.__playerOneBootProfiler;
      setBootLogger({ info: () => {}, warn: () => {} });
    });

    afterEach(() => {
      const g = globalThis as Record<string, unknown>;
      if (savedProfiler === undefined) {
        delete g.__playerOneBootProfiler;
      } else {
        g.__playerOneBootProfiler = savedProfiler;
      }
    });

    it("is open while the initial scan runs and closed after ready", async () => {
      let openAtWatch: string[] = [];
      fakes.onWatch = () => {
        openAtWatch = openLateBootStepNames();
      };
      const { handle, call } = await startFake(logger());
      try {
        expect(openAtWatch, "open before chokidar starts walking").toContain(WORKSPACE_WATCH_SCAN_STEP);
        expect(openLateBootStepNames()).toContain(WORKSPACE_WATCH_SCAN_STEP);

        call.handlers.get("ready")?.();
        await vi.waitFor(() => expect(openLateBootStepNames()).not.toContain(WORKSPACE_WATCH_SCAN_STEP));
      } finally {
        handle.stop();
      }
    });

    it("closes when the watch stops before it is ready", async () => {
      const { handle } = await startFake(logger());
      expect(openLateBootStepNames()).toContain(WORKSPACE_WATCH_SCAN_STEP);

      handle.stop();
      await vi.waitFor(() => expect(openLateBootStepNames()).not.toContain(WORKSPACE_WATCH_SCAN_STEP));
    });
  });
});
