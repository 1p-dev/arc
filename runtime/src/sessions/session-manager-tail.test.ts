import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CompactionBoundaries } from "../agents/compaction-boundaries.js";
import { resolveCompactionWarningRuntimeState } from "../agents/compaction-warning.js";
import { sanitizeSessionHistory } from "../agents/pi-embedded-runner/google.js";
import { repairSessionFileIfNeeded, resetSessionFileRepairWatermarkForTests } from "../agents/session-file-repair.js";
import { takeBusiestLoopHolderSinceLastRead } from "../infra/loop-holders.js";
import { openSessionManagerOffLoop } from "./session-manager-open.js";
import { isTailLoadedSessionManager, resetTranscriptPreCompactionMetadataForTests } from "./session-manager-tail.js";
import { isTranscriptSeqEntry } from "./transcript-records.js";
import {
  getSessionTranscriptSeqForEntry,
  getSessionTranscriptSeqSeedCacheStatsForTest,
  installSessionTranscriptSeqTracker,
  resetSessionTranscriptSeqSeedCacheForTest,
} from "./transcript-seq.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-tail-open-"));
  tempDirs.push(dir);
  return dir;
}

function writeJsonl(file: string, entries: readonly Record<string, unknown>[]): void {
  fs.writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf-8");
}

function makeAssistantMessage(params: {
  text: string;
  provider?: string;
  model?: string;
  inputTokens?: number;
  timestamp?: number;
}) {
  const input = params.inputTokens ?? 1000;
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text: params.text }],
    provider: params.provider ?? "anthropic",
    model: params.model ?? "claude-sonnet-5-5",
    api: "anthropic-messages",
    usage: {
      input,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: input + 50,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop" as const,
    timestamp: params.timestamp ?? 10_000,
  };
}

function makeSystemMessage(params: { type: string; data: Record<string, unknown>; text?: string; timestamp?: number }) {
  return {
    role: "user" as const,
    content: [{ type: "text" as const, text: params.text ?? `[System] ${params.type}` }],
    timestamp: params.timestamp ?? 10_000,
    playerOneSystem: {
      version: 1,
      type: params.type,
      severity: "info",
      data: params.data,
    },
  };
}

beforeEach(() => {
  resetSessionFileRepairWatermarkForTests();
  resetTranscriptPreCompactionMetadataForTests();
  resetSessionTranscriptSeqSeedCacheForTest();
  takeBusiestLoopHolderSinceLastRead();
});

afterEach(() => {
  resetSessionFileRepairWatermarkForTests();
  resetTranscriptPreCompactionMetadataForTests();
  resetSessionTranscriptSeqSeedCacheForTest();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("compacted-tail open (Option B)", () => {
  it("opens multi-chunk compacted transcripts from firstKeptEntryId..EOF with exact context parity", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "multi-chunk.jsonl");
    const entries: Record<string, unknown>[] = [
      {
        type: "session",
        version: 3,
        id: "00000000-0000-4000-8000-000000000101",
        timestamp: "2026-12-01T00:00:00Z",
        cwd: dir,
      },
    ];
    let prevId: string | null = null;
    // Write > 180 KB of pre-compaction history + > 140 KB of post-compaction tail
    // with multi-byte UTF-8 characters so reverse reads cross multiple 64 KB chunks.
    const utf8Pad = "café 你好 🚀 ".repeat(400);
    for (let i = 1; i <= 40; i++) {
      const id = `pre-${i.toString().padStart(4, "0")}`;
      entries.push({
        type: "message",
        id,
        parentId: prevId,
        timestamp: `2026-12-01T00:00:${(i % 60).toString().padStart(2, "0")}Z`,
        message:
          i % 2 === 1
            ? { role: "user", content: `pre ${i} ${utf8Pad}` }
            : makeAssistantMessage({ text: `ans ${i} ${utf8Pad}` }),
      });
      prevId = id;
    }
    const keptId = "kept-0001";
    entries.push({
      type: "message",
      id: keptId,
      parentId: prevId,
      timestamp: "2026-12-01T01:00:00Z",
      message: { role: "user", content: `kept boundary ${utf8Pad}` },
    });
    prevId = keptId;
    entries.push({
      type: "compaction",
      id: "cmp-latest",
      parentId: prevId,
      timestamp: "2026-12-01T01:01:00Z",
      summary: "Compacted summary of pre-compaction work.",
      firstKeptEntryId: keptId,
      tokensBefore: 150_000,
    });
    prevId = "cmp-latest";
    for (let i = 1; i <= 24; i++) {
      const id = `post-${i.toString().padStart(4, "0")}`;
      entries.push({
        type: "message",
        id,
        parentId: prevId,
        timestamp: `2026-12-01T02:00:${(i % 60).toString().padStart(2, "0")}Z`,
        message:
          i % 2 === 1
            ? { role: "user", content: `post ${i} ${utf8Pad}` }
            : makeAssistantMessage({ text: `post-ans ${i} ${utf8Pad}` }),
      });
      prevId = id;
    }
    writeJsonl(file, entries);

    await repairSessionFileIfNeeded({ sessionFile: file });
    const control = SessionManager.open(file);
    // Drain the repair holder so the assertion measures only the tail open below.
    takeBusiestLoopHolderSinceLastRead();
    const opened = await openSessionManagerOffLoop(file, "turn:session-load", { preferCompactedTail: true });

    expect(opened.path).toBe("tail");
    expect(opened.tailFallbackReason).toBeUndefined();
    expect(isTailLoadedSessionManager(opened.manager)).toBe(true);
    expect(opened.manager.getEntries().length).toBe(26);
    expect(control.getEntries().length).toBe(66);
    expect(opened.manager.getLeafId()).toBe(control.getLeafId());
    expect(opened.manager.buildSessionContext().messages).toEqual(control.buildSessionContext().messages);
    expect(takeBusiestLoopHolderSinceLastRead()?.name).toBe("turn:session-load:tail");
  });

  it("falls back cleanly with named reasons on no watermark, no compaction, non-v3 header, odd firstKeptEntryId, and over-cap tail", async () => {
    const dir = makeTempDir();

    // 1. Cold open without repair watermark -> falls back once, populates watermark, second open takes tail.
    const warmable = path.join(dir, "warmable.jsonl");
    writeJsonl(warmable, [
      { type: "session", version: 3, id: "s-warm", timestamp: "2026-12-01T00:00:00Z", cwd: dir },
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-01T00:00:01Z",
        message: { role: "user", content: "old" },
      },
      {
        type: "message",
        id: "u2",
        parentId: "u1",
        timestamp: "2026-12-01T00:00:02Z",
        message: { role: "user", content: "kept" },
      },
      {
        type: "compaction",
        id: "c1",
        parentId: "u2",
        timestamp: "2026-12-01T00:00:03Z",
        summary: "sum",
        firstKeptEntryId: "u2",
        tokensBefore: 1000,
      },
    ]);
    const cold = await openSessionManagerOffLoop(warmable, "turn:session-load", { preferCompactedTail: true });
    expect(cold.path).toBe("preloaded");
    expect(cold.tailFallbackReason).toBe("no_watermark");
    const second = await openSessionManagerOffLoop(warmable, "turn:session-load", { preferCompactedTail: true });
    expect(second.path).toBe("tail");
    expect(second.tailFallbackReason).toBeUndefined();

    // 2. No compaction.
    const uncompacted = path.join(dir, "uncompacted.jsonl");
    writeJsonl(uncompacted, [
      { type: "session", version: 3, id: "s-nocmp", timestamp: "2026-12-01T00:00:00Z", cwd: dir },
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-01T00:00:01Z",
        message: { role: "user", content: "hi" },
      },
    ]);
    await repairSessionFileIfNeeded({ sessionFile: uncompacted });
    const noCmp = await openSessionManagerOffLoop(uncompacted, "turn:session-load", { preferCompactedTail: true });
    expect(noCmp.path).toBe("preloaded");
    expect(noCmp.tailFallbackReason).toBe("no_compaction");

    // 3. Header version != 3.
    const v2 = path.join(dir, "v2.jsonl");
    writeJsonl(v2, [
      { type: "session", version: 2, id: "s-v2", timestamp: "2026-12-01T00:00:00Z", cwd: dir },
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-01T00:00:01Z",
        message: { role: "user", content: "old" },
      },
      {
        type: "message",
        id: "u2",
        parentId: "u1",
        timestamp: "2026-12-01T00:00:02Z",
        message: { role: "user", content: "kept" },
      },
      {
        type: "compaction",
        id: "c1",
        parentId: "u2",
        timestamp: "2026-12-01T00:00:03Z",
        summary: "sum",
        firstKeptEntryId: "u2",
        tokensBefore: 1000,
      },
    ]);
    await repairSessionFileIfNeeded({ sessionFile: v2 });
    const v2Res = await openSessionManagerOffLoop(v2, "turn:session-load", { preferCompactedTail: true });
    expect(v2Res.path).toBe("preloaded");
    expect(v2Res.tailFallbackReason).toBe("header_version_not_3");

    // 4. Missing/odd firstKeptEntryId.
    const oddFk = path.join(dir, "odd-fk.jsonl");
    writeJsonl(oddFk, [
      { type: "session", version: 3, id: "s-odd", timestamp: "2026-12-01T00:00:00Z", cwd: dir },
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-01T00:00:01Z",
        message: { role: "user", content: "old" },
      },
      {
        type: "compaction",
        id: "c1",
        parentId: "u1",
        timestamp: "2026-12-01T00:00:03Z",
        summary: "sum",
        firstKeptEntryId: "does-not-exist",
        tokensBefore: 1000,
      },
    ]);
    await repairSessionFileIfNeeded({ sessionFile: oddFk });
    const oddRes = await openSessionManagerOffLoop(oddFk, "turn:session-load", { preferCompactedTail: true });
    expect(oddRes.path).toBe("preloaded");
    expect(oddRes.tailFallbackReason).toBe("missing_or_odd_first_kept_entry_id");

    // 5. Compaction only on an abandoned branch (active leaf branched before compaction).
    const abandoned = path.join(dir, "abandoned-cmp.jsonl");
    writeJsonl(abandoned, [
      { type: "session", version: 3, id: "s-ab", timestamp: "2026-12-01T00:00:00Z", cwd: dir },
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-01T00:00:01Z",
        message: { role: "user", content: "root" },
      },
      {
        type: "compaction",
        id: "c-dead",
        parentId: "u1",
        timestamp: "2026-12-01T00:00:02Z",
        summary: "dead",
        firstKeptEntryId: "u1",
        tokensBefore: 500,
      },
      {
        type: "message",
        id: "u2-live",
        parentId: "u1",
        timestamp: "2026-12-01T00:00:03Z",
        message: { role: "user", content: "rewound branch" },
      },
    ]);
    await repairSessionFileIfNeeded({ sessionFile: abandoned });
    const abRes = await openSessionManagerOffLoop(abandoned, "turn:session-load", { preferCompactedTail: true });
    expect(abRes.path).toBe("preloaded");
    expect(abRes.tailFallbackReason).toBe("no_compaction");

    // 6. Tail exceeding cap falls back with tail_over_cap.
    const overCap = path.join(dir, "over-cap.jsonl");
    writeJsonl(overCap, [
      { type: "session", version: 3, id: "s-cap", timestamp: "2026-12-01T00:00:00Z", cwd: dir },
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-01T00:00:01Z",
        message: { role: "user", content: "old" },
      },
      {
        type: "message",
        id: "u2",
        parentId: "u1",
        timestamp: "2026-12-01T00:00:02Z",
        message: { role: "user", content: "x".repeat(500) },
      },
      {
        type: "compaction",
        id: "c1",
        parentId: "u2",
        timestamp: "2026-12-01T00:00:03Z",
        summary: "sum",
        firstKeptEntryId: "u2",
        tokensBefore: 1000,
      },
      {
        type: "message",
        id: "u3",
        parentId: "c1",
        timestamp: "2026-12-01T00:00:04Z",
        message: { role: "user", content: "y".repeat(500) },
      },
    ]);
    await repairSessionFileIfNeeded({ sessionFile: overCap });
    const capRes = await openSessionManagerOffLoop(overCap, "turn:session-load", {
      preferCompactedTail: true,
      maxTailBytes: 256,
    });
    expect(capRes.path).toBe("preloaded");
    expect(capRes.tailFallbackReason).toBe("tail_over_cap");
  });

  it("enforces Open(2) mitigations 2, 3, 4, and 6 on pre-compaction-only metadata", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "mitigations.jsonl");
    const boundaries: CompactionBoundaries = {
      contextWindowTokens: 200_000,
      warningBoundaryTokens: 160_000,
      compactionTriggerTokens: 180_000,
    } as CompactionBoundaries;

    writeJsonl(file, [
      { type: "session", version: 3, id: "s-mit", timestamp: "2026-12-01T00:00:00Z", cwd: dir },
      {
        type: "thinking_level_change",
        id: "t1",
        parentId: null,
        timestamp: "2026-12-01T00:00:01Z",
        thinkingLevel: "high",
      },
      {
        type: "custom",
        id: "ms1",
        parentId: "t1",
        timestamp: "2026-12-01T00:00:02Z",
        customType: "model-snapshot",
        data: { timestamp: 1000, provider: "anthropic", modelApi: "anthropic-messages", modelId: "claude-sonnet-5-5" },
      },
      {
        type: "custom",
        id: "ts1",
        parentId: "ms1",
        timestamp: "2026-12-01T00:00:03Z",
        customType: "thinking-snapshot",
        data: { timestamp: 1000, thinkingLevel: "adaptive" },
      },
      {
        type: "message",
        id: "cn1",
        parentId: "ts1",
        timestamp: "2026-12-01T00:00:04Z",
        message: makeSystemMessage({
          type: "context-notice",
          data: { generation: "none:anthropic/claude-sonnet-5-5", model: "anthropic/claude-sonnet-5-5", mark: 80 },
        }),
      },
      {
        type: "message",
        id: "cw1",
        parentId: "cn1",
        timestamp: "2026-12-01T00:00:05Z",
        message: makeSystemMessage({
          type: "compaction-warning",
          data: { generation: "none:anthropic/claude-sonnet-5-5", model: "anthropic/claude-sonnet-5-5" },
        }),
      },
      {
        type: "message",
        id: "req1",
        parentId: "cw1",
        timestamp: "2026-12-01T00:00:06Z",
        message: makeSystemMessage({
          type: "compaction",
          data: {
            source: "compaction",
            event: "status",
            state: "requested",
            operationId: "op-1",
            requestSource: "agent",
          },
        }),
      },
      {
        type: "message",
        id: "pre-a1",
        parentId: "req1",
        timestamp: "2026-12-01T00:00:07Z",
        message: makeAssistantMessage({ text: "pre reply", inputTokens: 170_000 }),
      },
      {
        type: "message",
        id: "kept-u1",
        parentId: "pre-a1",
        timestamp: "2026-12-01T00:01:00Z",
        message: { role: "user", content: "kept question" },
      },
      {
        type: "compaction",
        id: "cmp-1",
        parentId: "kept-u1",
        timestamp: "2026-12-01T00:01:01Z",
        summary: "Summary",
        firstKeptEntryId: "kept-u1",
        tokensBefore: 170_000,
      },
      {
        type: "message",
        id: "done-1",
        parentId: "cmp-1",
        timestamp: "2026-12-01T00:01:02Z",
        message: makeSystemMessage({
          type: "compaction",
          data: {
            source: "compaction",
            event: "status",
            state: "completed",
            operationId: "op-1",
            details: { tokensAfter: 12_000 },
          },
        }),
      },
    ]);

    await repairSessionFileIfNeeded({ sessionFile: file });
    const fullControl = SessionManager.open(file);
    const tailOpen = await openSessionManagerOffLoop(file, "turn:session-load", { preferCompactedTail: true });
    expect(tailOpen.path).toBe("tail");
    const sizeBefore = fs.statSync(file).size;

    // Mitigation 2: Pi's initial appendThinkingLevelChange is suppressed (no disk write).
    tailOpen.manager.appendThinkingLevelChange("high");
    expect(fs.statSync(file).size).toBe(sizeBefore);

    // Mitigation 3: sanitizeSessionHistory sees pre-compaction model/thinking snapshots -> 0 spurious appends.
    await sanitizeSessionHistory({
      messages: tailOpen.manager.buildSessionContext().messages,
      modelApi: "anthropic-messages",
      modelId: "claude-sonnet-5-5",
      provider: "anthropic",
      thinkingLevel: "adaptive",
      sessionManager: tailOpen.manager,
      sessionId: "s-mit",
    });
    expect(fs.statSync(file).size).toBe(sizeBefore);

    // Mitigation 4: resolveCompactionWarningRuntimeState matches full control identically.
    const fullWarningState = resolveCompactionWarningRuntimeState({
      sessionManager: fullControl,
      transcriptPath: file,
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      boundaries,
    });
    const tailWarningState = resolveCompactionWarningRuntimeState({
      sessionManager: tailOpen.manager,
      transcriptPath: file,
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      boundaries,
    });
    expect(tailWarningState).toEqual(fullWarningState);
    expect(tailWarningState.scan.latestWarning).toEqual({
      generation: "none:anthropic/claude-sonnet-5-5",
      model: "anthropic/claude-sonnet-5-5",
    });
    expect(tailWarningState.scan.startedByAgent).toBe(true);
    expect(tailWarningState.scan.previousHighestMark).toBe(80);
    expect(tailWarningState.scan.latestReplyModel).toBe("anthropic/claude-sonnet-5-5");

    // Mitigation 6: transcript-seq produces exact full-file seq with 0 sync full-file scans.
    const expectedPriorSeq = fullControl.getEntries().filter((entry) => isTranscriptSeqEntry(entry)).length;
    installSessionTranscriptSeqTracker(tailOpen.manager);
    const appendedId = tailOpen.manager.appendMessage({ role: "user", content: "next turn", timestamp: 20_000 });
    expect(getSessionTranscriptSeqForEntry(tailOpen.manager, appendedId)).toBe(expectedPriorSeq + 1);
    expect(getSessionTranscriptSeqSeedCacheStatsForTest().fullScans).toBe(0);
  });

  it("advances pre-compaction metadata incrementally across a new compaction and refuses rewrite if tail boundary shifts", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "incremental-compaction.jsonl");
    const boundaries: CompactionBoundaries = {
      contextWindowTokens: 200_000,
      warningBoundaryTokens: 160_000,
      compactionTriggerTokens: 180_000,
    } as CompactionBoundaries;

    writeJsonl(file, [
      { type: "session", version: 3, id: "s-inc", timestamp: "2026-12-01T00:00:00Z", cwd: dir },
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-01T00:00:01Z",
        message: { role: "user", content: "old" },
      },
      {
        type: "message",
        id: "u2",
        parentId: "u1",
        timestamp: "2026-12-01T00:00:02Z",
        message: { role: "user", content: "kept1" },
      },
      {
        type: "compaction",
        id: "c1",
        parentId: "u2",
        timestamp: "2026-12-01T00:00:03Z",
        summary: "s1",
        firstKeptEntryId: "u2",
        tokensBefore: 50_000,
      },
      {
        type: "message",
        id: "done-1",
        parentId: "c1",
        timestamp: "2026-12-01T00:00:04Z",
        message: makeSystemMessage({
          type: "compaction",
          data: { source: "compaction", event: "status", state: "completed", operationId: "op-1" },
        }),
      },
    ]);

    await repairSessionFileIfNeeded({ sessionFile: file });
    const first = await openSessionManagerOffLoop(file, "turn:session-load", { preferCompactedTail: true });
    expect(first.path).toBe("tail");

    // Append a generation-2 context-notice (mark 60), agent request, kept2, compaction c2, completed op-2.
    first.manager.appendMessage(
      makeSystemMessage({
        type: "context-notice",
        data: { generation: "op-1:anthropic/claude-sonnet-5-5", model: "anthropic/claude-sonnet-5-5", mark: 60 },
      }),
    );
    first.manager.appendMessage(
      makeSystemMessage({
        type: "compaction",
        data: {
          source: "compaction",
          event: "status",
          state: "requested",
          operationId: "op-2",
          requestSource: "agent",
        },
      }),
    );
    const kept2Id = first.manager.appendMessage({ role: "user", content: "kept2", timestamp: 30_000 });
    first.manager.appendCompaction("s2", kept2Id, 160_000);
    first.manager.appendMessage(
      makeSystemMessage({
        type: "compaction",
        data: { source: "compaction", event: "status", state: "completed", operationId: "op-2" },
      }),
    );

    // Warm incremental repair advances metadata without a full scan.
    await repairSessionFileIfNeeded({ sessionFile: file });
    const second = await openSessionManagerOffLoop(file, "turn:session-load", { preferCompactedTail: true });
    expect(second.path).toBe("tail");
    expect(second.manager.getEntries().length).toBe(3); // kept2 + c2 + done-2

    const fullAfter = SessionManager.open(file);
    expect(
      resolveCompactionWarningRuntimeState({
        sessionManager: second.manager,
        transcriptPath: file,
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        boundaries,
      }),
    ).toEqual(
      resolveCompactionWarningRuntimeState({
        sessionManager: fullAfter,
        transcriptPath: file,
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        boundaries,
      }),
    );

    // If someone corrupts/removes the tail boundary entry before _rewriteFile, rehydration throws instead of truncating disk.
    const bytesBeforeCorruption = fs.readFileSync(file);
    const internals = second.manager as unknown as { fileEntries: unknown[]; _rewriteFile: () => void };
    internals.fileEntries.splice(1, 1);
    expect(() => internals._rewriteFile()).toThrow(/tail boundary entry/i);
    expect(fs.readFileSync(file).equals(bytesBeforeCorruption)).toBe(true);
  });
});
