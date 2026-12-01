import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatTrashProofSnapshotV1 } from "../gateway/chat-trash-proof.js";
import {
  passthroughReaperQuarantineScanCounters,
  reapPassthroughSessionsOnce,
  resetPassthroughReaperQuarantineCacheForTests,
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
  error: () => {},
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

    const stat = fs.lstatSync(livePath);
    const proof: ChatTrashProofSnapshotV1 = {
      version: 1,
      sessionKey,
      agentId: "passthrough",
      currentSessionId: sessionId,
      storePath,
      parentKey: null,
      parentRelation: null,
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

    const deps = {
      now: () => now,
      resolveStorePath: () => storePath,
      listDirectory,
      listStoreEntries: () => [...storeRows.entries()],
      readStoreEntry: (_storePath: string, key: string) => {
        const entry = storeRows.get(key);
        return entry ? ({ state: "found", entry } as const) : ({ state: "missing" } as const);
      },
      deleteStoreEntryIfMatching: (_storePath: string, key: string) => storeRows.delete(key),
      restoreStoreEntryIfAbsent: () => true,
      listCatalogueEntries: () => [],
      captureMetadataIdentity: () => ({ catalogue: null, trash: null }),
      deleteCatalogueAndTrashIfMatching: () => ({ ok: true as const }),
      findGenerationReferences: () => ({ ok: true as const, referenced: false }),
      captureProof: () => proof,
      prepareAbsenceCheck: async () => ({ generationIds: new Set([sessionId]), namesByDirectory: new Map() }),
      verifyAbsence: () => ({
        ok: true,
        capturedGenerationsAbsent: true,
        completeHistoryAbsent: true,
        lineageStatus: "complete" as const,
        generationIds: [sessionId],
        remainingPaths: [],
        missing: [],
        probeErrors: [],
      }),
      dropHistoryIndexes: () => ({ ok: true, droppedSessionIds: [sessionId], failures: [] }),
      isSessionActive: () => false,
      acquireSessionWriteLock: async () => ({ release: async () => {} }),
      hasActiveRun: () => false,
    };

    // Pass 1: seeds index with 1 listDirectory call and quarantines the expired session IN PLACE.
    resetPassthroughReaperQuarantineCacheForTests();
    const first = await reapPassthroughSessionsOnce(silentLog, deps as never);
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
    await reapPassthroughSessionsOnce(silentLog, deps as never);
    expect(listCalls).toBe(1);
    expect(passthroughReaperQuarantineScanCounters.cacheHits).toBe(1);

    // Pass 3 (+3 hours, mature): drains quarantine with 0 listDirectory calls!
    now += 3 * 60 * 60 * 1000;
    await reapPassthroughSessionsOnce(silentLog, deps as never);
    expect(listCalls).toBe(1);
    expect(passthroughReaperQuarantineScanCounters.cacheHits).toBe(2);
    expect(fs.readdirSync(dir).some((name) => name.startsWith(".passthrough-reaper-"))).toBe(false);

    // Pass 4 (+10 min, steady state): still 0 listDirectory calls!
    now += 10 * 60 * 1000;
    await reapPassthroughSessionsOnce(silentLog, deps as never);
    expect(listCalls).toBe(1);
    expect(passthroughReaperQuarantineScanCounters.cacheHits).toBe(3);
  });
});
