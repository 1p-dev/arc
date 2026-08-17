import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, describe, expect, it } from "vitest";
import { onSessionTranscriptUpdate } from "./transcript-events.js";
import {
  getSessionTranscriptMutationCursor,
  getSessionTranscriptMutationGeneration,
  invalidateSessionTranscriptMutation,
  MAX_SESSION_TRANSCRIPT_MUTATION_PATHS,
  onSessionTranscriptMutation,
  publishSessionTranscriptAppend,
  publishSessionTranscriptEntryRemap,
  type SessionTranscriptAppendCertificate,
  type SessionTranscriptMutation,
} from "./transcript-mutations.js";
import {
  getSessionTranscriptSeqSeedCacheStatsForTest,
  getSessionTranscriptSeqForEntry,
  installSessionTranscriptSeqTracker,
  resetSessionTranscriptSeqSeedCacheForTest,
} from "./transcript-seq.js";

const cleanupPaths: string[] = [];
const cleanupListeners: Array<() => void> = [];
const PERSIST_METHOD = "_persist" as const;

afterEach(() => {
  resetSessionTranscriptSeqSeedCacheForTest();
  while (cleanupListeners.length > 0) {
    cleanupListeners.pop()?.();
  }
  while (cleanupPaths.length > 0) {
    fs.rmSync(cleanupPaths.pop()!, { recursive: true, force: true });
  }
});

function assistantMessage(text: string, timestamp: number) {
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
    api: "openai-responses" as const,
    provider: "openclaw",
    model: "test",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
      },
    },
    stopReason: "stop" as const,
    timestamp,
  };
}

function createPersistedSession(): { sessionManager: SessionManager; sessionFile: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-transcript-mutation-"));
  cleanupPaths.push(dir);
  const sessionManager = SessionManager.create(dir, dir);
  sessionManager.appendMessage({ role: "user", content: "seed", timestamp: 1 });
  sessionManager.appendMessage(assistantMessage("seeded", 2));
  const sessionFile = sessionManager.getSessionFile();
  if (!sessionFile) {
    throw new Error("persisted SessionManager did not create a session file");
  }
  return { sessionManager, sessionFile: path.resolve(sessionFile) };
}

function appendAllEntryTypes(sessionManager: SessionManager): string[] {
  const messageId = sessionManager.appendMessage({
    role: "user",
    content: "message",
    timestamp: 3,
  });
  const compactionId = sessionManager.appendCompaction("summary", messageId, 100);
  const modelChangeId = sessionManager.appendModelChange("openai", "gpt-5.4");
  const thinkingChangeId = sessionManager.appendThinkingLevelChange("high");
  const modelSnapshotId = sessionManager.appendCustomEntry("model-snapshot", {});
  const thinkingSnapshotId = sessionManager.appendCustomEntry("thinking-snapshot", {});
  const customMessageId = sessionManager.appendCustomMessageEntry(
    "openclaw.mid_turn_message",
    "internal",
    false,
    { displayText: "Visible" },
  );
  const customId = sessionManager.appendCustomEntry("openclaw.other", {});
  const sessionInfoId = sessionManager.appendSessionInfo("Mutation test");
  const labelId = sessionManager.appendLabelChange(messageId, "start");
  const branchSummaryId = sessionManager.branchWithSummary(messageId, "Alternate branch");
  return [
    messageId,
    compactionId,
    modelChangeId,
    thinkingChangeId,
    modelSnapshotId,
    thinkingSnapshotId,
    customMessageId,
    customId,
    sessionInfoId,
    labelId,
    branchSummaryId,
  ];
}

describe("session transcript mutation certificates", () => {
  it("reuses an exact persisted seed across reopened managers", () => {
    const { sessionFile } = createPersistedSession();
    const first = SessionManager.open(sessionFile);
    installSessionTranscriptSeqTracker(first);

    expect(getSessionTranscriptSeqSeedCacheStatsForTest()).toEqual({
      entries: 1,
      fullScans: 1,
    });
    const firstId = first.appendMessage({ role: "user", content: "first", timestamp: 3 });
    expect(getSessionTranscriptSeqForEntry(first, firstId)).toBe(3);

    const reopened = SessionManager.open(sessionFile);
    installSessionTranscriptSeqTracker(reopened);
    expect(getSessionTranscriptSeqSeedCacheStatsForTest()).toEqual({
      entries: 1,
      fullScans: 1,
    });

    const reopenedId = reopened.appendMessage({
      role: "user",
      content: "reopened",
      timestamp: 4,
    });
    expect(getSessionTranscriptSeqForEntry(reopened, reopenedId)).toBe(4);
    expect(getSessionTranscriptSeqSeedCacheStatsForTest().fullScans).toBe(1);
  });

  it("rescans after invalidation or an untracked external write", () => {
    const { sessionFile } = createPersistedSession();
    const first = SessionManager.open(sessionFile);
    installSessionTranscriptSeqTracker(first);
    expect(getSessionTranscriptSeqSeedCacheStatsForTest().fullScans).toBe(1);

    invalidateSessionTranscriptMutation({ path: sessionFile, reason: "writer_gap" });
    expect(getSessionTranscriptSeqSeedCacheStatsForTest().entries).toBe(0);
    const afterInvalidation = SessionManager.open(sessionFile);
    installSessionTranscriptSeqTracker(afterInvalidation);
    expect(getSessionTranscriptSeqSeedCacheStatsForTest().fullScans).toBe(2);

    const rows = fs.readFileSync(sessionFile, "utf8").trimEnd().split("\n");
    const parentId = (JSON.parse(rows.at(-1) ?? "{}") as { id?: string }).id ?? null;
    fs.appendFileSync(
      sessionFile,
      `${JSON.stringify({
        type: "message",
        id: "external-message",
        parentId,
        timestamp: new Date().toISOString(),
        message: { role: "user", content: "external", timestamp: 4 },
      })}\n`,
      "utf8",
    );

    const afterExternalWrite = SessionManager.open(sessionFile);
    installSessionTranscriptSeqTracker(afterExternalWrite);
    expect(getSessionTranscriptSeqSeedCacheStatsForTest().fullScans).toBe(3);
    const appendedId = afterExternalWrite.appendMessage({
      role: "user",
      content: "after external write",
      timestamp: 5,
    });
    expect(getSessionTranscriptSeqForEntry(afterExternalWrite, appendedId)).toBe(4);
  });

  it("certifies every central append with contiguous snapshots, bytes, and hashes", () => {
    const { sessionManager, sessionFile } = createPersistedSession();
    const mutations: SessionTranscriptMutation[] = [];
    const transcriptUpdates: unknown[] = [];
    cleanupListeners.push(onSessionTranscriptMutation((mutation) => mutations.push(mutation)));
    cleanupListeners.push(onSessionTranscriptUpdate((update) => transcriptUpdates.push(update)));
    installSessionTranscriptSeqTracker(sessionManager);

    const entryIds = appendAllEntryTypes(sessionManager);
    const certificates = mutations.filter(
      (mutation): mutation is SessionTranscriptAppendCertificate => mutation.kind === "append",
    );

    expect(mutations).toHaveLength(entryIds.length);
    expect(certificates).toHaveLength(entryIds.length);
    expect(transcriptUpdates).toEqual([]);
    expect(certificates.map((certificate) => certificate.entryType)).toEqual([
      "message",
      "compaction",
      "model_change",
      "thinking_level_change",
      "custom",
      "custom",
      "custom_message",
      "custom",
      "session_info",
      "label",
      "branch_summary",
    ]);

    const transcript = fs.readFileSync(sessionFile);
    for (const [index, certificate] of certificates.entries()) {
      expect(certificate.path).toBe(sessionFile);
      expect(certificate.generation).toBe(index + 1);
      expect(certificate.epoch).toBe(certificates[0]?.epoch);
      expect(certificate.entryId).toBe(entryIds[index]);
      expect(certificate.byteStart).toBe(certificate.from.size);
      expect(certificate.byteEnd).toBe(certificate.to.size);
      if (index > 0) {
        expect(certificate.from).toEqual(certificates[index - 1]?.to);
      }

      const appendedBytes = transcript.subarray(certificate.byteStart, certificate.byteEnd);
      expect(createHash("sha256").update(appendedBytes).digest("hex")).toBe(
        certificate.appendSha256,
      );
      const parsed = JSON.parse(appendedBytes.toString("utf8")) as {
        id?: string;
        type?: string;
      };
      expect(parsed).toMatchObject({ id: certificate.entryId, type: certificate.entryType });
    }
  });

  it("invalidates a certificate chain when an external write creates a generation gap", () => {
    const { sessionManager, sessionFile } = createPersistedSession();
    const mutations: SessionTranscriptMutation[] = [];
    cleanupListeners.push(onSessionTranscriptMutation((mutation) => mutations.push(mutation)));
    installSessionTranscriptSeqTracker(sessionManager);

    const firstMessageId = sessionManager.appendMessage({
      role: "user",
      content: "first",
      timestamp: 3,
    });
    expect(getSessionTranscriptSeqForEntry(sessionManager, firstMessageId)).toBe(3);
    const externalEntry = `${JSON.stringify({
      type: "message",
      id: "external-message",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: { role: "user", content: "external", timestamp: 4 },
    })}\n`;
    fs.appendFileSync(sessionFile, externalEntry, "utf8");
    const secondMessageId = sessionManager.appendMessage({
      role: "user",
      content: "second",
      timestamp: 5,
    });

    expect(mutations.map((mutation) => [mutation.kind, mutation.generation])).toEqual([
      ["append", 1],
      ["invalidate", 2],
      ["append", 3],
    ]);
    expect(mutations[1]).toMatchObject({
      kind: "invalidate",
      path: sessionFile,
      reason: "writer_gap",
    });
    const first = mutations[0] as SessionTranscriptAppendCertificate;
    const second = mutations[2] as SessionTranscriptAppendCertificate;
    expect(second.from.size).toBe(first.to.size + Buffer.byteLength(externalEntry));
    expect(getSessionTranscriptSeqForEntry(sessionManager, secondMessageId)).toBeUndefined();
  });

  it("publishes typed entry-id remaps and detailed truncation ranges", () => {
    const { sessionFile } = createPersistedSession();
    const mutations: SessionTranscriptMutation[] = [];
    cleanupListeners.push(onSessionTranscriptMutation((mutation) => mutations.push(mutation)));

    const remap = publishSessionTranscriptEntryRemap({
      path: sessionFile,
      rewrittenEntryIds: new Map([
        ["old-a", "new-a"],
        ["old-b", "new-b"],
      ]),
    });
    const truncation = invalidateSessionTranscriptMutation({
      path: sessionFile,
      reason: "truncate",
      firstKeptEntryId: "kept-c",
      removedRange: {
        firstEntryId: "old-a",
        lastEntryId: "old-b",
        fromTs: 100,
        toTs: 200,
      },
    });

    expect(remap).toMatchObject({
      kind: "entry_remap",
      path: sessionFile,
      generation: 1,
      remaps: [
        { oldEntryId: "old-a", newEntryId: "new-a" },
        { oldEntryId: "old-b", newEntryId: "new-b" },
      ],
    });
    expect(truncation).toMatchObject({
      kind: "invalidate",
      path: sessionFile,
      generation: 2,
      reason: "truncate",
      firstKeptEntryId: "kept-c",
      removedRange: {
        firstEntryId: "old-a",
        lastEntryId: "old-b",
        fromTs: 100,
        toTs: 200,
      },
    });
    expect(mutations).toEqual([remap, truncation]);
  });

  it("invalidates old and new paths when a tracked manager resets to another transcript", () => {
    const first = createPersistedSession();
    const second = createPersistedSession();
    const mutations: SessionTranscriptMutation[] = [];
    cleanupListeners.push(onSessionTranscriptMutation((mutation) => mutations.push(mutation)));
    installSessionTranscriptSeqTracker(first.sessionManager);

    first.sessionManager.appendMessage({ role: "user", content: "before reset", timestamp: 3 });
    first.sessionManager.setSessionFile(second.sessionFile);
    first.sessionManager.appendMessage({ role: "user", content: "after reset", timestamp: 4 });

    const resetInvalidations = mutations.filter(
      (mutation) => mutation.kind === "invalidate" && mutation.reason === "reset",
    );
    expect(resetInvalidations.map((mutation) => mutation.path).toSorted()).toEqual(
      [first.sessionFile, second.sessionFile].toSorted(),
    );
    expect(mutations.at(-1)).toMatchObject({
      kind: "append",
      path: second.sessionFile,
      entryType: "message",
    });
  });

  it("invalidates rather than certifying when persisted bytes differ from the entry", () => {
    const { sessionManager, sessionFile } = createPersistedSession();
    const mutations: SessionTranscriptMutation[] = [];
    cleanupListeners.push(onSessionTranscriptMutation((mutation) => mutations.push(mutation)));
    installSessionTranscriptSeqTracker(sessionManager);

    const internals = sessionManager as unknown as {
      [PERSIST_METHOD]: (entry: SessionEntry) => void;
    };
    internals[PERSIST_METHOD] = (entry) => {
      const bytes = Buffer.from(`${JSON.stringify(entry)}\n`, "utf8");
      bytes[Math.max(0, bytes.length - 2)] = 0x20;
      fs.appendFileSync(sessionFile, bytes);
    };

    sessionManager.appendMessage({ role: "user", content: "corrupted", timestamp: 3 });

    expect(mutations).toHaveLength(1);
    expect(mutations[0]).toMatchObject({
      kind: "invalidate",
      path: sessionFile,
      reason: "writer_gap",
    });
  });

  it("bounds mutation path state with LRU eviction while retaining an active head", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-transcript-lru-"));
    cleanupPaths.push(dir);
    const mutations: SessionTranscriptMutation[] = [];
    cleanupListeners.push(onSessionTranscriptMutation((mutation) => mutations.push(mutation)));

    const hotPath = path.join(dir, "hot.jsonl");
    const from = {
      size: 0,
      mtimeNs: "1",
      ctimeNs: "1",
      birthtimeNs: "1",
      dev: "1",
      ino: "1",
    };
    const hotCertificate = publishSessionTranscriptAppend({
      path: hotPath,
      from,
      to: { ...from, size: 1, mtimeNs: "2", ctimeNs: "2" },
      byteStart: 0,
      byteEnd: 1,
      appendSha256: "a".repeat(64),
      entryId: "hot-entry",
      entryType: "message",
    });
    expect(hotCertificate?.generation).toBe(1);

    const coldCount = MAX_SESSION_TRANSCRIPT_MUTATION_PATHS + 8;
    const firstColdPath = path.join(dir, "cold-0.jsonl");
    let firstColdCursor: ReturnType<typeof getSessionTranscriptMutationCursor> | undefined;
    for (let index = 0; index < coldCount; index += 1) {
      const coldPath = path.join(dir, `cold-${index}.jsonl`);
      getSessionTranscriptMutationGeneration(coldPath);
      if (index === 0) {
        firstColdCursor = getSessionTranscriptMutationCursor(coldPath);
      }
      expect(getSessionTranscriptMutationGeneration(hotPath)).toBe(1);
    }

    const evictions = mutations.filter(
      (mutation) => mutation.kind === "invalidate" && mutation.reason === "evicted",
    );
    expect(evictions.some((mutation) => mutation.path === path.resolve(hotPath))).toBe(false);
    const evictedColdPaths = new Set(
      evictions
        .map((mutation) => mutation.path)
        .filter((transcriptPath) => transcriptPath.startsWith(path.resolve(dir))),
    );
    expect(evictedColdPaths.size).toBeGreaterThan(0);
    expect(evictedColdPaths.has(path.resolve(firstColdPath))).toBe(true);
    expect(coldCount - evictedColdPaths.size).toBeLessThanOrEqual(
      MAX_SESSION_TRANSCRIPT_MUTATION_PATHS - 1,
    );
    expect(getSessionTranscriptMutationCursor(firstColdPath).lineage).not.toBe(
      firstColdCursor?.lineage,
    );
    expect(getSessionTranscriptMutationGeneration(hotPath)).toBe(1);
  });
});
