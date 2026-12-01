import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { prepareChatTrashAbsenceCheck, type ChatTrashProofSnapshotV1 } from "../gateway/chat-trash-proof.js";
import {
  PASSTHROUGH_REAPER_BOUNDS,
  passthroughReaperLeftoverScanCounters,
  passthroughReaperQuarantineScanCounters,
  reapPassthroughSessionsOnce,
  resetPassthroughReaperQuarantineCacheForTests,
  type PassthroughReaperDependencies,
} from "./passthrough-reaper.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const silentLog = {
  info: () => {},
  warn: () => {},
};

afterEach(() => {
  resetPassthroughReaperQuarantineCacheForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("passthrough-reaper quarantine manifest index (rollback-safe in-place)", () => {
  it("lists the sessions folder once to seed, keeps quarantines in place, and skips readdir on later passes", async () => {
    const dir = makeTempDir("reaper-qcache-");
    const storePath = path.join(dir, "sessions.json");
    let now = Date.UTC(2026, 11, 1, 10, 0, 0);
    const expiredAt = now - 8 * 24 * 60 * 60 * 1000;

    // Seed 40 unrelated session files in the sessions directory.
    for (let i = 0; i < 40; i += 1) {
      fs.writeFileSync(path.join(dir, `00000000-0000-4000-8000-${String(i).padStart(12, "0")}.jsonl`), "{}\n");
    }

    const sessionId = "44444444-4444-4444-8444-444444444444";
    const sessionKey = "agent:passthrough:cache-test";
    const livePath = path.join(dir, `${sessionId}.jsonl`);
    fs.writeFileSync(
      livePath,
      `${JSON.stringify({ type: "session", id: sessionId, timestamp: new Date(expiredAt).toISOString() })}\n`,
    );
    fs.utimesSync(livePath, expiredAt / 1000, expiredAt / 1000);

    const storeRows = new Map<string, { sessionId: string; updatedAt: number; sessionFile: string }>([
      [sessionKey, { sessionId, updatedAt: expiredAt, sessionFile: livePath }],
    ]);
    const deletedMetadata = new Set<string>();

    const stat = fs.lstatSync(livePath);
    const proof: ChatTrashProofSnapshotV1 = {
      version: 1,
      capturedAt: new Date(now).toISOString(),
      sessionKey,
      agentId: "passthrough",
      currentSessionId: sessionId,
      parent: null,
      lineageStatus: "complete",
      generationIds: [sessionId],
      generations: [
        {
          sessionId,
          candidatePaths: [livePath],
          headerTimestamp: new Date(expiredAt).toISOString(),
          headerTimestampMs: expiredAt,
          variants: [
            {
              path: livePath,
              kind: "live",
              archiveTimestampMs: null,
              size: stat.size,
              mtimeMs: stat.mtimeMs,
              header: {
                id: sessionId,
                timestamp: new Date(expiredAt).toISOString(),
                timestampMs: expiredAt,
                parentSession: null,
              },
            },
          ],
        },
      ],
      missing: [],
      probeErrors: [],
      issues: [],
    };

    let listCalls = 0;
    const listDirectory = async (directory: string) => {
      listCalls += 1;
      return await fsp.readdir(directory);
    };

    const deps: Partial<PassthroughReaperDependencies> = {
      now: () => now,
      resolvePassthroughStorePath: () => storePath,
      listDirectory,
      listStoreRows: (_storePath, offset, limit) => {
        const rows = [...storeRows.entries()]
          .slice(offset, offset + limit)
          .map(([key, entry]) => ({ sessionKey: key, entry: entry as never }));
        return { rows, corruptRows: [], scanned: rows.length };
      },
      readStoreEntry: (_storePath, key) => {
        const entry = storeRows.get(key);
        return entry ? { state: "found", entry: entry as never } : { state: "missing" };
      },
      deleteStoreEntry: async (_storePath, key) => {
        if (!storeRows.has(key)) {
          return "missing";
        }
        storeRows.delete(key);
        return "deleted";
      },
      deleteCorruptStoreEntry: async () => "missing",
      restoreStoreEntryIfAbsent: async (_storePath, key, entry) => {
        if (!storeRows.has(key)) {
          storeRows.set(key, entry as unknown as { sessionId: string; updatedAt: number; sessionFile: string });
        }
        return storeRows.has(key);
      },
      listExpiredCatalogueRows: () => [],
      listCatalogueRowsPastCutoff: () => [],
      captureMetadataIdentity: (key) => {
        if (deletedMetadata.has(key)) {
          return { catalogue: null, trash: null, childCount: 0, personInvolved: false };
        }
        const entry = storeRows.get(key);
        if (!entry) {
          return { catalogue: null, trash: null, childCount: 0, personInvolved: false };
        }
        return {
          catalogue: {
            sessionId: entry.sessionId,
            agentId: "passthrough",
            updatedAt: new Date(expiredAt).toISOString(),
            deletedAt: null,
          },
          trash: null,
          childCount: 0,
          personInvolved: false,
        };
      },
      deleteMetadataExact: (key) => {
        deletedMetadata.add(key);
        return { catalogueDeleted: true, trashDeleted: false };
      },
      prepareProofCapture: async () => {},
      captureProof: () => proof,
      prepareAbsenceCheck: () => prepareChatTrashAbsenceCheck([]),
      verifyAbsence: (snapshot) => {
        const remainingPaths = snapshot.generations
          .flatMap((generation) => generation.variants.map((variant) => variant.path))
          .filter((filePath) => fs.existsSync(filePath));
        return {
          ok: remainingPaths.length === 0,
          capturedGenerationsAbsent: remainingPaths.length === 0,
          completeHistoryAbsent: remainingPaths.length === 0,
          lineageStatus: snapshot.lineageStatus,
          generationIds: snapshot.generationIds,
          remainingPaths,
          missing: [],
          probeErrors: [],
        };
      },
      dropHistoryIndexes: (snapshot) => ({
        ok: true,
        droppedSessionIds: [...snapshot.generationIds],
        failures: [],
      }),
    };

    // Pass 1: seeds index with 1 listDirectory call and quarantines the expired session IN PLACE.
    resetPassthroughReaperQuarantineCacheForTests();
    const first = await reapPassthroughSessionsOnce(silentLog, deps);
    expect(first.removed).toBe(1);
    expect(listCalls).toBe(1);
    expect(passthroughReaperQuarantineScanCounters.dirListings).toBe(1);

    // Rollback contract: quarantine + manifest live directly in `dir`, visible to older builds.
    const filesAfterQuarantine = fs.readdirSync(dir);
    expect(
      filesAfterQuarantine.some((name) => name.startsWith(".passthrough-reaper-") && name.endsWith(".quarantine")),
    ).toBe(true);
    expect(
      filesAfterQuarantine.some((name) => name.startsWith(".passthrough-reaper-") && name.endsWith(".quarantine.json")),
    ).toBe(true);

    // Pass 2 (+10 min, still inside grace): 0 listDirectory calls!
    now += 10 * 60 * 1000;
    await reapPassthroughSessionsOnce(silentLog, deps);
    expect(listCalls).toBe(1);
    expect(passthroughReaperQuarantineScanCounters.cacheHits).toBe(1);

    // Pass 3 (+3 hours, mature): drains quarantine with 0 listDirectory calls!
    now += 3 * 60 * 60 * 1000;
    await reapPassthroughSessionsOnce(silentLog, deps);
    expect(listCalls).toBe(1);
    expect(passthroughReaperQuarantineScanCounters.cacheHits).toBe(2);
    expect(fs.readdirSync(dir).some((name) => name.startsWith(".passthrough-reaper-"))).toBe(false);

    // Pass 4 (+10 min, steady state): still 0 listDirectory calls!
    now += 10 * 60 * 1000;
    await reapPassthroughSessionsOnce(silentLog, deps);
    expect(listCalls).toBe(1);
    expect(passthroughReaperQuarantineScanCounters.cacheHits).toBe(3);
  });

  it("caches unchanged leftover listings and skips known-young transcripts until their 7-day threshold", async () => {
    const dir = makeTempDir("reaper-lcache-");
    const storePath = path.join(dir, "sessions.json");
    const realNow = Date.now();
    const pastSec = (realNow - 30_000) / 1000;

    // Seed 20 valid orphan-shaped transcripts.
    const orphanIds: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const id = `55555555-5555-4555-8555-${String(i).padStart(12, "0")}`;
      orphanIds.push(id);
      const filePath = path.join(dir, `${id}.jsonl`);
      fs.writeFileSync(
        filePath,
        `${JSON.stringify({ type: "session", id, timestamp: new Date(realNow).toISOString() })}\n`,
      );
    }
    // Push directory mtime outside the 2 s racy window.
    fs.utimesSync(dir, pastSec, pastSec);

    let now = realNow + 60_000;
    const deps: Partial<PassthroughReaperDependencies> = {
      now: () => now,
      resolvePassthroughStorePath: () => storePath,
      listStoreRows: () => ({ rows: [], corruptRows: [], scanned: 0 }),
      readStoreEntry: () => ({ state: "missing" }),
      deleteStoreEntry: async () => "missing",
      deleteCorruptStoreEntry: async () => "missing",
      restoreStoreEntryIfAbsent: async () => false,
      listExpiredCatalogueRows: () => [],
      listCatalogueRowsPastCutoff: () => [],
      captureMetadataIdentity: () => ({
        catalogue: null,
        trash: null,
        childCount: 0,
        personInvolved: false,
      }),
      deleteMetadataExact: () => ({ catalogueDeleted: false, trashDeleted: false }),
      prepareProofCapture: async () => {},
      prepareAbsenceCheck: () => prepareChatTrashAbsenceCheck([]),
      findGenerationReferences: () => new Set(),
      scanGenerationReferences: async () => new Set(),
    };

    resetPassthroughReaperQuarantineCacheForTests();
    const first = await reapPassthroughSessionsOnce(silentLog, deps);
    expect(first.leftovers).toBe("complete");
    expect(first.orphansRemoved).toBe(0);
    expect(passthroughReaperLeftoverScanCounters.dirListings).toBe(1);
    expect(passthroughReaperLeftoverScanCounters.dirCacheHits).toBe(0);
    expect(passthroughReaperLeftoverScanCounters.youngSkips).toBe(0);

    // Pass 2 (+10 min, dir unchanged, all transcripts still young): 0 opendir, 20 youngSkips!
    now += 10 * 60 * 1000;
    const second = await reapPassthroughSessionsOnce(silentLog, deps);
    expect(second.leftovers).toBe("complete");
    expect(second.orphansRemoved).toBe(0);
    expect(passthroughReaperLeftoverScanCounters.dirListings).toBe(1);
    expect(passthroughReaperLeftoverScanCounters.dirCacheHits).toBe(1);
    expect(passthroughReaperLeftoverScanCounters.youngSkips).toBe(20);

    // Pass 3 (+8 days, past LEFTOVER_RECLAIM_AFTER_MS): wakes up and reclaims all 20 orphans!
    now = realNow + PASSTHROUGH_REAPER_BOUNDS.leftoverReclaimAfterMs + 60_000;
    const third = await reapPassthroughSessionsOnce(silentLog, deps);
    expect(third.leftovers).toBe("complete");
    expect(third.orphansRemoved).toBe(20);
    expect(passthroughReaperLeftoverScanCounters.dirListings).toBe(1);
    expect(passthroughReaperLeftoverScanCounters.dirCacheHits).toBe(2);
    expect(passthroughReaperLeftoverScanCounters.youngSkips).toBe(20);
    for (const id of orphanIds) {
      expect(fs.existsSync(path.join(dir, `${id}.jsonl`))).toBe(false);
    }

    // Pass 4 after deletions invalidated cache: re-lists cleanly (dirListings === 2).
    const fourth = await reapPassthroughSessionsOnce(silentLog, deps);
    expect(fourth.leftovers).toBe("complete");
    expect(passthroughReaperLeftoverScanCounters.dirListings).toBe(2);
  });
});
