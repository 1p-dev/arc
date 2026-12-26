import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  snapshotPathForRoot,
  watchDirectory,
  type DirWatchEvent,
  type DirWatcherHandle,
} from "./native-dir-watcher.js";

/**
 * End-to-end Linux folder-semantics & snapshot-barrier suite matching the
 * Step 5 review probes (S1–S8, S10) against real `@parcel/watcher`.
 */
describe("native-dir-watcher Linux folder semantics & snapshot barrier (S1–S8, S10)", () => {
  const tempDirs: string[] = [];
  const openHandles: DirWatcherHandle[] = [];

  afterEach(async () => {
    while (openHandles.length > 0) {
      await openHandles.pop()!.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function waitFor(predicate: () => boolean, timeoutMs = 6000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) {
        return;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for expected watcher events`);
  }

  it("S1: folder moved in emits nested files and watches nested subfolders for later edits", async () => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-s1-")));
    tempDirs.push(outer);
    const root = path.join(outer, "root");
    const ext = path.join(outer, "ext", "a");
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(path.join(ext, "b", "c"), { recursive: true });
    fs.writeFileSync(path.join(ext, "f1.md"), "1");
    fs.writeFileSync(path.join(ext, "b", "f2.md"), "2");
    fs.writeFileSync(path.join(ext, "b", "c", "f3.md"), "3");

    const events: DirWatchEvent[] = [];
    const handle = watchDirectory({ root, onBatch: (batch) => events.push(...batch) });
    openHandles.push(handle);
    await handle.ready;
    expect(handle.state().backend).toBe("parcel-watcher");

    const dst = path.join(root, "a");
    fs.renameSync(ext, dst);

    await waitFor(
      () =>
        events.some((e) => e.path === path.join(dst, "f1.md") && e.type === "create") &&
        events.some((e) => e.path === path.join(dst, "b", "f2.md") && e.type === "create") &&
        events.some((e) => e.path === path.join(dst, "b", "c", "f3.md") && e.type === "create"),
    );

    // Later writes & edits inside nested moved-in subfolders must be seen live.
    const laterFile = path.join(dst, "b", "c", "later.md");
    fs.writeFileSync(laterFile, "new");
    fs.writeFileSync(path.join(dst, "b", "f2.md"), "2-edited");

    await waitFor(
      () =>
        events.some((e) => e.path === laterFile) &&
        events.some((e) => e.path === path.join(dst, "b", "f2.md") && e.type === "update"),
    );
  });

  it("S2: 20 bursts of mkdir -p g/h/deep && write f.md see all 20 files and all 20 later edits", async () => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-s2-")));
    tempDirs.push(outer);
    const root = path.join(outer, "root");
    fs.mkdirSync(root, { recursive: true });

    const events: DirWatchEvent[] = [];
    const handle = watchDirectory({ root, onBatch: (batch) => events.push(...batch) });
    openHandles.push(handle);
    await handle.ready;

    const files: string[] = [];
    for (let i = 0; i < 20; i++) {
      const deep = path.join(root, `g${i}`, "h", "deep");
      fs.mkdirSync(deep, { recursive: true });
      const f = path.join(deep, "f.md");
      fs.writeFileSync(f, `v1-${i}`);
      files.push(f);
    }

    await waitFor(() => files.every((f) => events.some((e) => e.path === f && e.type === "create")), 8000);

    // Now edit all 20 deep files and verify every single edit arrives live.
    const baselineCount = events.length;
    for (let i = 0; i < 20; i++) {
      fs.writeFileSync(files[i], `v2-${i}-updated`);
    }
    await waitFor(
      () => files.every((f) => events.slice(baselineCount).some((e) => e.path === f && e.type === "update")),
      8000,
    );
  });

  it("S3: folder rename n -> n2 emits deletes for old children, creates for new children, and watches n2/s", async () => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-s3-")));
    tempDirs.push(outer);
    const root = path.join(outer, "root");
    fs.mkdirSync(path.join(root, "n", "s"), { recursive: true });
    fs.writeFileSync(path.join(root, "n", "s", "orig.md"), "orig");

    const events: DirWatchEvent[] = [];
    const handle = watchDirectory({ root, onBatch: (batch) => events.push(...batch) });
    openHandles.push(handle);
    await handle.ready;

    fs.renameSync(path.join(root, "n"), path.join(root, "n2"));

    await waitFor(
      () =>
        events.some((e) => e.path === path.join(root, "n", "s", "orig.md") && e.type === "delete" && !e.isDirectory) &&
        events.some((e) => e.path === path.join(root, "n2", "s", "orig.md") && e.type === "create" && !e.isDirectory),
    );

    const baselineBeforeWrite = events.length;
    const laterWrite = path.join(root, "n2", "s", "after-rename.md");
    fs.writeFileSync(laterWrite, "hello");
    await waitFor(() => events.slice(baselineBeforeWrite).some((e) => e.path === laterWrite));
    // P3-7: stale kernel watch on moved subfolder must NOT emit ghost events under old `n/s/...`.
    await new Promise((r) => setTimeout(r, 200));
    expect(events.slice(baselineBeforeWrite).some((e) => e.path === path.join(root, "n", "s", "after-rename.md"))).toBe(
      false,
    );

    // P3-7: recreating a new folder `n/s/after-rename.md` and deleting `n2/s/after-rename.md`
    // must NOT emit a ghost delete for the real `n/s/after-rename.md`.
    fs.mkdirSync(path.join(root, "n", "s"), { recursive: true });
    const recreated = path.join(root, "n", "s", "after-rename.md");
    fs.writeFileSync(recreated, "real-new-file");
    await waitFor(() => events.some((e) => e.path === recreated && e.type === "create"));

    const beforeDelete = events.length;
    fs.unlinkSync(laterWrite);
    await waitFor(() => events.slice(beforeDelete).some((e) => e.path === laterWrite && e.type === "delete"));
    await new Promise((r) => setTimeout(r, 200));
    expect(events.slice(beforeDelete).some((e) => e.path === recreated && e.type === "delete")).toBe(false);
  });

  it("S4 & S8: folder moved out emits per-file deletes for all nested children so Fold removes every note", async () => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-s4-")));
    tempDirs.push(outer);
    const root = path.join(outer, "root");
    fs.mkdirSync(path.join(root, "o", "q"), { recursive: true });
    const pFile = path.join(root, "o", "p.md");
    const rFile = path.join(root, "o", "q", "r.md");
    fs.writeFileSync(pFile, "p");
    fs.writeFileSync(rFile, "r");

    const events: DirWatchEvent[] = [];
    const handle = watchDirectory({ root, onBatch: (batch) => events.push(...batch) });
    openHandles.push(handle);
    await handle.ready;

    fs.renameSync(path.join(root, "o"), path.join(outer, "moved-out"));

    await waitFor(
      () =>
        events.some((e) => e.path === pFile && e.type === "delete" && e.isDirectory === false) &&
        events.some((e) => e.path === rFile && e.type === "delete" && e.isDirectory === false),
    );
  });

  it("S5: write immediately before close() is NOT lost — restart replays it cleanly", async () => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-s5-")));
    tempDirs.push(outer);
    const root = path.join(outer, "root");
    const snapDir = path.join(outer, "snaps");
    fs.mkdirSync(root, { recursive: true });

    const boot1 = watchDirectory({
      root,
      snapshot: { dir: snapDir, refreshIntervalMs: 0 },
      onBatch: () => {},
    });
    openHandles.push(boot1);
    await boot1.ready;
    expect(fs.existsSync(snapshotPathForRoot(snapDir, root))).toBe(true);

    const lateFile = path.join(root, "written-just-before-close.md");
    fs.writeFileSync(lateFile, "must survive restart");
    // Close immediately (before parcel's 50-500ms debounce can deliver live).
    await boot1.close();

    const replayed: DirWatchEvent[] = [];
    const boot2 = watchDirectory({
      root,
      snapshot: { dir: snapDir, refreshIntervalMs: 0 },
      onBatch: (batch) => replayed.push(...batch),
    });
    openHandles.push(boot2);
    await boot2.ready;

    expect(boot2.state().catchup?.status).toBe("replayed");
    expect(replayed.some((e) => e.path === lateFile && e.type === "create")).toBe(true);
  });

  it("S6: after reindex-failed, live edits and close() never overwrite the old snapshot (D-1202)", async () => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-s6-")));
    tempDirs.push(outer);
    const root = path.join(outer, "root");
    const snapDir = path.join(outer, "snaps");
    fs.mkdirSync(root, { recursive: true });

    // Boot 1: commit baseline snapshot.
    const boot1 = watchDirectory({
      root,
      snapshot: { dir: snapDir, maxReplayEvents: 3, refreshIntervalMs: 0 },
      onBatch: () => {},
    });
    openHandles.push(boot1);
    await boot1.ready;
    await boot1.close();

    // Offline: write 6 files (> cap 3).
    const offlineFiles: string[] = [];
    for (let i = 0; i < 6; i++) {
      const f = path.join(root, `offline-${i}.md`);
      fs.writeFileSync(f, `body-${i}`);
      offlineFiles.push(f);
    }

    // Boot 2: reindex refused -> reindex-failed, commits frozen.
    const liveEvents: DirWatchEvent[] = [];
    const boot2 = watchDirectory({
      root,
      snapshot: {
        dir: snapDir,
        maxReplayEvents: 3,
        refreshIntervalMs: 0,
        retryBackoffMs: 60_000,
        onReplayCapExceeded: async () => false,
      },
      onBatch: (batch) => liveEvents.push(...batch),
    });
    openHandles.push(boot2);
    await boot2.ready;
    expect(boot2.state().catchup?.status).toBe("reindex-failed");
    expect(boot2.state().degraded).toBe(true);

    // Live edit happens while frozen, followed by explicit writeSnapshotNow() and close().
    const liveFile = path.join(root, "live-during-freeze.md");
    fs.writeFileSync(liveFile, "live");
    await waitFor(() => liveEvents.some((e) => e.path === liveFile));
    expect(await boot2.writeSnapshotNow()).toBe(false);
    await boot2.close();

    // Boot 3 (higher cap): old snapshot is STILL intact and replays all 6 offline files + live file!
    const replayed: DirWatchEvent[] = [];
    const boot3 = watchDirectory({
      root,
      snapshot: { dir: snapDir, maxReplayEvents: 50, refreshIntervalMs: 0 },
      onBatch: (batch) => replayed.push(...batch),
    });
    openHandles.push(boot3);
    await boot3.ready;

    expect(boot3.state().catchup?.status).toBe("replayed");
    for (const f of offlineFiles) {
      expect(replayed.some((e) => e.path === f)).toBe(true);
    }
    expect(replayed.some((e) => e.path === liveFile)).toBe(true);
  });

  it("S7: a snapshot older than 7 days on a quiet root still replays offline edits", async () => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-s7-")));
    tempDirs.push(outer);
    const root = path.join(outer, "root");
    const snapDir = path.join(outer, "snaps");
    fs.mkdirSync(root, { recursive: true });
    const note = path.join(root, "quiet.md");
    fs.writeFileSync(note, "v1");

    const boot1 = watchDirectory({
      root,
      snapshot: { dir: snapDir, refreshIntervalMs: 0 },
      onBatch: () => {},
    });
    openHandles.push(boot1);
    await boot1.ready;
    await boot1.close();

    // Age the snapshot mtime to 8 days ago.
    const snapFile = snapshotPathForRoot(snapDir, root);
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60_000);
    fs.utimesSync(snapFile, eightDaysAgo, eightDaysAgo);

    // Offline edit after 8 quiet days.
    fs.writeFileSync(note, "v2-after-8-days");

    const replayed: DirWatchEvent[] = [];
    const boot2 = watchDirectory({
      root,
      snapshot: { dir: snapDir, refreshIntervalMs: 0 },
      onBatch: (batch) => replayed.push(...batch),
    });
    openHandles.push(boot2);
    await boot2.ready;

    expect(boot2.state().catchup?.status).toBe("replayed");
    expect(replayed.some((e) => e.path === note && e.type === "update")).toBe(true);
  });

  it("a folder deleted and created again in one burst keeps every later write and delete", async () => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-recreated-")));
    tempDirs.push(outer);
    const root = path.join(outer, "root");
    const folder = path.join(root, "d");
    const subs = Array.from({ length: 30 }, (_, i) => path.join(folder, `e${i}`));
    for (const sub of subs) {
      fs.mkdirSync(path.join(sub, "f"), { recursive: true });
      fs.writeFileSync(path.join(sub, "f", "old.md"), "old");
    }

    const events: DirWatchEvent[] = [];
    const handle = watchDirectory({ root, onBatch: (batch) => events.push(...batch) });
    openHandles.push(handle);
    await handle.ready;
    const sawAll = (type: DirWatchEvent["type"], files: string[]) => {
      const seen = new Set(events.filter((e) => e.type === type).map((e) => e.path));
      return files.every((file) => seen.has(file));
    };

    fs.rmSync(folder, { recursive: true });
    const first = subs.map((sub) => path.join(sub, "f", "first.md"));
    for (const file of first) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "1");
    }
    await waitFor(() => sawAll("create", first), 10_000);

    // One write straight into each recreated folder, one a level deeper.
    const late = subs.flatMap((sub) => [path.join(sub, "late.md"), path.join(sub, "f", "late.md")]);
    for (const file of late) {
      fs.writeFileSync(file, "2");
    }
    await waitFor(() => sawAll("create", late), 10_000);

    fs.rmSync(folder, { recursive: true });
    await waitFor(() => sawAll("delete", [...first, ...late]), 10_000);
  }, 40_000);

  it("S10: a watch root that is itself a symlink runs natively on @parcel/watcher and keeps the symlink spelling", async () => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parcel-s10-")));
    tempDirs.push(outer);
    const physical = path.join(outer, "real-root");
    const linkRoot = path.join(outer, "symlink-root");
    fs.mkdirSync(physical, { recursive: true });
    fs.symlinkSync(physical, linkRoot);

    const events: DirWatchEvent[] = [];
    const handle = watchDirectory({ root: linkRoot, onBatch: (batch) => events.push(...batch) });
    openHandles.push(handle);
    await handle.ready;

    expect(handle.state().backend).toBe("parcel-watcher");
    expect(handle.state().degraded).toBe(false);

    fs.writeFileSync(path.join(physical, "hello.md"), "hi");
    await waitFor(() => events.some((e) => e.path === path.join(linkRoot, "hello.md")));
  });
});
