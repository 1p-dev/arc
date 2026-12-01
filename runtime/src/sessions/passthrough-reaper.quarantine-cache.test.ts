import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { prepareChatTrashAbsenceCheck, type ChatTrashProofSnapshotV1 } from "../gateway/chat-trash-proof.js";
import {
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
});
