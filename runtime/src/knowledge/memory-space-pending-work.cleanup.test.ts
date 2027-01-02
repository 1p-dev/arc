import * as fsSync from "node:fs";
import type * as FsPromises from "node:fs/promises";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY } from "../memory-spaces/provider.js";
import { memorySystemPendingWork, pendingWorkSnapshot } from "./memory-space-pending-work.js";
import {
  ensureNewMemorySpaceDirectories,
  newMemorySpaceReadContract,
  newMemorySpaceRecallIndex,
  newMemorySpaceSummary,
  newMemorySpaceWriteContract,
  newMemorySpaceZones,
} from "./memory-system-scaffold.js";
import type { MemorySystemRow } from "./memory-systems.js";

const opendirHook = vi.hoisted(() => ({
  onOpenDir: undefined as ((resolvedDir: string) => void) | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  const { readlinkSync } = await vi.importActual<typeof fsSync>("node:fs");
  const resolveDirName = (target: string): string => {
    const match = /^\/proc\/self\/fd\/(\d+)(\/.*)?$/.exec(target);
    return match ? `${readlinkSync(`/proc/self/fd/${match[1]}`)}${match[2] ?? ""}` : target;
  };
  const opendir = (async (...args: Parameters<typeof actual.opendir>) => {
    opendirHook.onOpenDir?.(resolveDirName(String(args[0])));
    return await actual.opendir(...args);
  }) as typeof actual.opendir;
  return { ...actual, opendir };
});

const tempDirs: string[] = [];
const lockedDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(fsSync.realpathSync(os.tmpdir()), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createScaffoldSpace(root: string, options: { withMarker?: boolean } = {}): Promise<MemorySystemRow> {
  await ensureNewMemorySpaceDirectories(root);
  await fs.writeFile(path.join(root, "README.md"), "# Space\n");
  await fs.writeFile(path.join(root, "SUMMARY.md"), newMemorySpaceSummary("Test space"));
  await fs.writeFile(path.join(root, "RECALL.md"), newMemorySpaceRecallIndex());
  await fs.writeFile(path.join(root, "READ.md"), newMemorySpaceReadContract("Test space"));
  await fs.writeFile(
    path.join(root, "WRITE.md"),
    options.withMarker === false ? "# Writing to this Memory Space\n" : newMemorySpaceWriteContract(),
  );
  await fs.writeFile(path.join(root, "system", "access.json"), JSON.stringify({ audience: "internal", owners: [] }));
  await fs.writeFile(
    path.join(root, "system", "settings.json"),
    JSON.stringify({
      sleep: { threshold_files: 15, threshold_minutes: 2880, enabled: true },
      memory_write_skill: null,
      zones: newMemorySpaceZones(),
      space_kind: "agent",
      owner_agent_id: "main",
    }),
  );
  return {
    memory_id: "space-test",
    slug: "space-test",
    system_root: root,
    workspace_path: null,
    is_legacy_engram: false,
  } as unknown as MemorySystemRow;
}

afterEach(async () => {
  opendirHook.onOpenDir = undefined;
  while (lockedDirs.length > 0) {
    const dir = lockedDirs.pop();
    if (dir) {
      await fs.chmod(dir, 0o755).catch(() => {});
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("memorySystemPendingWork initial cleanup content detection", () => {
  it("reports cleanupHasContent false on an empty starter scaffold while keeping cleanup pending", async () => {
    const root = await makeTempDir("engram-cleanup-empty-");
    const row = await createScaffoldSpace(root);

    const pending = await memorySystemPendingWork(row);
    expect(pending.cleanupDue).toBe(true);
    expect(pending.hasWork).toBe(true);
    expect(pending.cleanupHasContent).toBe(false);
    expect(pendingWorkSnapshot(pending)).toEqual([MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY]);
  });

  it("ignores excluded nested spaces while counting inbox files as cleanup content", async () => {
    const root = await makeTempDir("engram-cleanup-nested-");
    const row = await createScaffoldSpace(root);
    await fs.mkdir(path.join(root, "memories", "nested"), { recursive: true });
    await fs.writeFile(path.join(root, "memories", "nested", "existing.md"), "child space file\n");

    const nestedOnly = await memorySystemPendingWork(row, ["memories/nested"]);
    expect(nestedOnly.inboxFiles).toBe(0);
    expect(nestedOnly.cleanupDue).toBe(true);
    expect(nestedOnly.cleanupHasContent).toBe(false);

    await fs.writeFile(path.join(root, "memory", "inbox", "note.md"), "intake note\n");
    const withInbox = await memorySystemPendingWork(row, ["memories/nested"]);
    expect(withInbox.inboxFiles).toBe(1);
    expect(withInbox.cleanupDue).toBe(true);
    expect(withInbox.cleanupHasContent).toBe(true);
    expect(pendingWorkSnapshot(withInbox)).toEqual([MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY, "inbox:note.md"]);
  });

  it("reports cleanupHasContent true when files exist outside inbox at root, memory/, or memory/library/", async () => {
    for (const relPath of ["existing.md", "memory/notes.md", "memory/library/reference.md"]) {
      const root = await makeTempDir("engram-cleanup-filled-");
      const row = await createScaffoldSpace(root);
      const target = path.join(root, ...relPath.split("/"));
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, "pre-existing note\n");

      const pending = await memorySystemPendingWork(row);
      expect(pending.cleanupDue).toBe(true);
      expect(pending.cleanupHasContent).toBe(true);
    }
  });

  it("stops after 256 inspected entries and treats a folder with many empty subfolders as filled", async () => {
    const root = await makeTempDir("engram-cleanup-bound-");
    const row = await createScaffoldSpace(root);
    for (let index = 0; index < 270; index += 1) {
      await fs.mkdir(path.join(root, "memory", "library", `empty-${index}`), { recursive: true });
    }
    const openedDirs: string[] = [];
    opendirHook.onOpenDir = (dir) => {
      openedDirs.push(dir);
    };

    const pending = await memorySystemPendingWork(row);
    expect(pending.cleanupDue).toBe(true);
    expect(pending.cleanupHasContent).toBe(true);
    // Stops before descending into any of the 270 empty subfolders.
    expect(openedDirs.some((dir) => dir.includes("empty-"))).toBe(false);
  });

  it("treats the space as filled when the cleanup walk fails, and rethrows aborts fired during the walk", async () => {
    // Cut off by the walk's depth limit on nested empty folders.
    const deepRoot = await makeTempDir("engram-cleanup-depth-");
    const deepRow = await createScaffoldSpace(deepRoot);
    await fs.mkdir(path.join(deepRoot, "memory", "library", ...Array.from({ length: 130 }, () => "d")), {
      recursive: true,
    });
    const deepPending = await memorySystemPendingWork(deepRow);
    expect(deepPending.cleanupDue).toBe(true);
    expect(deepPending.cleanupHasContent).toBe(true);

    // Fails on an unsafe symlink entry inside the Space.
    const symlinkRoot = await makeTempDir("engram-cleanup-symlink-");
    const outside = await makeTempDir("engram-cleanup-outside-");
    const symlinkRow = await createScaffoldSpace(symlinkRoot);
    await fs.symlink(outside, path.join(symlinkRoot, "memory", "linked"));
    const symlinkPending = await memorySystemPendingWork(symlinkRow);
    expect(symlinkPending.cleanupDue).toBe(true);
    expect(symlinkPending.cleanupHasContent).toBe(true);

    // Fails on an unreadable directory inside the Space.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const unreadableRoot = await makeTempDir("engram-cleanup-unreadable-");
      const unreadableRow = await createScaffoldSpace(unreadableRoot);
      const blocked = path.join(unreadableRoot, "memory", "library", "locked");
      await fs.mkdir(blocked, { recursive: true });
      await fs.chmod(blocked, 0o000);
      lockedDirs.push(blocked);

      const unreadablePending = await memorySystemPendingWork(unreadableRow);
      expect(unreadablePending.cleanupDue).toBe(true);
      expect(unreadablePending.cleanupHasContent).toBe(true);
    }

    // Abort triggered during the cleanup walk itself must propagate rather than being swallowed.
    const abortRoot = await makeTempDir("engram-cleanup-mid-abort-");
    const abortRow = await createScaffoldSpace(abortRoot);
    await fs.mkdir(path.join(abortRoot, "memory", "library", "sub"), { recursive: true });
    const controller = new AbortController();
    let abortedDuringWalk = false;
    const libraryDir = path.join(abortRoot, "memory", "library");
    opendirHook.onOpenDir = (dir) => {
      if (dir === libraryDir) {
        abortedDuringWalk = true;
        controller.abort(new Error("cleanup_mid_walk_abort"));
      }
    };

    await expect(memorySystemPendingWork(abortRow, [], { signal: controller.signal })).rejects.toThrow(
      "cleanup_mid_walk_abort",
    );
    expect(abortedDuringWalk).toBe(true);
  });

  it("omits cleanupHasContent when the cleanup marker is already gone", async () => {
    const root = await makeTempDir("engram-cleanup-done-");
    const row = await createScaffoldSpace(root, { withMarker: false });

    const pending = await memorySystemPendingWork(row);
    expect(pending.cleanupDue).toBe(false);
    expect(pending.cleanupHasContent).toBeUndefined();
  });
});
