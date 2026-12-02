import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveExistingUsageSessionFile } from "../infra/session-cost-usage.js";
import { captureChatTrashProof, verifyCapturedChatTrashGenerationsAbsent } from "./chat-trash-proof.js";
import {
  resetSessionDirInventoryCacheForTests,
  sessionDirInventoryCacheCounters,
} from "./session-dir-inventory-cache.js";
import {
  archiveFileOnDisk,
  listSessionTranscriptVariants,
  purgeSessionTranscripts,
  restoreDeletedSessionTranscript,
} from "./session-utils.fs.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeTranscript(dir: string, sessionId: string, ageMs = 10_000): string {
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  const ts = new Date(Date.now() - ageMs).toISOString();
  fs.writeFileSync(filePath, `${JSON.stringify({ type: "session", id: sessionId, timestamp: ts })}\n`);
  return filePath;
}

function ageDir(dir: string, ageMs = 10_000): void {
  const past = (Date.now() - ageMs) / 1000;
  for (const name of fs.readdirSync(dir)) {
    fs.utimesSync(path.join(dir, name), past, past);
  }
  fs.utimesSync(dir, past, past);
}

afterEach(() => {
  resetSessionDirInventoryCacheForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("session-dir-inventory-cache across trash proof, session-utils.fs and session-cost-usage", () => {
  it("shares one mtime-validated inventory and updates write-through across capture, purge and verify", () => {
    const dir = makeTempDir("session-inv-purge-");
    const storePath = path.join(dir, "sessions.json");
    const targetId = "11111111-1111-4111-8111-111111111111";
    const otherId = "22222222-2222-4222-8222-222222222222";
    const targetFile = writeTranscript(dir, targetId);
    writeTranscript(dir, otherId);
    for (let i = 0; i < 50; i += 1) {
      writeTranscript(dir, `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    }
    ageDir(dir);

    resetSessionDirInventoryCacheForTests();
    const proof = captureChatTrashProof({
      sessionKey: "agent:main:test-purge",
      agentId: "main",
      currentSessionId: targetId,
      storePath,
      sessionFile: targetFile,
    });
    expect(proof.lineageStatus).toBe("complete");
    expect(sessionDirInventoryCacheCounters.dirReads).toBe(1);

    // Repeated lookup + purge (two variant listings + unlink) + absence verification all hit cache.
    const readsAfterCapture = sessionDirInventoryCacheCounters.dirReads;
    const variants = listSessionTranscriptVariants({
      sessionId: targetId,
      storePath,
      sessionFile: targetFile,
      agentId: "main",
    });
    expect(variants).toEqual([path.resolve(targetFile)]);

    const purged = purgeSessionTranscripts({
      sessionId: targetId,
      storePath,
      sessionFile: targetFile,
      agentId: "main",
    });
    expect(purged).toEqual([path.resolve(targetFile)]);

    const absence = verifyCapturedChatTrashGenerationsAbsent(proof);
    expect(absence.capturedGenerationsAbsent).toBe(true);
    expect(sessionDirInventoryCacheCounters.dirReads).toBe(readsAfterCapture);
    expect(sessionDirInventoryCacheCounters.writeThroughs).toBeGreaterThanOrEqual(1);
    expect(sessionDirInventoryCacheCounters.cacheHits).toBeGreaterThanOrEqual(3);

    // Usage file resolution for a deleted/archived transcript also reuses the cache.
    const archivedPath = archiveFileOnDisk(path.join(dir, `${otherId}.jsonl`), "deleted");
    const readsBeforeUsage = sessionDirInventoryCacheCounters.dirReads;
    const resolvedUsage = resolveExistingUsageSessionFile({
      sessionId: otherId,
      sessionFile: path.join(dir, `${otherId}.jsonl`),
      agentId: "main",
    });
    expect(resolvedUsage).toBe(archivedPath);
    expect(sessionDirInventoryCacheCounters.dirReads).toBe(readsBeforeUsage);

    // Restoring the archived transcript also hits cache and updates write-through.
    const restored = restoreDeletedSessionTranscript({
      sessionId: otherId,
      storePath,
      sessionFile: path.join(dir, `${otherId}.jsonl`),
      agentId: "main",
    });
    expect(restored).toBe(archivedPath);
    expect(sessionDirInventoryCacheCounters.dirReads).toBe(readsBeforeUsage);
    expect(fs.existsSync(path.join(dir, `${otherId}.jsonl`))).toBe(true);
  });

  it("invalidates immediately when an external process creates or removes a file", () => {
    const dir = makeTempDir("session-inv-ext-");
    const storePath = path.join(dir, "sessions.json");
    const sessionId = "33333333-3333-4333-8333-333333333333";
    const live = writeTranscript(dir, sessionId);
    ageDir(dir);

    resetSessionDirInventoryCacheForTests();
    expect(listSessionTranscriptVariants({ sessionId, storePath, sessionFile: live, agentId: "main" })).toEqual([
      path.resolve(live),
    ]);
    expect(sessionDirInventoryCacheCounters.dirReads).toBe(1);

    // External write creates a .deleted. archive directly on disk without going through helpers.
    const externalArchive = `${live}.deleted.2026-12-01T00-00-00.000Z`;
    fs.writeFileSync(externalArchive, "archived\n");

    const variants = listSessionTranscriptVariants({ sessionId, storePath, sessionFile: live, agentId: "main" });
    expect(variants).toHaveLength(2);
    expect(variants).toContain(path.resolve(externalArchive));
    expect(sessionDirInventoryCacheCounters.dirReads).toBe(2);
  });
});
