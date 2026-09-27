import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The workspace watcher's first watch waits for the boot.
 *
 * A chokidar watch walks its whole tree on the main thread before it watches
 * anything, and over the workspace base that is every file of every
 * workspace. Started at the plugin load, the walk ran through the whole boot:
 * on ai.host.example.com the boot CPU profiler's whole-window line put chokidar and
 * readdirp frames at the top of every boot from 0.3.258 to 0.3.266, competing
 * with the boot steps the readiness marker waits for (#878). These cases pin
 * that nothing is listed or walked until the wait resolves, that an update in
 * the meantime starts nothing, and that a stop in the meantime wins.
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
  it("lists nothing and walks nothing until the boot has passed, then watches the base once", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const boot = deferredWait();
    const watcher = startWorkspaceWatcher(logger as never, { waitForBootWindow: boot.wait });
    await settle();

    expect(fakes.workspaceList).not.toHaveBeenCalled();
    expect(fakes.watch).not.toHaveBeenCalled();

    boot.release();
    await settle();

    expect(fakes.workspaceList).toHaveBeenCalledTimes(1);
    expect(fakes.watch).toHaveBeenCalledTimes(1);
    expect(fakes.watch.mock.calls[0]?.[0]).toBe(path.resolve(fakes.base));
    expect(watcher.stats()).toMatchObject({ watcherCount: 1, workspaceCount: 2 });
    expect(logger.info).toHaveBeenCalledWith(
      "[workspace-watcher] started: 1 watchers covering 2 workspaces after the boot (waited 41000ms, ready)",
    );
    watcher.stop();
  });

  it("starts nothing for a workspace update during the wait; the list read after it covers the workspace", async () => {
    const boot = deferredWait();
    const watcher = startWorkspaceWatcher(undefined, { waitForBootWindow: boot.wait });
    await settle();

    fakes.listener?.({ type: "workspace.updated", workspaceId: "alpha" });
    await settle();
    expect(fakes.workspaceGet).not.toHaveBeenCalled();
    expect(fakes.watch).not.toHaveBeenCalled();

    boot.release();
    await settle();
    expect(fakes.watch).toHaveBeenCalledTimes(1);
    expect(watcher.stats().workspaceCount).toBe(2);

    // After the first watch an update is handled as before (the control).
    fakes.workspaceGet.mockResolvedValue({ id: "alpha", localPath: path.join(fakes.base, "alpha"), kind: "workspace" });
    fakes.listener?.({ type: "workspace.updated", workspaceId: "alpha" });
    await settle();
    expect(fakes.workspaceGet).toHaveBeenCalledWith("alpha");
    watcher.stop();
  });

  it("stopped during the wait, it never lists or watches", async () => {
    const boot = deferredWait();
    const watcher = startWorkspaceWatcher(undefined, { waitForBootWindow: boot.wait });
    await settle();

    watcher.stop();
    boot.release();
    await settle();

    expect(fakes.workspaceList).not.toHaveBeenCalled();
    expect(fakes.watch).not.toHaveBeenCalled();
  });
});
