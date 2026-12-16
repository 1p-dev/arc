import { describe, expect, it } from "vitest";
import type { OperatorInboxThreadResult } from "../../../../runtime/src/channels/operator/inbox-conversation-contract";
import { entryOfferOf, entryOptions, entryRowOf, entryThreadRows, isEntrySettled } from "./inbox-entry-thread";

const thread = (over: Partial<OperatorInboxThreadResult> = {}): OperatorInboxThreadResult => ({
  id: "req-1",
  revision: 2,
  unread: false,
  body: null,
  messages: [],
  ...over,
});

const pending = {
  id: "req-1",
  status: "pending",
  question: "Merge the composer queue fix into main?",
  options: ["Merge", "Hold"],
  recommendation: "Merge",
  createdAt: "2026-12-16T12:00:00.000Z",
  source: { kind: "agent", agentId: "planner", sessionKey: "agent:planner:main" },
};

describe("entryThreadRows", () => {
  it("draws the body first, as the agent's opening message with its cards, then the thread", () => {
    const rows = entryThreadRows(
      thread({
        request: pending,
        body: { markdown: "**I recommend Merge.**", uiIds: ["ui_abc", "not-a-card"] },
        messages: [
          { id: "m1", role: "operator", at: "2026-12-16T12:05:00.000Z", parts: [{ type: "text", text: "Does it change typing?" }] },
          { id: "m2", role: "agent", at: "2026-12-16T12:06:00.000Z", parts: [{ type: "text", text: "No." }] },
        ],
      }),
    );
    expect(rows.map((r) => [r.role, r.messageId])).toEqual([
      ["assistant", "inbox-body:req-1"],
      ["user", "inbox-thread:m1"],
      ["assistant", "inbox-thread:m2"],
    ]);
    expect(rows[0].content).toEqual([
      { type: "text", text: "**I recommend Merge.**" },
      { type: "toolCall", id: "inbox-body:ui_abc", name: "ui_show", arguments: { uiId: "ui_abc" } },
      { type: "tool_result", tool_use_id: "inbox-body:ui_abc", content: JSON.stringify({ uiId: "ui_abc" }) },
    ]);
    expect(rows[0].createdAt?.toISOString()).toBe("2026-12-16T12:00:00.000Z");
  });

  it("opens an entry with no body on its question and one-liner, as the agent's first row", () => {
    const rows = entryThreadRows(thread({ request: { ...pending, tagline: "One line that says why." } }));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ role: "assistant", content: [{ type: "text", text: `**${pending.question}**\n\nOne line that says why.` }] });
    // With no copy of the entry in the thread, the list's copy gives the words.
    const fromList = entryThreadRows(thread({ request: undefined }), { ...pending, tagline: "From the list." });
    expect(fromList[0]).toMatchObject({ content: [{ type: "text", text: `**${pending.question}**\n\nFrom the list.` }] });
  });

  it("has no row at all only when there is nothing to say, or no thread yet", () => {
    expect(entryThreadRows(thread({ request: { ...pending, question: "", tagline: "" } }))).toEqual([]);
    expect(entryThreadRows(null)).toEqual([]);
  });
});

describe("what an entry offers", () => {
  it("settles as Live arc did: any status but pending, or an answer or dismissal stamped", () => {
    expect(isEntrySettled({ status: "pending" })).toBe(false);
    expect(isEntrySettled({ status: "answered" })).toBe(true);
    expect(isEntrySettled({ status: "pending", answeredAt: "2026-12-16T12:00:00Z" })).toBe(true);
    expect(isEntrySettled({ dismissedAt: "2026-12-16T12:00:00Z" })).toBe(true);
    expect(isEntrySettled(null)).toBe(false);
  });

  it("reads options from strings or labelled objects, once each", () => {
    expect(entryOptions({ options: ["Merge", { label: "Hold" }, "Merge", "", { nope: 1 }] })).toEqual(["Merge", "Hold"]);
  });

  it("offers the bar and the composer on an open entry with someone to reply to", () => {
    const offer = entryOfferOf(thread({ replyTarget: { agentId: "planner", agentName: "Planner", live: true } }), pending);
    expect(offer).toMatchObject({ settled: false, forOthers: false, canReply: true, showBar: true, canExplain: true, options: ["Merge", "Hold"] });
  });

  it("offers choices but no reply when the entry has no one to reply to", () => {
    const offer = entryOfferOf(thread(), pending);
    expect(offer).toMatchObject({ canReply: false, showBar: true, canExplain: false });
  });

  it("offers nothing to answer on a settled entry or one waiting on others", () => {
    const target = { replyTarget: { agentId: "planner", agentName: "Planner", live: true } };
    expect(entryOfferOf(thread(target), { ...pending, status: "answered" })).toMatchObject({ settled: true, canReply: false, showBar: false });
    const others = { ...pending, tags: ["recipient:other"], recipientDisplayName: "Sam" };
    expect(entryOfferOf(thread(target), others)).toMatchObject({ forOthers: true, canReply: false, showBar: false });
  });
});

describe("entryRowOf", () => {
  it("makes the header's row from the thread's own copy of the entry", () => {
    const open = entryRowOf(thread({ request: pending }), null, Date.parse("2026-12-16T12:10:00Z"));
    expect(open.waiting?.subject).toBe("Merge the composer queue fix into main?");
    expect(open.history).toBeNull();
    const settled = entryRowOf(thread({ request: { ...pending, status: "answered", answer: "Merge", answeredAt: "2026-12-16T12:20:00Z" } }), null);
    expect(settled.waiting).toBeNull();
    expect(settled.history?.outcomeKind).toBe("answered");
  });
});
