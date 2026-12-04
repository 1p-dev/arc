import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The k8s memory-system indexing gap (2026-07-03): fold's own file watcher is
// off on tenants and the Player One notifier keyed only on workspaces.foldProjectId,
// so memory writes never reached fold. The reworked notifier:
//   1. batches per BINDING (`ws:<id>` / `ms:<slug>`) and sends paths relative
//      to the PROJECT'S indexed root — fold joins them onto root_path, so the
//      old workspace-root-relative "fold/…" paths double-prefixed and every
//      subdir-corpus notification silently failed;
//   2. gained recordMemorySystemChange/Removal for memory_systems bindings;
//   3. re-queues a batch when fold reports an index job already in progress
//      (fold's job dedup DROPS the new file list in that case).

const mocks = vi.hoisted(() => ({
  notifyWs: vi.fn(),
  notifyMs: vi.fn(),
  workspaceGet: vi.fn(),
}));

vi.mock("../../runtime/src/knowledge/fold-manager.js", () => ({
  foldNotifyChanges: mocks.notifyWs,
  foldNotifyChangesForMemorySystem: mocks.notifyMs,
}));

vi.mock("../../runtime/src/workspaces/manager.js", () => ({
  workspaceGet: mocks.workspaceGet,
}));

async function makeNotifier() {
  const { createFoldChangeNotifier } = await import("../../runtime/src/events/fold-change-notifier.js");
  return createFoldChangeNotifier();
}

/** Drain the flush promise chain (send → then → …). */
async function drain(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

let notifier: Awaited<ReturnType<typeof makeNotifier>> | null = null;

beforeEach(() => {
  mocks.notifyWs.mockReset().mockResolvedValue({ job_id: "job-1", message: "queued" });
  mocks.notifyMs.mockReset().mockResolvedValue({ job_id: "job-2", message: "queued" });
  mocks.workspaceGet.mockReset().mockResolvedValue({ id: "ws-1", localPath: "/w/main", foldProjectId: "proj-1" });
});

afterEach(() => {
  notifier?.stop();
  notifier = null;
  vi.useRealTimers();
});

describe("fold change notifier", () => {
  it("sends workspace paths relative to the INDEXED root, not the workspace root", async () => {
    notifier = await makeNotifier();
    // Subdir-attached corpus: indexed root is <ws>/fold. A change at
    // <ws>/fold/engram/x.md must reach fold as "engram/x.md" — the old code
    // sent "fold/engram/x.md", which fold joined to <root>/fold/engram/x.md
    // and warn-skipped forever.
    notifier.recordChange("ws-1", "/w/main/fold", "/w/main/fold/engram/x.md", "change");
    notifier.flushAll();
    await drain();
    expect(mocks.notifyWs).toHaveBeenCalledTimes(1);
    expect(mocks.notifyWs).toHaveBeenCalledWith("ws-1", { changed: ["engram/x.md"], removed: [] });
  });

  it("batches memory-system changes separately and flushes via the memory-system resolver", async () => {
    notifier = await makeNotifier();
    const root = "/w/memory-systems/memories/kb/memory";
    notifier.recordMemorySystemChange("kb", root, `${root}/inbox/2026-07-03-note.md`);
    notifier.recordMemorySystemChange("kb", root, `${root}/concepts/a.md`);
    notifier.recordMemorySystemRemoval("kb", root, `${root}/inbox/old.md`);
    // A same-file change after a removal should not resurrect it as changed.
    notifier.recordMemorySystemRemoval("kb", root, `${root}/concepts/a.md`);
    notifier.flushAll();
    await drain();
    expect(mocks.notifyMs).toHaveBeenCalledTimes(1);
    const [slug, files] = mocks.notifyMs.mock.calls[0];
    expect(slug).toBe("kb");
    expect(files.changed).toEqual(["inbox/2026-07-03-note.md"]);
    expect(files.removed.sort()).toEqual(["concepts/a.md", "inbox/old.md"]);
    expect(mocks.notifyWs).not.toHaveBeenCalled();
  });

  it("drops paths outside the indexed root and jobs/ data", async () => {
    notifier = await makeNotifier();
    notifier.recordChange("ws-1", "/w/main", "/elsewhere/file.md", "change");
    notifier.recordChange("ws-1", "/w/main", "/w/main/jobs/2026/job.md", "change");
    notifier.flushAll();
    await drain();
    expect(mocks.notifyWs).not.toHaveBeenCalled();
  });

  it("skips a workspace flush when the fold binding is gone by flush time", async () => {
    notifier = await makeNotifier();
    mocks.workspaceGet.mockResolvedValue({ id: "ws-1", localPath: "/w/main", foldProjectId: null });
    notifier.recordChange("ws-1", "/w/main", "/w/main/a.md", "change");
    notifier.flushAll();
    await drain();
    expect(mocks.notifyWs).not.toHaveBeenCalled();
  });

  it("re-queues the batch when fold reports an index job already in progress", async () => {
    vi.useFakeTimers();
    notifier = await makeNotifier();
    const root = "/w/memory-systems/memories/kb/memory";
    mocks.notifyMs.mockResolvedValueOnce({ job_id: "existing", message: "Index already in progress for kb (job existing)" });

    notifier.recordMemorySystemChange("kb", root, `${root}/inbox/a.md`);
    notifier.flushAll();
    await drain();
    expect(mocks.notifyMs).toHaveBeenCalledTimes(1);
    // Batch went back on the retry timer, not lost.
    expect(notifier.stats().totalPendingFiles).toBe(0);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(notifier.stats().totalPendingFiles).toBe(1);

    notifier.flushAll();
    await drain();
    expect(mocks.notifyMs).toHaveBeenCalledTimes(2);
    expect(mocks.notifyMs.mock.calls[1]).toEqual(["kb", { changed: ["inbox/a.md"], removed: [] }]);
  });

  it("watch-ignore filter is scoped BELOW the root — a dot-dir in the root's own path must not kill the watcher", async () => {
    // Live incident (tenant-1a2b3c4e, 2026-07-04): the standard workspace base is
    // ~/.1p/workspaces; testing the dot-regex against ABSOLUTE paths
    // matched "/.1p/" and chokidar ignored the root itself — zero dirs
    // watched on every standard install since the chokidar switch.
    const { makeWatchIgnoreFilter } = await import("../../runtime/src/events/workspace-watcher.js");
    const root = "/home/node/.1p/workspaces";
    const ignore = makeWatchIgnoreFilter(root);
    expect(ignore(root)).toBe(false); // the root itself
    expect(ignore(`${root}/main-mem`)).toBe(false);
    expect(ignore(`${root}/main-mem/memory/inbox/x.md`)).toBe(false);
    expect(ignore(`${root}/main/.git/objects/aa`)).toBe(true);
    expect(ignore(`${root}/main/.1p/workspace-state.json`)).toBe(true);
    expect(ignore(`${root}/main/node_modules/pkg/index.js`)).toBe(true);
    expect(ignore(`${root}/main/repo/node_modules`)).toBe(true);
    expect(ignore(`${root}/main/captures/ce2e903c9473c5d8d60cf77de972b8db.json`)).toBe(true);
    expect(ignore(`${root}/main/captures/customer-research.json`)).toBe(false);
    expect(ignore(`${root}/.trash/memory-systems/x`)).toBe(true); // top-level dot entry
  });

  it("flushes at the file-count threshold without waiting for timers", async () => {
    notifier = await makeNotifier();
    const root = "/w/memory-systems/memories/big/memory";
    for (let i = 0; i < 50; i++) {
      notifier.recordMemorySystemChange("big", root, `${root}/inbox/f${i}.md`);
    }
    await drain();
    expect(mocks.notifyMs).toHaveBeenCalledTimes(1);
    expect(mocks.notifyMs.mock.calls[0][1].changed).toHaveLength(50);
  });

  it("uses precomputedRelativePath without calling fs.realpathSync on symlinked roots", async () => {
    const fs = (await import("node:fs")).default;
    const realpathSpy = vi.spyOn(fs, "realpathSync");
    try {
      notifier = await makeNotifier();
      const symlinkRoot = "/home/user/.openclaw/workspaces/memory-systems/memories/kb/memory";
      const realFile = "/home/user/.1p/workspaces/memory-systems/memories/kb/memory/inbox/deleted.md";
      notifier.recordMemorySystemRemoval("kb", symlinkRoot, realFile, "inbox/deleted.md");
      notifier.recordChange("ws-1", "/home/user/.openclaw/workspaces/main/fold", "/home/user/.1p/workspaces/main/fold/doc.md", "change", "doc.md");
      expect(realpathSpy).toHaveBeenCalledTimes(0);

      notifier.flushAll();
      await drain();
      expect(mocks.notifyMs).toHaveBeenCalledWith("kb", { changed: [], removed: ["inbox/deleted.md"] });
      expect(mocks.notifyWs).toHaveBeenCalledWith("ws-1", { changed: ["doc.md"], removed: [] });
    } finally {
      realpathSpy.mockRestore();
    }
  });
});
