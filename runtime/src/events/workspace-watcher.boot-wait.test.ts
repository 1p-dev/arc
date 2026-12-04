import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The workspace watcher's first watch waits for the boot.
 *
 * A chokidar watch walks its whole tree on the main thread before it watches
 * anything, and over the workspace base that is every file of every
 * workspace. Started at the plugin load, the walk ran through the whole boot:
 * on tenant-1a2b3c4e the boot CPU profiler's whole-window line put chokidar and
 * readdirp frames at the top of every boot from 0.3.258 to 0.3.266, competing
 * with the boot steps the readiness marker waits for (#878). Only that
 * first walk is deferred, and only at the boot: these cases pin that nothing
 * is walked until the wait resolves, that an update for one of the boot's own
 * workspaces starts nothing meanwhile while a new workspace is watched at
 * once, that a caller with no boot wait watches at once, and that a stop in
 * the meantime wins.
 */

const fakes = vi.hoisted(() => ({
  watch: vi.fn(),
  workspaceList: vi.fn(),
  workspaceGet: vi.fn(),
  listener: null as null | ((event: { type: string; workspaceId?: string }) => void),
  // Not under /tmp: the watcher skips temp paths, so the tree is faked to exist.
  base: "/srv/workspace-watch-boot-test/workspaces",
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const existsSync = (file: import("node:fs").PathLike) =>
    (typeof file === "string" && file.startsWith(fakes.base)) || actual.existsSync(file);
  return { ...actual, existsSync, default: { ...actual, existsSync } };
});

vi.mock("chokidar", () => ({
  default: {
    watch: (...args: unknown[]) => {
      fakes.watch(...args);
      return { on: vi.fn(), close: vi.fn(async () => undefined) };
    },
  },
}));
vi.mock("../workspaces/manager.js", () => ({
  workspaceList: fakes.workspaceList,
  workspaceGet: fakes.workspaceGet,
}));
vi.mock("../workspaces/files.js", () => ({
  resolveWorkspaceBase: () => fakes.base,
}));
vi.mock("../infra/domain-events/bus.js", () => ({
  subscribeDomainEvents: (callback: (event: { type: string; workspaceId?: string }) => void) => {
    fakes.listener = callback;
    return () => {
      fakes.listener = null;
    };
  },
}));
vi.mock("./fold-change-notifier.js", () => ({
  createFoldChangeNotifier: () => ({ stop: vi.fn(), stats: () => ({}), notify: vi.fn() }),
}));
vi.mock("../jobs/store/jobs.js", () => ({ updatePlanTimestampForWorkspace: vi.fn() }));
vi.mock("../knowledge/memory-systems.js", () => ({
  listMemorySystems: () => [],
  foldIndexedRoot: (root: string) => root,
}));

const { startWorkspaceWatcher } = await import("./workspace-watcher.js");

type Wait = { waitedMs: number; reason: string };

function deferredWait(): { wait: () => Promise<Wait>; release: (wait?: Wait) => void } {
  let release: (wait: Wait) => void = () => {};
  const pending = new Promise<Wait>((resolve) => (release = resolve));
  return {
    wait: () => pending,
    release: (wait = { waitedMs: 41_000, reason: "ready" }) => release(wait),
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

beforeEach(() => {
  fakes.watch.mockReset();
  fakes.workspaceGet.mockReset();
  fakes.workspaceList.mockReset();
  fakes.workspaceList.mockResolvedValue([
    { id: "alpha", localPath: path.join(fakes.base, "alpha"), kind: "workspace" },
    { id: "beta", localPath: path.join(fakes.base, "beta"), kind: "workspace" },
  ]);
  fakes.listener = null;
});

describe("the first workspace watch", () => {
  it("at boot, walks nothing until the boot has passed, then watches the base once", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const boot = deferredWait();
    const watcher = startWorkspaceWatcher(logger as never, { waitForBootWindow: boot.wait, backend: "chokidar" });
    await settle();

    // The list is read once at once, to know which workspaces the boot has;
    // nothing is walked.
    expect(fakes.workspaceList).toHaveBeenCalledTimes(1);
    expect(fakes.watch).not.toHaveBeenCalled();

    boot.release();
    await settle();

    expect(fakes.workspaceList).toHaveBeenCalledTimes(2);
    expect(fakes.watch).toHaveBeenCalledTimes(1);
    expect(fakes.watch.mock.calls[0]?.[0]).toBe(path.resolve(fakes.base));
    expect(watcher.stats()).toMatchObject({ watcherCount: 1, workspaceCount: 2 });
    expect(logger.info).toHaveBeenCalledWith(
      "[workspace-watcher] started: 1 watchers covering 2 workspaces after the boot (waited 41000ms, ready)",
    );
    watcher.stop();
  });

  it("during the wait, ignores the boot's own workspaces but watches a new one straight away", async () => {
    const boot = deferredWait();
    const watcher = startWorkspaceWatcher(undefined, { waitForBootWindow: boot.wait, backend: "chokidar" });
    await settle();

    // The minute-by-minute sync pass announces the boot's own workspaces: the
    // deferred walk covers them.
    fakes.listener?.({ type: "workspace.updated", workspaceId: "alpha" });
    await settle();
    expect(fakes.workspaceGet).not.toHaveBeenCalled();
    expect(fakes.watch).not.toHaveBeenCalled();

    // A workspace created after the boot began is watched at once.
    const gamma = { id: "gamma", localPath: path.join(fakes.base, "gamma"), kind: "workspace" };
    fakes.workspaceGet.mockResolvedValue(gamma);
    fakes.listener?.({ type: "workspace.updated", workspaceId: "gamma" });
    await settle();
    expect(fakes.workspaceGet).toHaveBeenCalledWith("gamma");
    expect(fakes.watch.mock.calls.map((call) => call[0])).toEqual([gamma.localPath]);

    // The deferred walk then takes it under the base watcher with the rest.
    fakes.workspaceList.mockResolvedValue([
      { id: "alpha", localPath: path.join(fakes.base, "alpha"), kind: "workspace" },
      { id: "beta", localPath: path.join(fakes.base, "beta"), kind: "workspace" },
      gamma,
    ]);
    boot.release();
    await settle();
    expect(watcher.stats()).toMatchObject({ watcherCount: 1, workspaceCount: 3 });
    watcher.stop();
  });

  it("without a boot wait, watches at once and handles every update from the start", async () => {
    const watcher = startWorkspaceWatcher(undefined, { backend: "chokidar" });
    await settle();
    expect(fakes.watch).toHaveBeenCalledTimes(1);
    expect(watcher.stats().workspaceCount).toBe(2);

    fakes.workspaceGet.mockResolvedValue({ id: "alpha", localPath: path.join(fakes.base, "alpha"), kind: "workspace" });
    fakes.listener?.({ type: "workspace.updated", workspaceId: "alpha" });
    await settle();
    expect(fakes.workspaceGet).toHaveBeenCalledWith("alpha");
    expect(watcher.stats().workspaceCount).toBe(2);
    watcher.stop();
  });

  it("stopped during the wait, it never walks", async () => {
    const boot = deferredWait();
    const watcher = startWorkspaceWatcher(undefined, { waitForBootWindow: boot.wait, backend: "chokidar" });
    await settle();

    watcher.stop();
    boot.release();
    await settle();

    expect(fakes.workspaceList).toHaveBeenCalledTimes(1);
    expect(fakes.watch).not.toHaveBeenCalled();
  });
});
