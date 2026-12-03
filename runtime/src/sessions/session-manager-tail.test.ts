import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompactionBoundaries } from "../agents/compaction-boundaries.js";
import { resolveCompactionWarningRuntimeState } from "../agents/compaction-warning.js";
import { sanitizeSessionHistory } from "../agents/pi-embedded-runner/google.js";
import { repairSessionFileIfNeeded, resetSessionFileRepairWatermarkForTests } from "../agents/session-file-repair.js";
import { openSessionManagerOffLoop } from "./session-manager-open.js";
import { isTailLoadedSessionManager, resetTranscriptPreCompactionMetadataForTests } from "./session-manager-tail.js";
import { isTranscriptSeqEntry } from "./transcript-records.js";
import {
  getSessionTranscriptSeqForEntry,
  getSessionTranscriptSeqSeedCacheStatsForTest,
  installSessionTranscriptSeqTracker,
  resetSessionTranscriptSeqSeedCacheForTest,
} from "./transcript-seq.js";

const loopHolderSpies = vi.hoisted(() => ({
  recordLoopHolder: vi.fn<(name: string, durationMs: number) => void>(),
}));

vi.mock("../infra/loop-holders.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/loop-holders.js")>();
  return {
    ...actual,
    recordLoopHolder: (name: string, durationMs: number) => {
      loopHolderSpies.recordLoopHolder(name, durationMs);
      actual.recordLoopHolder(name, durationMs);
    },
  };
});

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
  loopHolderSpies.recordLoopHolder.mockClear();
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
    // Clear repair's recordLoopHolder call and assert directly on the spy rather
    // than the global registry, which drops 0 ms holds and is drained by timers.
    loopHolderSpies.recordLoopHolder.mockClear();
    const opened = await openSessionManagerOffLoop(file, "turn:session-load", { preferCompactedTail: true });

    expect(opened.path).toBe("tail");
    expect(opened.tailFallbackReason).toBeUndefined();
    expect(isTailLoadedSessionManager(opened.manager)).toBe(true);
    expect(opened.manager.getEntries().length).toBe(26);
    expect(control.getEntries().length).toBe(66);
    expect(opened.manager.getLeafId()).toBe(control.getLeafId());
    expect(opened.manager.buildSessionContext().messages).toEqual(control.buildSessionContext().messages);
    expect(loopHolderSpies.recordLoopHolder).toHaveBeenCalledWith("turn:session-load:tail", opened.loopMs);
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

  it("never mints an 8-hex entry ID that already exists before the tail (prevents full-open cycle)", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "id-collision.jsonl");
    writeJsonl(file, [
      { type: "session", version: 3, id: "s-col", timestamp: "2026-12-01T00:00:00Z", cwd: dir },
      {
        type: "message",
        id: "deadbeef",
        parentId: null,
        timestamp: "2026-12-01T00:00:01Z",
        message: { role: "user", content: "pre-tail root" },
      },
      {
        type: "message",
        id: "11111111",
        parentId: "deadbeef",
        timestamp: "2026-12-01T00:00:02Z",
        message: makeAssistantMessage({ text: "pre-tail child" }),
      },
      {
        type: "message",
        id: "22222222",
        parentId: "11111111",
        timestamp: "2026-12-01T00:00:03Z",
        message: { role: "user", content: "kept" },
      },
      {
        type: "compaction",
        id: "33333333",
        parentId: "22222222",
        timestamp: "2026-12-01T00:00:04Z",
        summary: "sum",
        firstKeptEntryId: "22222222",
        tokensBefore: 50_000,
      },
      {
        type: "message",
        id: "44444444",
        parentId: "33333333",
        timestamp: "2026-12-01T00:00:05Z",
        message: makeAssistantMessage({ text: "post" }),
      },
    ]);

    await repairSessionFileIfNeeded({ sessionFile: file });
    const opened = await openSessionManagerOffLoop(file, "turn:session-load", { preferCompactedTail: true });
    expect(opened.path).toBe("tail");
    expect(opened.manager.getEntry("deadbeef")).toBeUndefined();

    // Install transcript-seq tracker AFTER tail-open (same order as production).
    installSessionTranscriptSeqTracker(opened.manager);

    const req = createRequire(import.meta.url);
    const cjsCrypto = req("node:crypto") as { randomUUID: () => string };
    const originalRandomUUID = cjsCrypto.randomUUID;
    let calls = 0;
    cjsCrypto.randomUUID = () => {
      calls += 1;
      if (calls === 1) {
        return "deadbeef-0000-4000-8000-000000000001";
      }
      return "f7e4afb3-0000-4000-8000-000000000002";
    };
    syncBuiltinESMExports();
    let appendedId: string;
    try {
      appendedId = opened.manager.appendMessage({
        role: "user",
        content: "new turn after collision",
        timestamp: 50_000,
      });
    } finally {
      cjsCrypto.randomUUID = originalRandomUUID;
      syncBuiltinESMExports();
    }

    expect(appendedId).toBe("f7e4afb3");
    expect(opened.manager.getLeafId()).toBe("f7e4afb3");
    expect(getSessionTranscriptSeqForEntry(opened.manager, appendedId)).toBe(6);
    expect(getSessionTranscriptSeqSeedCacheStatsForTest().fullScans).toBe(0);

    // On disk, "deadbeef" appears only once, and a full reopen walks the branch cleanly with no cycle.
    const lines = fs
      .readFileSync(file, "utf-8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id?: string });
    expect(lines.filter((entry) => entry.id === "deadbeef")).toHaveLength(1);
    expect(lines.filter((entry) => entry.id === "f7e4afb3")).toHaveLength(1);

    const reopenedFull = SessionManager.open(file);
    const fullBranch = reopenedFull.getBranch();
    expect(fullBranch).toHaveLength(6);
    expect(fullBranch[0]?.id).toBe("deadbeef");
    expect(fullBranch.at(-1)?.id).toBe("f7e4afb3");
  });

  it("computes pre-compaction metadata along the active branch only (ignores abandoned rewinds and malformed warnings)", async () => {
    const dir = makeTempDir();
    const boundaries: CompactionBoundaries = {
      contextWindowTokens: 200_000,
      warningBoundaryTokens: 160_000,
      compactionTriggerTokens: 180_000,
    } as CompactionBoundaries;

    // Case A: abandoned pre-compaction branch has warning, notice (90), thinking_level_change, and agent request;
    // active branch rewinds before them and has none.
    const fileA = path.join(dir, "rewind-clean.jsonl");
    writeJsonl(fileA, [
      { type: "session", version: 3, id: "s-rw-a", timestamp: "2026-12-01T00:00:00Z", cwd: dir },
      {
        type: "message",
        id: "u0",
        parentId: null,
        timestamp: "2026-12-01T00:00:01Z",
        message: { role: "user", content: "root" },
      },
      // Abandoned branch off u0:
      {
        type: "thinking_level_change",
        id: "ab-t",
        parentId: "u0",
        timestamp: "2026-12-01T00:00:02Z",
        thinkingLevel: "high",
      },
      {
        type: "message",
        id: "ab-cn",
        parentId: "ab-t",
        timestamp: "2026-12-01T00:00:03Z",
        message: makeSystemMessage({
          type: "context-notice",
          data: { generation: "none:anthropic/claude-sonnet-5-5", model: "anthropic/claude-sonnet-5-5", mark: 90 },
        }),
      },
      {
        type: "message",
        id: "ab-cw",
        parentId: "ab-cn",
        timestamp: "2026-12-01T00:00:04Z",
        message: makeSystemMessage({
          type: "compaction-warning",
          data: { generation: "g-abandoned:anthropic/claude-sonnet-5-5", model: "anthropic/claude-sonnet-5-5" },
        }),
      },
      // Active branch rewinds to u0:
      {
        type: "message",
        id: "live-u1",
        parentId: "u0",
        timestamp: "2026-12-01T00:01:00Z",
        message: { role: "user", content: "rewound" },
      },
      {
        type: "message",
        id: "kept-u2",
        parentId: "live-u1",
        timestamp: "2026-12-01T00:01:01Z",
        message: { role: "user", content: "kept" },
      },
      {
        type: "compaction",
        id: "cmp-1",
        parentId: "kept-u2",
        timestamp: "2026-12-01T00:01:02Z",
        summary: "sum",
        firstKeptEntryId: "kept-u2",
        tokensBefore: 50_000,
      },
      {
        type: "message",
        id: "done-1",
        parentId: "cmp-1",
        timestamp: "2026-12-01T00:01:03Z",
        message: makeSystemMessage({
          type: "compaction",
          data: { source: "compaction", event: "status", state: "completed", operationId: "op-1" },
        }),
      },
    ]);

    await repairSessionFileIfNeeded({ sessionFile: fileA });
    const fullA = SessionManager.open(fileA);
    const tailA = await openSessionManagerOffLoop(fileA, "turn:session-load", { preferCompactedTail: true });
    expect(tailA.path).toBe("tail");
    expect(
      resolveCompactionWarningRuntimeState({
        sessionManager: tailA.manager,
        transcriptPath: fileA,
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        boundaries,
      }),
    ).toEqual(
      resolveCompactionWarningRuntimeState({
        sessionManager: fullA,
        transcriptPath: fileA,
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        boundaries,
      }),
    );
    expect(
      resolveCompactionWarningRuntimeState({
        sessionManager: tailA.manager,
        transcriptPath: fileA,
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        boundaries,
      }).scan.latestWarning,
    ).toBeUndefined();
    // Abandoned thinking_level_change must NOT suppress a real appendThinkingLevelChange on the active branch.
    const sizeBeforeA = fs.statSync(fileA).size;
    tailA.manager.appendThinkingLevelChange("low");
    expect(fs.statSync(fileA).size).toBeGreaterThan(sizeBeforeA);

    // Case B: a malformed newer compaction-warning does not clobber an older valid one.
    const fileB = path.join(dir, "malformed-warning.jsonl");
    writeJsonl(fileB, [
      { type: "session", version: 3, id: "s-rw-b", timestamp: "2026-12-01T00:00:00Z", cwd: dir },
      {
        type: "message",
        id: "cw-valid",
        parentId: null,
        timestamp: "2026-12-01T00:00:01Z",
        message: makeSystemMessage({
          type: "compaction-warning",
          data: { generation: "g-valid:anthropic/claude-sonnet-5-5", model: "anthropic/claude-sonnet-5-5" },
        }),
      },
      {
        type: "message",
        id: "cw-bad",
        parentId: "cw-valid",
        timestamp: "2026-12-01T00:00:02Z",
        message: makeSystemMessage({
          type: "compaction-warning",
          data: { generation: "", model: "anthropic/claude-sonnet-5-5" },
        }),
      },
      {
        type: "message",
        id: "kept-u2",
        parentId: "cw-bad",
        timestamp: "2026-12-01T00:01:00Z",
        message: { role: "user", content: "kept" },
      },
      {
        type: "compaction",
        id: "cmp-1",
        parentId: "kept-u2",
        timestamp: "2026-12-01T00:01:01Z",
        summary: "sum",
        firstKeptEntryId: "kept-u2",
        tokensBefore: 50_000,
      },
    ]);

    await repairSessionFileIfNeeded({ sessionFile: fileB });
    const fullB = SessionManager.open(fileB);
    const tailB = await openSessionManagerOffLoop(fileB, "turn:session-load", { preferCompactedTail: true });
    expect(tailB.path).toBe("tail");
    const warnTailB = resolveCompactionWarningRuntimeState({
      sessionManager: tailB.manager,
      transcriptPath: fileB,
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      boundaries,
    });
    const warnFullB = resolveCompactionWarningRuntimeState({
      sessionManager: fullB,
      transcriptPath: fileB,
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      boundaries,
    });
    expect(warnTailB).toEqual(warnFullB);
    expect(warnTailB.scan.latestWarning).toEqual({
      generation: "g-valid:anthropic/claude-sonnet-5-5",
      model: "anthropic/claude-sonnet-5-5",
    });
  });

  it("skips reverse tail scan completely on uncompacted chats when repair watermark is warm (no double parse)", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "uncompacted-large.jsonl");
    const pad = "x".repeat(4000);
    const entries: Record<string, unknown>[] = [
      { type: "session", version: 3, id: "s-uncompacted", timestamp: "2026-12-01T00:00:00Z", cwd: dir },
    ];
    let prevId: string | null = null;
    for (let i = 1; i <= 40; i++) {
      const id = i.toString(16).padStart(8, "0");
      entries.push({
        type: "message",
        id,
        parentId: prevId,
        timestamp: "2026-12-01T00:00:01Z",
        message: { role: "user", content: `msg ${i} ${pad}` },
      });
      prevId = id;
    }
    writeJsonl(file, entries);

    await repairSessionFileIfNeeded({ sessionFile: file });

    const countBytesRead = async (preferCompactedTail: boolean) => {
      let bytesReadTotal = 0;
      const realOpen = fsPromises.open.bind(fsPromises);
      const spy = vi.spyOn(fsPromises, "open").mockImplementation((async (...args: Parameters<typeof realOpen>) => {
        const handle = await realOpen(...args);
        if (String(args[0]) !== file) {
          return handle;
        }
        const realRead = handle.read.bind(handle) as (...readArgs: unknown[]) => Promise<{ bytesRead: number }>;
        handle.read = (async (...readArgs: unknown[]) => {
          const res = await realRead(...readArgs);
          bytesReadTotal += res.bytesRead;
          return res;
        }) as typeof handle.read;
        return handle;
      }) as typeof fsPromises.open);
      try {
        const res = await openSessionManagerOffLoop(file, "turn:session-load", { preferCompactedTail });
        return { res, bytesReadTotal };
      } finally {
        spy.mockRestore();
      }
    };

    const baseline = await countBytesRead(false);
    const optedIn = await countBytesRead(true);
    expect(optedIn.res.path).toBe("preloaded");
    expect(optedIn.res.tailFallbackReason).toBe("no_compaction");
    expect(optedIn.bytesReadTotal).toBe(baseline.bytesReadTotal);
  });

  it("falls back with file_changed_under_read when an append lands mid-tail-scan", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "mid-scan-append.jsonl");
    const pad = "café ".repeat(1200);
    const entries: Record<string, unknown>[] = [
      { type: "session", version: 3, id: "s-mid", timestamp: "2026-12-01T00:00:00Z", cwd: dir },
      {
        type: "message",
        id: "00000001",
        parentId: null,
        timestamp: "2026-12-01T00:00:01Z",
        message: { role: "user", content: `pre ${pad}` },
      },
      {
        type: "message",
        id: "00000002",
        parentId: "00000001",
        timestamp: "2026-12-01T00:00:02Z",
        message: { role: "user", content: `kept ${pad}` },
      },
      {
        type: "compaction",
        id: "00000003",
        parentId: "00000002",
        timestamp: "2026-12-01T00:00:03Z",
        summary: "sum",
        firstKeptEntryId: "00000002",
        tokensBefore: 50_000,
      },
    ];
    let prevId = "00000003";
    for (let i = 4; i <= 30; i++) {
      const id = i.toString(16).padStart(8, "0");
      entries.push({
        type: "message",
        id,
        parentId: prevId,
        timestamp: "2026-12-01T00:00:04Z",
        message: { role: "user", content: `tail ${i} ${pad}` },
      });
      prevId = id;
    }
    writeJsonl(file, entries);
    await repairSessionFileIfNeeded({ sessionFile: file });

    let injected = false;
    const realOpen = fsPromises.open.bind(fsPromises);
    const spy = vi.spyOn(fsPromises, "open").mockImplementation((async (...args: Parameters<typeof realOpen>) => {
      const handle = await realOpen(...args);
      if (String(args[0]) !== file) {
        return handle;
      }
      const realRead = handle.read.bind(handle) as (...readArgs: unknown[]) => Promise<unknown>;
      let reads = 0;
      handle.read = (async (...readArgs: unknown[]) => {
        reads += 1;
        if (!injected && reads === 2) {
          injected = true;
          fs.appendFileSync(
            file,
            `${JSON.stringify({
              type: "message",
              id: "feedface",
              parentId: prevId,
              timestamp: "2026-12-01T00:05:00Z",
              message: { role: "user", content: "late concurrent append" },
            })}\n`,
          );
        }
        return realRead(...readArgs);
      }) as typeof handle.read;
      return handle;
    }) as typeof fsPromises.open);

    let opened: Awaited<ReturnType<typeof openSessionManagerOffLoop>>;
    try {
      opened = await openSessionManagerOffLoop(file, "turn:session-load", { preferCompactedTail: true });
    } finally {
      spy.mockRestore();
    }

    expect(injected).toBe(true);
    expect(opened.tailFallbackReason).toBe("file_changed_under_read");
    expect(opened.path).toBe("preloaded");
    expect(opened.manager.getLeafId()).toBe("feedface");
    expect(opened.manager.getEntries()).toEqual(SessionManager.open(file).getEntries());
  });
});
