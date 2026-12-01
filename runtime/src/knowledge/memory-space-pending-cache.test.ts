import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { descriptorWalkAvailable } from "./memory-space-descriptor-walk.js";
import {
  memorySpacePendingCacheCounters,
  resetMemorySpacePendingCacheCountersForTests,
  resetMemorySpacePendingCacheForTests,
} from "./memory-space-pending-cache.js";
import { memorySystemPendingWork } from "./memory-space-pending-work.js";
import type { MemorySystemRow } from "./memory-systems.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function ageTree(root: string, ageMs = 10_000): Promise<void> {
  const past = (Date.now() - ageMs) / 1000;
  const entries = await fs.readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      await ageTree(full, ageMs);
    } else if (entry.isFile()) {
      await fs.utimes(full, past, past);
    }
  }
  await fs.utimes(root, past, past);
}

async function createOrganizedSpace(root: string, folderCount = 5, filesPerFolder = 20): Promise<MemorySystemRow> {
  await fs.mkdir(path.join(root, "system"), { recursive: true });
  await fs.mkdir(path.join(root, "memory", "inbox"), { recursive: true });
  await fs.writeFile(path.join(root, "READ.md"), "# Read\n");
  await fs.writeFile(path.join(root, "WRITE.md"), "# Write\n");
  await fs.writeFile(
    path.join(root, "system", "settings.json"),
    JSON.stringify({
      zones: [{ path: "user", policy: "organize-once" }],
    }),
  );

  const manifest: string[] = [];
  for (let d = 0; d < folderCount; d += 1) {
    const dir = path.join(root, "memory", "user", `bucket-${d}`);
    await fs.mkdir(dir, { recursive: true });
    for (let f = 0; f < filesPerFolder; f += 1) {
      await fs.writeFile(path.join(dir, `note-${f}.md`), `note ${d}-${f}\n`);
      manifest.push(`user/bucket-${d}/note-${f}.md`);
    }
  }
  await fs.writeFile(path.join(root, "memory", "user", ".organized.json"), JSON.stringify(manifest));
  await ageTree(root);

  return {
    id: "space-cache-test",
    slug: "space-cache-test",
    title: "Space Cache Test",
    system_root: root,
    workspace_id: "ws-cache-test",
    fold_project: "space-cache-test",
    fold_project_id: null,
    fold_endpoint_url: null,
    is_legacy_engram: 0,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  } as unknown as MemorySystemRow;
}

afterEach(async () => {
  resetMemorySpacePendingCacheForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe.runIf(descriptorWalkAvailable())("memorySystemPendingWork descriptor-validated cache", () => {
  it("skips inbox listings, zone listings, manifest parses and contract reads when nothing changed", async () => {
    const root = await makeTempDir("engram-pending-cache-");
    const row = await createOrganizedSpace(root, 6, 25);

    // Cold scan populates caches.
    resetMemorySpacePendingCacheForTests();
    const cold = await memorySystemPendingWork(row);
    expect(cold.hasWork).toBe(false);
    expect(memorySpacePendingCacheCounters.inboxListings).toBe(1);
    expect(memorySpacePendingCacheCounters.zoneDirListings).toBe(7); // root + 6 buckets
    expect(memorySpacePendingCacheCounters.manifestReads).toBe(1);
    expect(memorySpacePendingCacheCounters.safeFileReads).toBeGreaterThanOrEqual(3);

    // Warm scan: zero listings, zero manifest reads, zero contract reads.
    resetMemorySpacePendingCacheCountersForTests();
    const warm = await memorySystemPendingWork(row);
    expect(warm.hasWork).toBe(false);
    expect(memorySpacePendingCacheCounters.inboxListings).toBe(0);
    expect(memorySpacePendingCacheCounters.inboxCacheHits).toBe(1);
    expect(memorySpacePendingCacheCounters.zoneDirListings).toBe(0);
    expect(memorySpacePendingCacheCounters.zoneDirCacheHits).toBe(7);
    expect(memorySpacePendingCacheCounters.manifestReads).toBe(0);
    expect(memorySpacePendingCacheCounters.manifestCacheHits).toBe(1);
    expect(memorySpacePendingCacheCounters.safeFileReads).toBe(0);
    expect(memorySpacePendingCacheCounters.safeFileCacheHits).toBeGreaterThanOrEqual(3);
  });

  it("re-lists only the mutated zone subfolder and catches inbox and manifest updates immediately", async () => {
    const root = await makeTempDir("engram-pending-delta-");
    const row = await createOrganizedSpace(root, 5, 10);

    await memorySystemPendingWork(row);

    // Drop one new file into bucket-2 only.
    const targetBucket = path.join(root, "memory", "user", "bucket-2");
    await fs.writeFile(path.join(targetBucket, "fresh.md"), "new note\n");

    resetMemorySpacePendingCacheCountersForTests();
    const afterDrop = await memorySystemPendingWork(row);
    expect(afterDrop.hasWork).toBe(true);
    expect(afterDrop.organizeOnce).toEqual([{ zone: "user", newFiles: ["user/bucket-2/fresh.md"] }]);
    expect(memorySpacePendingCacheCounters.zoneDirListings).toBe(1);
    expect(memorySpacePendingCacheCounters.zoneDirCacheHits).toBe(5);
    expect(memorySpacePendingCacheCounters.manifestReads).toBe(0);

    // Update .organized.json to mark fresh.md as handled.
    const manifestPath = path.join(root, "memory", "user", ".organized.json");
    const existing = JSON.parse(await fs.readFile(manifestPath, "utf8")) as string[];
    existing.push("user/bucket-2/fresh.md");
    await fs.writeFile(manifestPath, JSON.stringify(existing));

    resetMemorySpacePendingCacheCountersForTests();
    const afterManifest = await memorySystemPendingWork(row);
    expect(afterManifest.hasWork).toBe(false);
    expect(memorySpacePendingCacheCounters.manifestReads).toBe(1);

    // Drop a file into the previously-empty inbox.
    await fs.writeFile(path.join(root, "memory", "inbox", "drop.md"), "hello\n");
    resetMemorySpacePendingCacheCountersForTests();
    const afterInbox = await memorySystemPendingWork(row);
    expect(afterInbox.hasWork).toBe(true);
    expect(afterInbox.inboxFiles).toBe(1);
    expect(memorySpacePendingCacheCounters.inboxListings).toBe(1);
  });

  it("still refuses hostile symlink swaps on cached zone folders and bypasses cache for admitted keys", async () => {
    const root = await makeTempDir("engram-pending-hostile-");
    const outside = await makeTempDir("engram-pending-outside-");
    const row = await createOrganizedSpace(root, 3, 5);

    await memorySystemPendingWork(row);

    // Passing admittedPendingKeys must bypass cache and list live.
    resetMemorySpacePendingCacheCountersForTests();
    await memorySystemPendingWork(row, [], { admittedPendingKeys: ["inbox:anything.md"] });
    expect(memorySpacePendingCacheCounters.inboxListings).toBe(1);
    expect(memorySpacePendingCacheCounters.inboxCacheHits).toBe(0);

    // Swap a cached zone subfolder with a symlink to outside -> refused immediately.
    const victim = path.join(root, "memory", "user", "bucket-1");
    await fs.rm(victim, { recursive: true, force: true });
    await fs.symlink(outside, victim);

    await expect(memorySystemPendingWork(row)).rejects.toThrow("engram_pending_zone_entry_unsafe:user/bucket-1");
  });
});
