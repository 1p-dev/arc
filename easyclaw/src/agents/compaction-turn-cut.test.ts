import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  CompactionPreparation,
  CompactionSettings,
} from "@earendil-works/pi-coding-agent/core/compaction/compaction";
import type { SessionEntry } from "@earendil-works/pi-coding-agent/core/session-manager";
import { describe, expect, it } from "vitest";
import {
  applyForcedCompactionTurnCut,
  collectCompactionBranchTurns,
  estimateCompactionBranchSuffixTokens,
} from "./compaction-turn-cut.js";
import { makeAgentAssistantMessage } from "./test-helpers/agent-message-fixtures.js";

function messageEntry(id: string, parentId: string | null, message: AgentMessage): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-08-02T00:00:00.000Z",
    message,
  };
}

function preparation(): CompactionPreparation {
  return {
    firstKeptEntryId: "a-2",
    messagesToSummarize: [],
    turnPrefixMessages: [],
    isSplitTurn: true,
    tokensBefore: 500,
    fileOps: { read: new Set(), edited: new Set(), written: new Set() },
    settings: { enabled: true, reserveTokens: 20_000, keepRecentTokens: 20_000 },
  } satisfies CompactionPreparation & { settings: CompactionSettings };
}

describe("complete-turn compaction branch cut", () => {
  it("collects only complete raw turns and measures the exact retained suffix", () => {
    const entries: SessionEntry[] = [
      messageEntry("u-1", null, { role: "user", content: "first ask", timestamp: 1 }),
      messageEntry(
        "a-1",
        "u-1",
        makeAgentAssistantMessage({
          content: [{ type: "text", text: "first answer" }],
          timestamp: 2,
        }),
      ),
      messageEntry("u-2", "a-1", { role: "user", content: "second ask", timestamp: 3 }),
      messageEntry(
        "a-2",
        "u-2",
        makeAgentAssistantMessage({
          content: [{ type: "text", text: "second answer" }],
          timestamp: 4,
        }),
      ),
      messageEntry("u-3", "a-2", { role: "user", content: "incomplete ask", timestamp: 5 }),
    ];

    const turns = collectCompactionBranchTurns(entries);
    expect(turns.map((turn) => turn.turnId)).toEqual(["u-1", "u-2"]);
    expect(
      estimateCompactionBranchSuffixTokens({
        entries,
        firstKeptEntryIndex: turns[1]?.startEntryIndex ?? -1,
      }),
    ).toBeGreaterThan(turns[1]?.tokens ?? 0);
  });

  it("rebuilds the summarized prefix at the selected user entry without splitting a turn", () => {
    const firstUser = { role: "user", content: "first ask", timestamp: 1 } as AgentMessage;
    const firstAssistant = {
      role: "assistant",
      content: [{ type: "text", text: "first answer" }],
      timestamp: 2,
    } as AgentMessage;
    const secondUser = { role: "user", content: "second ask", timestamp: 3 } as AgentMessage;
    const entries: SessionEntry[] = [
      messageEntry("u-1", null, firstUser),
      messageEntry("a-1", "u-1", firstAssistant),
      messageEntry("u-2", "a-1", secondUser),
      messageEntry(
        "a-2",
        "u-2",
        makeAgentAssistantMessage({
          content: [{ type: "text", text: "second answer" }],
          timestamp: 4,
        }),
      ),
    ];

    const result = applyForcedCompactionTurnCut({
      preparation: preparation(),
      branchEntries: entries,
      firstKeptEntryId: "u-2",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.preparation.firstKeptEntryId).toBe("u-2");
    expect(result.preparation.isSplitTurn).toBe(false);
    expect(result.preparation.turnPrefixMessages).toEqual([]);
    expect(result.preparation.messagesToSummarize).toEqual([firstUser, firstAssistant]);
    expect(result.preparation.messagesToSummarize[0]).toBe(firstUser);
    expect(result.preparation.messagesToSummarize[1]).toBe(firstAssistant);
  });

  it("fails closed when the forced entry is not a user turn start", () => {
    const entries: SessionEntry[] = [
      messageEntry("u-1", null, { role: "user", content: "ask", timestamp: 1 }),
      messageEntry(
        "a-1",
        "u-1",
        makeAgentAssistantMessage({
          content: [{ type: "text", text: "answer" }],
          timestamp: 2,
        }),
      ),
    ];
    expect(
      applyForcedCompactionTurnCut({
        preparation: preparation(),
        branchEntries: entries,
        firstKeptEntryId: "a-1",
      }),
    ).toEqual({ ok: false, reason: "forced_cut_not_turn_start" });
  });
});
