import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  estimateTokens,
  type CompactionPreparation,
  type CompactionSettings,
} from "@earendil-works/pi-coding-agent/core/compaction/compaction";
import { sessionEntryToContextMessages, type SessionEntry } from "@earendil-works/pi-coding-agent/core/session-manager";
import { describe, expect, it } from "vitest";
import { MID_TURN_MESSAGE_CUSTOM_TYPE } from "../sessions/transcript-records.js";
import { resolveCompactionPolicy } from "./compaction-policy.js";
import {
  applyForcedCompactionTurnCut,
  collectCompactionBranchTurns,
  estimateCompactionBranchSuffixTokens,
  moveCompactionCut,
  resolveKeptPartStart,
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

/**
 * The continued conversation always opens with some of the old one, word for
 * word: about the configured size, and at least one of the model's replies
 * (operator, 2026-11-11). A cut that keeps less is moved back, within limits.
 */
describe("resolveKeptPartStart", () => {
  const text = (label: string, repeat = 80) => `${label} `.repeat(repeat);
  const user = (id: string) =>
    messageEntry(id, null, { role: "user", content: text(id), timestamp: 1 } as AgentMessage);
  const reply = (id: string, options: { calls?: string[]; noText?: boolean; stopReason?: "error" | "aborted" } = {}) =>
    messageEntry(
      id,
      null,
      makeAgentAssistantMessage({
        content: [
          ...(options.noText ? [] : [{ type: "text" as const, text: text(id) }]),
          ...(options.calls ?? []).map((callId) => ({
            type: "toolCall" as const,
            id: callId,
            name: "read",
            arguments: {},
          })),
        ],
        ...(options.calls?.length ? { stopReason: "toolUse" as const } : {}),
        ...(options.stopReason ? { stopReason: options.stopReason } : {}),
        timestamp: 1,
      }),
    );
  const result = (id: string, callId: string, repeat = 80) =>
    messageEntry(
      id,
      null,
      makeAgentToolResultMessage({
        toolCallId: callId,
        toolName: "read",
        content: [{ type: "text", text: text(id, repeat) }],
      }),
    );
  const statusEntry = (id: string) =>
    messageEntry(id, null, {
      role: "user",
      content: text(id),
      playerOneSystem: { kind: "status" },
      timestamp: 1,
    } as unknown as AgentMessage);
  const size = (entry: SessionEntry) => (entry.type === "message" ? estimateTokens(entry.message) : 0);
  const sizeOf = (entries: SessionEntry[], ...ids: string[]) =>
    ids.reduce((sum, id) => sum + size(entries.find((entry) => entry.id === id) as SessionEntry), 0);
  const start = (entries: SessionEntry[], firstKeptEntryId: string, keepTokens: number) =>
    resolveKeptPartStart({ entries, firstKeptEntryId, keepTokens });

  /** An earlier exchange, then an ask worked through with two tool steps, then a second ask and its reply. */
  const branch = (): SessionEntry[] => [
    user("u-0"),
    reply("a-0"),
    user("u-1"),
    reply("a-1", { calls: ["c1"] }),
    result("t-1", "c1"),
    reply("a-2", { calls: ["c2"], noText: true }),
    result("t-2", "c2"),
    reply("a-3"),
    user("u-2"),
    reply("a-4"),
  ];

  it("leaves a kept part alone when it already holds the minimum and a reply, so nothing is kept twice", () => {
    const entries = branch();
    expect(start(entries, "a-4", sizeOf(entries, "a-4"))).toEqual({
      firstKeptEntryId: "a-4",
      keptTokens: sizeOf(entries, "a-4"), // secret-scan-ok -- token count
    });
  });

  it("moves a smaller kept part back until it holds the minimum", () => {
    const entries = branch();
    expect(start(entries, "a-4", sizeOf(entries, "a-4") + 1)).toEqual({
      firstKeptEntryId: "u-2",
      keptTokens: sizeOf(entries, "a-4", "u-2"), // secret-scan-ok -- token count
    });
  });

  it("never starts on a tool result: it takes the reply that made the call", () => {
    const entries = branch();
    const moved = start(entries, "a-3", sizeOf(entries, "a-3", "u-2", "a-4") + 1);
    expect(moved.firstKeptEntryId).toBe("a-2");
  });

  it("never starts on the user's message between a call and its result", () => {
    // The operator steered while the second read was running.
    const entries = [...branch().slice(0, 6), user("u-s"), ...branch().slice(6)];
    const moved = start(entries, "a-3", sizeOf(entries, "a-3", "u-2", "a-4") + 1);
    expect(moved.firstKeptEntryId).toBe("a-2");
  });

  it("never starts on a status entry", () => {
    // The step before the status entry is a large read, so the walk ends there.
    const entries = [
      ...branch().slice(0, 7),
      reply("a-3", { calls: ["c3"] }),
      result("t-3", "c3", 4_000),
      statusEntry("s-1"),
      ...branch().slice(8),
    ];
    expect(start(entries, "a-4", sizeOf(entries, "a-4", "u-2") + 1)).toEqual({
      firstKeptEntryId: "u-2",
      keptTokens: sizeOf(entries, "a-4", "u-2"), // secret-scan-ok -- token count
      short: "growth_limit",
    });
  });

  it("counts a tool call as the agent's side of the conversation", () => {
    // One long run: every reply is a tool call with no text.
    const entries = [
      user("u-1"),
      reply("a-1", { calls: ["c1"], noText: true }),
      result("t-1", "c1"),
      reply("a-2", { calls: ["c2"], noText: true }),
      result("t-2", "c2"),
    ];
    expect(start(entries, "a-2", 1)).toEqual({ firstKeptEntryId: "a-2", keptTokens: sizeOf(entries, "a-2", "t-2") }); // secret-scan-ok -- token count
  });

  it("moves a kept part that holds only the user's side back to the reply before it", () => {
    const openTurn = branch().slice(0, 9); // ends on the second ask, not yet answered
    expect(start(openTurn, "u-2", sizeOf(openTurn, "u-2")).firstKeptEntryId).toBe("a-3");
  });

  it("does not count a failed reply as a reply, nor start on one", () => {
    const entries = [...branch().slice(0, 9), reply("a-failed", { stopReason: "error" })];
    expect(start(entries, "u-2", sizeOf(entries, "u-2")).firstKeptEntryId).toBe("a-3");
    const failedBefore = [...branch().slice(0, 8), reply("a-aborted", { stopReason: "aborted" }), user("u-2")];
    expect(start(failedBefore, "u-2", sizeOf(failedBefore, "u-2")).firstKeptEntryId).toBe("a-3");
  });

  it("does not take a step that would add more than four times the minimum", () => {
    // A large read sits just before the second ask.
    const entries = [
      ...branch().slice(0, 7),
      reply("a-3", { calls: ["c3"] }),
      result("t-3", "c3", 4_000),
      ...branch().slice(8),
    ];
    const keep = sizeOf(entries, "a-4", "u-2") + 1;
    expect(start(entries, "a-4", keep)).toEqual({
      firstKeptEntryId: "u-2",
      keptTokens: sizeOf(entries, "a-4", "u-2"), // secret-scan-ok -- token count
      short: "growth_limit",
    });
  });

  it("takes the one large step that carries a small kept part past the minimum", () => {
    // A large read just before the second ask, and a larger one long before, so half of the summarized part allows it.
    const entries = [
      user("u-x"),
      reply("a-x", { calls: ["cx"] }),
      result("t-x", "cx", 8_000),
      ...branch().slice(0, 7),
      reply("a-3", { calls: ["c3"] }),
      result("t-3", "c3", 4_000),
      ...branch().slice(8),
    ];
    const keep = sizeOf(entries, "t-3"); // the read alone is the minimum, so the step crosses it
    expect(start(entries, "a-4", keep)).toEqual({
      firstKeptEntryId: "a-3",
      keptTokens: sizeOf(entries, "a-4", "u-2", "t-3", "a-3"), // secret-scan-ok -- token count
    });
  });

  it("does not take a crossing step of more than four times the minimum", () => {
    const entries = [
      user("u-x"),
      reply("a-x", { calls: ["cx"] }),
      result("t-x", "cx", 8_000),
      ...branch().slice(0, 7),
      reply("a-3", { calls: ["c3"] }),
      result("t-3", "c3", 4_000),
      ...branch().slice(8),
    ];
    const keep = Math.floor(sizeOf(entries, "t-3", "a-3") / 4) - 1;
    expect(start(entries, "a-4", keep)).toMatchObject({ firstKeptEntryId: "u-2", short: "growth_limit" });
  });

  it("takes at most half of what the chosen cut would have summarized", () => {
    const entries = [user("u-1"), reply("a-1"), user("u-2"), reply("a-2")];
    expect(start(entries, "a-2", 1_000_000)).toEqual({
      firstKeptEntryId: "u-2",
      keptTokens: sizeOf(entries, "a-2", "u-2"), // secret-scan-ok -- token count
      short: "prefix_share_limit",
    });
  });

  it("always leaves the generation's first real message for the compaction to summarize", () => {
    // The generation opens mid-turn, on a tool step, after the session's setting entries.
    const head = {
      type: "model_change",
      id: "m-1",
      parentId: null,
      timestamp: "2026-08-02T00:00:00.000Z",
      provider: "p",
      modelId: "m",
    };
    const entries = [
      head as unknown as SessionEntry,
      reply("a-0", { calls: ["c0"], noText: true }),
      result("t-0", "c0", 1_000),
      user("u-1"),
      reply("a-1"),
    ];
    expect(start(entries, "a-1", 1_000_000)).toEqual({
      firstKeptEntryId: "a-1",
      keptTokens: sizeOf(entries, "a-1"), // secret-scan-ok -- token count
      short: "nothing_earlier",
    });
  });

  it("does not count an earlier compaction's summary as kept conversation, nor move past what it kept", () => {
    const earlier = {
      type: "compaction",
      id: "c-1",
      parentId: null,
      timestamp: "2026-08-02T00:00:00.000Z",
      summary: text("summary", 4_000),
      firstKeptEntryId: "k-1",
      tokensBefore: 1,
    } as unknown as SessionEntry;
    const entries = [user("u-0"), reply("a-0"), user("k-1"), reply("k-2"), earlier, user("u-3"), reply("a-3")];
    const kept = sizeOf(entries, "k-2", "u-3", "a-3");
    // Counted, the summary would meet this minimum. The only earlier start is
    // the earlier compaction's first kept entry, which must stay summarized.
    expect(start(entries, "k-2", kept + 1)).toEqual({
      firstKeptEntryId: "k-2",
      keptTokens: kept,
      short: "nothing_earlier",
    });
  });

  it("counts an image the user sent with no words, and may start there", () => {
    const image = messageEntry("img", null, {
      role: "user",
      content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
      timestamp: 1,
    } as AgentMessage);
    // An image is counted as Pi counts it, 1,200 tokens; a long first ask leaves room to take it.
    const longAsk = messageEntry("u-x", null, {
      role: "user",
      content: text("u-x", 2_000),
      timestamp: 1,
    } as AgentMessage);
    const entries = [longAsk, reply("a-0"), user("u-1"), reply("a-1"), image, reply("a-2")];
    expect(start(entries, "a-2", 400)).toEqual({
      firstKeptEntryId: "img",
      keptTokens: sizeOf(entries, "a-2", "img"), // secret-scan-ok -- token count
    });
  });

  it("counts steering the user sent mid-turn, which is stored as a custom message and is not a start", () => {
    const steering = {
      type: "custom_message",
      id: "steer",
      parentId: null,
      timestamp: "2026-08-02T00:00:00.000Z",
      customType: MID_TURN_MESSAGE_CUSTOM_TYPE,
      content: text("steer"),
      display: true,
      details: { displayText: text("steer") },
    } as unknown as SessionEntry;
    const entries = [user("u-0"), reply("a-0"), user("u-1"), reply("a-1"), steering, reply("a-2")];
    const steeringTokens = sessionEntryToContextMessages(steering).reduce( // secret-scan-ok -- token count
      (sum, message) => sum + estimateTokens(message),
      0,
    );
    expect(steeringTokens).toBeGreaterThan(0);
    // Uncounted, a-1 would fall one token short and the start would move on to u-1.
    expect(start(entries, "a-2", sizeOf(entries, "a-2", "a-1") + 1)).toEqual({
      firstKeptEntryId: "a-1",
      keptTokens: sizeOf(entries, "a-2", "a-1") + steeringTokens, // secret-scan-ok -- token count
    });
  });

  it("changes nothing for an entry that is not on the branch", () => {
    expect(start(branch(), "gone", 1)).toEqual({ firstKeptEntryId: "gone", keptTokens: 0 });
  });
});

describe("moveCompactionCut", () => {
  const entries: SessionEntry[] = [
    messageEntry("u-0", null, { role: "user", content: "earlier ask", timestamp: 1 }),
    messageEntry("a-0", "u-0", makeAgentAssistantMessage({ content: [{ type: "text", text: "earlier answer" }] })),
    messageEntry("u-1", "a-0", { role: "user", content: "one long run", timestamp: 2 }),
    messageEntry(
      "a-1",
      "u-1",
      makeAgentAssistantMessage({ content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }] }),
    ),
    messageEntry(
      "t-1",
      "a-1",
      makeAgentToolResultMessage({ toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "one" }] }),
    ),
    messageEntry(
      "a-2",
      "t-1",
      makeAgentAssistantMessage({ content: [{ type: "toolCall", id: "c2", name: "read", arguments: {} }] }),
    ),
    messageEntry(
      "t-2",
      "a-2",
      makeAgentToolResultMessage({ toolCallId: "c2", toolName: "read", content: [{ type: "text", text: "two" }] }),
    ),
    messageEntry("a-3", "t-2", makeAgentAssistantMessage({ content: [{ type: "text", text: "done" }] })),
  ];
  const message = (id: string) => (entries.find((entry) => entry.id === id) as { message: AgentMessage }).message;
  /** Pi's preparation for a cut inside the newest turn, before a-3. */
  const split = (): CompactionPreparation => ({
    ...preparation(),
    firstKeptEntryId: "a-3",
    messagesToSummarize: [message("u-0"), message("a-0")],
    turnPrefixMessages: ["u-1", "a-1", "t-1", "a-2", "t-2"].map(message),
    isSplitTurn: true,
  });

  it("keeps a split turn split while the new start is inside that turn", () => {
    const moved = moveCompactionCut({ preparation: split(), branchEntries: entries, firstKeptEntryId: "a-2" });
    expect(moved.ok).toBe(true);
    if (!moved.ok) {
      return;
    }
    expect(moved.preparation.firstKeptEntryId).toBe("a-2");
    expect(moved.preparation.isSplitTurn).toBe(true);
    expect(moved.preparation.messagesToSummarize).toEqual([message("u-0"), message("a-0")]);
    expect(moved.preparation.turnPrefixMessages).toEqual(["u-1", "a-1", "t-1"].map(message));
  });

  it("summarizes the whole history as one part when the new start is before the turn", () => {
    const moved = moveCompactionCut({ preparation: split(), branchEntries: entries, firstKeptEntryId: "a-0" });
    expect(moved.ok).toBe(true);
    if (!moved.ok) {
      return;
    }
    expect(moved.preparation.isSplitTurn).toBe(false);
    expect(moved.preparation.messagesToSummarize).toEqual([message("u-0")]);
    expect(moved.preparation.turnPrefixMessages).toEqual([]);
  });
});
