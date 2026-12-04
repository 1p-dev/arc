import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTempHomeEnv, type TempHomeEnv } from "../test-utils/temp-home.js";

describe("media store cleanup cache and flat-path rollback safety", () => {
  let store: typeof import("./store.js");
  let tempHome: TempHomeEnv;

  beforeAll(async () => {
    tempHome = await createTempHomeEnv("player-one-media-cache-");
    store = await import("./store.js");
  });

  afterAll(async () => {
    await tempHome.restore().catch(() => {});
  });

  beforeEach(async () => {
    store.resetMediaCleanupCacheForTests();
    const mediaDir = await store.ensureMediaDir();
    await fs.rm(mediaDir, { recursive: true, force: true });
    await store.ensureMediaDir();
  });

  async function ageTree(dir: string, ageMs: number): Promise<void> {
    const past = (Date.now() - ageMs) / 1000;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await ageTree(full, ageMs);
      } else if (entry.isFile()) {
        await fs.utimes(full, past, past);
      }
    }
    await fs.utimes(dir, past, past);
  }

  it("keeps files flat in media/inbound (rollback-safe) and skips unchanged unexpired directories", async () => {
    const mediaDir = await store.ensureMediaDir();
    const inboundDir = path.join(mediaDir, "inbound");
    const savedPaths: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      const saved = await store.saveMediaBuffer(Buffer.from(`payload-${i}`), "text/plain", "inbound");
      expect(path.dirname(saved.path)).toBe(inboundDir);
      savedPaths.push(saved.path);
    }
    await ageTree(mediaDir, 10_000);

    // Cold pass seeds the cache (2 dir listings: mediaDir + inbound, 40+ file stats).
    store.resetMediaCleanupCacheForTests();
    await store.cleanOldMedia(60 * 60_000, { recursive: true, pruneEmptyDirs: true });
    expect(store.mediaCleanupCounters.dirListings).toBe(2);
    expect(store.mediaCleanupCounters.fileStats).toBeGreaterThanOrEqual(40);

    // Warm pass with nothing expired -> 0 dirListings, 0 fileStats, 2 cache hits.
    store.mediaCleanupCounters.dirListings = 0;
    store.mediaCleanupCounters.dirCacheHits = 0;
    store.mediaCleanupCounters.fileStats = 0;
    await store.cleanOldMedia(60 * 60_000, { recursive: true, pruneEmptyDirs: true });
    expect(store.mediaCleanupCounters.dirListings).toBe(0);
    expect(store.mediaCleanupCounters.dirCacheHits).toBe(2);
    expect(store.mediaCleanupCounters.fileStats).toBe(0);

    // Backdate only 2 files + re-seed so only those 2 files expire on a 30s TTL.
    const oldMs = Date.now() - 45_000;
    await fs.utimes(savedPaths[0], oldMs / 1000, oldMs / 1000);
    await fs.utimes(savedPaths[1], oldMs / 1000, oldMs / 1000);
    store.resetMediaCleanupCacheForTests();
    // Seed with 60m TTL so all 40 files stay, with 2 files aged 45s and 38 files aged 10s.
    await store.cleanOldMedia(60 * 60_000, { recursive: true, pruneEmptyDirs: true });

    // Now run cleanup with 30s TTL: 0 dirListings and only 2 fileStats (only the 2 expired files!).
    store.mediaCleanupCounters.dirListings = 0;
    store.mediaCleanupCounters.dirCacheHits = 0;
    store.mediaCleanupCounters.fileStats = 0;
    await store.cleanOldMedia(30_000, { recursive: true, pruneEmptyDirs: true });
    expect(store.mediaCleanupCounters.dirListings).toBe(0);
    expect(store.mediaCleanupCounters.fileStats).toBe(2);
    await expect(fs.stat(savedPaths[0])).rejects.toThrow();
    await expect(fs.stat(savedPaths[1])).rejects.toThrow();
    expect((await fs.stat(savedPaths[2])).isFile()).toBe(true);
  });

  it("invalidates immediately when an external file appears in a cached directory", async () => {
    const mediaDir = await store.ensureMediaDir();
    const inboundDir = path.join(mediaDir, "inbound");
    await store.saveMediaBuffer(Buffer.from("initial"), "text/plain", "inbound");
    await ageTree(mediaDir, 10_000);

    store.resetMediaCleanupCacheForTests();
    await store.cleanOldMedia(60 * 60_000, { recursive: true, pruneEmptyDirs: true });

    // External file written directly to disk and aged past TTL.
    const externalFile = path.join(inboundDir, "external-old.txt");
    await fs.writeFile(externalFile, "external");
    const oldMs = Date.now() - 120_000;
    await fs.utimes(externalFile, oldMs / 1000, oldMs / 1000);

    store.mediaCleanupCounters.dirListings = 0;
    await store.cleanOldMedia(60_000, { recursive: true, pruneEmptyDirs: true });
    expect(store.mediaCleanupCounters.dirListings).toBeGreaterThanOrEqual(1);
    await expect(fs.stat(externalFile)).rejects.toThrow();
  });
});
