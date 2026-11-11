import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  CompactionPreparation,
  CompactionSettings,
} from "@earendil-works/pi-coding-agent/core/compaction/compaction";
import type { SessionEntry } from "@earendil-works/pi-coding-agent/core/session-manager";
import { describe, expect, it } from "vitest";
import { resolveCompactionPolicy } from "./compaction-policy.js";
import {
  applyForcedCompactionTurnCut,
  collectCompactionBranchTurns,
  estimateCompactionBranchSuffixTokens,
} from "./compaction-turn-cut.js";
import { makeAgentAssistantMessage, makeAgentToolResultMessage } from "./test-helpers/agent-message-fixtures.js";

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
  it("collects complete and pending raw turns and measures the exact retained suffix", () => {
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
    expect(turns.map((turn) => ({ turnId: turn.turnId, complete: turn.complete }))).toEqual([
      { turnId: "u-1", complete: true },
      { turnId: "u-2", complete: true },
      { turnId: "u-3", complete: false },
    ]);
    expect(
      estimateCompactionBranchSuffixTokens({
        entries,
        firstKeptEntryIndex: turns[1]?.startEntryIndex ?? -1,
      }),
    ).toBeGreaterThan(turns[1]?.tokens ?? 0);
  });

  it("keeps internal system inputs inside the surrounding external turn", () => {
    const entries: SessionEntry[] = [
      messageEntry("u-1", null, { role: "user", content: "first ask", timestamp: 1 }),
      messageEntry("time-1", "u-1", {
        role: "user",
        content: "[system] time: 2026-08-02T00:00:00Z [/system]",
        timestamp: 2,
        provenance: { kind: "internal_system" },
      } as AgentMessage),
      messageEntry(
        "a-1",
        "time-1",
        makeAgentAssistantMessage({
          content: [{ type: "text", text: "first answer" }],
          timestamp: 3,
        }),
      ),
      messageEntry("u-2", "a-1", { role: "user", content: "second ask", timestamp: 4 }),
      messageEntry(
        "a-2",
        "u-2",
        makeAgentAssistantMessage({
          content: [{ type: "text", text: "second answer" }],
          timestamp: 5,
        }),
      ),
    ];

    const turns = collectCompactionBranchTurns(entries);

    expect(turns.map((turn) => ({ turnId: turn.turnId, complete: turn.complete }))).toEqual([
      { turnId: "u-1", complete: true },
      { turnId: "u-2", complete: true },
    ]);
    expect(turns[0]?.tokens).toBeGreaterThan(0);
  });

  it("compacts an abandoned tool loop and keeps only the newest pending user", () => {
    const entries: SessionEntry[] = [
      messageEntry("u-0", null, { role: "user", content: "completed ask", timestamp: 1 }),
      messageEntry(
        "a-0",
        "u-0",
        makeAgentAssistantMessage({
          content: [{ type: "text", text: "completed answer" }],
          timestamp: 2,
        }),
      ),
      messageEntry("u-1", "a-0", { role: "user", content: "tool ask", timestamp: 3 }),
      messageEntry(
        "a-1",
        "u-1",
        makeAgentAssistantMessage({
          content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
          stopReason: "toolUse",
          timestamp: 4,
        }),
      ),
      messageEntry(
        "t-1",
        "a-1",
        makeAgentToolResultMessage({
          toolCallId: "call-1",
          toolName: "read",
          content: [{ type: "text", text: "tool result" }],
          timestamp: 5,
        }),
      ),
      messageEntry("u-2", "t-1", { role: "user", content: "pending steer", timestamp: 6 }),
    ];

    const turns = collectCompactionBranchTurns(entries);

    expect(turns.map((turn) => ({ turnId: turn.turnId, complete: turn.complete }))).toEqual([
      { turnId: "u-0", complete: true },
      { turnId: "u-1", complete: false },
      { turnId: "u-2", complete: false },
    ]);
    expect(
      resolveCompactionPolicy({
        contextWindowTokens: 32_000,
        configuredReserveTokens: 4_000,
        configuredKeepRecentTokens: 20_000,
        immutablePromptTokens: 4_000,
        compactableTurns: turns,
        force: false,
      }),
    ).toMatchObject({
      ok: true,
      // u-1 is an interrupted tool loop -- the operator steered before the
      // assistant closed it. It is history, so it compacts. Safe because the
      // toolCall and its toolResult both live inside u-1: the pair is
      // summarised together and the retained trail starts at a user message,
      // so no orphaned call survives the cut.
      cut: { throughTurnId: "u-1", compactedTurns: 2, retainedTurns: 1 },
    });
  });

  it("keeps a pending user as firstKept while summarizing the completed prefix", () => {
    const firstUser = { role: "user", content: "first ask", timestamp: 1 } as AgentMessage;
    const firstAssistant = makeAgentAssistantMessage({
      content: [{ type: "text", text: "first answer" }],
      timestamp: 2,
    });
    const pendingUser = { role: "user", content: "pending ask", timestamp: 3 } as AgentMessage;
    const entries: SessionEntry[] = [
      messageEntry("u-1", null, firstUser),
      messageEntry("a-1", "u-1", firstAssistant),
      messageEntry("u-2", "a-1", pendingUser),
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
    expect(result.preparation.messagesToSummarize).toEqual([firstUser, firstAssistant]);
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

  it("accepts a cut at one of the model's replies, in the middle of a turn", () => {
    const user = { role: "user", content: "ask", timestamp: 1 } as AgentMessage;
    const entries: SessionEntry[] = [
      messageEntry("u-1", null, user),
      messageEntry(
        "a-1",
        "u-1",
        makeAgentAssistantMessage({
          content: [{ type: "text", text: "answer" }],
          timestamp: 2,
        }),
      ),
    ];
    const result = applyForcedCompactionTurnCut({
      preparation: preparation(),
      branchEntries: entries,
      firstKeptEntryId: "a-1",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error(result.reason);
    }
    expect(result.preparation.firstKeptEntryId).toBe("a-1");
    expect(result.preparation.messagesToSummarize).toEqual([user]);
  });

  it("fails closed when the forced entry is a tool result, which must stay with its call", () => {
    const entries: SessionEntry[] = [
      messageEntry("u-1", null, { role: "user", content: "ask", timestamp: 1 }),
      messageEntry(
        "a-1",
        "u-1",
        makeAgentAssistantMessage({
          content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
          timestamp: 2,
        }),
      ),
      messageEntry("t-1", "a-1", {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "read",
        content: [{ type: "text", text: "out" }],
        isError: false,
        timestamp: 3,
      } as AgentMessage),
    ];
    expect(
      applyForcedCompactionTurnCut({
        preparation: preparation(),
        branchEntries: entries,
        firstKeptEntryId: "t-1",
      }),
    ).toEqual({ ok: false, reason: "forced_cut_not_a_cut_point" });
  });
});
