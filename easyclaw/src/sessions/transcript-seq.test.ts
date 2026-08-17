import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { describe, expect, it, vi } from "vitest";
import {
  getSessionTranscriptSeqForEntry,
  installSessionTranscriptSeqTracker,
} from "./transcript-seq.js";

describe("session transcript sequence tracker", () => {
  it("tracks every raw sequence entry kind without rescanning normal appends", () => {
    const sessionManager = SessionManager.inMemory();
    const getEntries = vi.spyOn(sessionManager, "getEntries");

    installSessionTranscriptSeqTracker(sessionManager);
    installSessionTranscriptSeqTracker(sessionManager);

    const messageId = sessionManager.appendMessage({
      role: "user",
      content: "hello",
      timestamp: 1,
    });
    expect(getSessionTranscriptSeqForEntry(sessionManager, messageId)).toBe(1);

    const compactionId = sessionManager.appendCompaction("summary", messageId, 100);
    expect(getSessionTranscriptSeqForEntry(sessionManager, compactionId)).toBe(2);

    const modelChangeId = sessionManager.appendModelChange("openai", "gpt-5.4");
    expect(getSessionTranscriptSeqForEntry(sessionManager, modelChangeId)).toBe(3);

    const thinkingChangeId = sessionManager.appendThinkingLevelChange("high");
    expect(getSessionTranscriptSeqForEntry(sessionManager, thinkingChangeId)).toBe(4);

    const modelSnapshotId = sessionManager.appendCustomEntry("model-snapshot", {
      provider: "anthropic",
      modelId: "claude-sonnet-4-5",
    });
    expect(getSessionTranscriptSeqForEntry(sessionManager, modelSnapshotId)).toBe(5);

    const thinkingSnapshotId = sessionManager.appendCustomEntry("thinking-snapshot", {
      thinkingLevel: "medium",
    });
    expect(getSessionTranscriptSeqForEntry(sessionManager, thinkingSnapshotId)).toBe(6);

    const midTurnMessageId = sessionManager.appendCustomMessageEntry(
      "openclaw.mid_turn_message",
      "internal context",
      false,
      { displayText: "Visible update" },
    );
    expect(getSessionTranscriptSeqForEntry(sessionManager, midTurnMessageId)).toBe(7);

    const unrelatedCustomId = sessionManager.appendCustomEntry("openclaw:prompt-error", {});
    expect(getSessionTranscriptSeqForEntry(sessionManager, unrelatedCustomId)).toBeUndefined();

    const hiddenMidTurnId = sessionManager.appendCustomMessageEntry(
      "openclaw.mid_turn_message",
      "hidden",
      false,
      {},
    );
    expect(getSessionTranscriptSeqForEntry(sessionManager, hiddenMidTurnId)).toBeUndefined();

    const otherCustomMessageId = sessionManager.appendCustomMessageEntry(
      "openclaw.other",
      "other",
      true,
      { displayText: "Not a mid-turn message" },
    );
    expect(getSessionTranscriptSeqForEntry(sessionManager, otherCustomMessageId)).toBeUndefined();

    const sessionInfoId = sessionManager.appendSessionInfo("Test session");
    expect(getSessionTranscriptSeqForEntry(sessionManager, sessionInfoId)).toBeUndefined();

    const labelId = sessionManager.appendLabelChange(messageId, "start");
    expect(getSessionTranscriptSeqForEntry(sessionManager, labelId)).toBeUndefined();

    const branchSummaryId = sessionManager.branchWithSummary(messageId, "Alternate branch");
    expect(getSessionTranscriptSeqForEntry(sessionManager, branchSummaryId)).toBeUndefined();

    const finalMessageId = sessionManager.appendMessage({
      role: "user",
      content: "continue",
      timestamp: 2,
    });
    expect(getSessionTranscriptSeqForEntry(sessionManager, finalMessageId)).toBe(8);
    expect(getEntries).toHaveBeenCalledTimes(1);
  });

  it("seeds existing entries and resynchronizes after a session reset", () => {
    const sessionManager = SessionManager.inMemory();
    sessionManager.appendCustomEntry("model-snapshot", {});
    sessionManager.appendThinkingLevelChange("high");

    installSessionTranscriptSeqTracker(sessionManager);
    const firstMessageId = sessionManager.appendMessage({
      role: "user",
      content: "after markers",
      timestamp: 1,
    });
    expect(getSessionTranscriptSeqForEntry(sessionManager, firstMessageId)).toBe(3);

    sessionManager.newSession();
    const resetMessageId = sessionManager.appendMessage({
      role: "user",
      content: "new session",
      timestamp: 2,
    });
    expect(getSessionTranscriptSeqForEntry(sessionManager, resetMessageId)).toBe(1);
  });

  it("recovers exact sequences after a disk-backed session performs its initial flush", () => {
    const sessionDir = mkdtempSync(path.join(tmpdir(), "openclaw-transcript-seq-"));
    try {
      const sessionManager = SessionManager.create(process.cwd(), sessionDir);
      installSessionTranscriptSeqTracker(sessionManager);

      const userMessageId = sessionManager.appendMessage({
        role: "user",
        content: "hello",
        timestamp: 1,
      });
      // Pi deliberately keeps a new transcript in memory until the first
      // assistant row. An unflushed row does not have a durable sequence yet.
      expect(getSessionTranscriptSeqForEntry(sessionManager, userMessageId)).toBeUndefined();

      const assistantMessageId = sessionManager.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "hello back" }],
        api: "openai-responses",
        provider: "openclaw",
        model: "test",
        stopReason: "stop",
        timestamp: 2,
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
      });
      expect(getSessionTranscriptSeqForEntry(sessionManager, assistantMessageId)).toBe(2);

      const steeredMessageId = sessionManager.appendCustomMessageEntry(
        "openclaw.mid_turn_message",
        "internal context",
        false,
        { displayText: "Visible update" },
      );
      expect(getSessionTranscriptSeqForEntry(sessionManager, steeredMessageId)).toBe(3);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });
});
