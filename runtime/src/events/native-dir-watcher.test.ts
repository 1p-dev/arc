import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  watchDirectory,
  type DirWatchEvent,
  type DirWatcherHandle,
  type ParcelWatcherEvent,
  type ParcelWatcherModule,
} from "./native-dir-watcher.js";

const openHandles: DirWatcherHandle[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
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
});
