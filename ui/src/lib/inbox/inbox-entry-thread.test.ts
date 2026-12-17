import { describe, expect, it } from "vitest";
import type { OperatorInboxThreadResult } from "@/gateway/inbox-conversation-wire";
import { entryCardOf, entryOfferOf, entryOptions, entryRowOf, entryThreadRows, entryTimeLabel, isEntrySettled } from "./inbox-entry-thread";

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
  it("holds only the conversation: the entry's own words are the card's, never a chat row", () => {
    const rows = entryThreadRows(
      thread({
        request: pending,
        body: { markdown: "**I recommend Merge.**", uiIds: ["ui_abc"] },
        messages: [
          { id: "m1", role: "operator", at: "2026-12-16T12:05:00.000Z", parts: [{ type: "text", text: "Does it change typing?" }] },
          { id: "m2", role: "agent", at: "2026-12-16T12:06:00.000Z", parts: [{ type: "text", text: "No." }] },
        ],
      }),
    );
    expect(rows.map((r) => [r.role, r.messageId])).toEqual([
      ["user", "inbox-thread:m1"],
      ["assistant", "inbox-thread:m2"],
    ]);
  });

  it("is empty before anything is said, and with no thread yet", () => {
    expect(entryThreadRows(thread({ request: pending, body: { markdown: "A body." } }))).toEqual([]);
    expect(entryThreadRows(null)).toEqual([]);
  });
});

describe("entryCardOf", () => {
  const dmitry = {
    ...pending,
    question: "Send Alex a word yourself to unblock Fold production?",
    tagline: "Fold in production is stuck on two things only Alex can do",
    context: "Fold (hosted): everything on our side is ready. Two things wait on Alex personally.",
    options: ["I'll message him", "Keep waiting"],
    recommendation: "I'll message him",
    optionDetails: [
      { label: "I'll message him", effect: "I'll send you a two-line draft to forward to Alex." },
      { label: "Keep waiting", effect: "We wait for their sessions; no date." },
    ],
  };

  it("draws the title once, the one-liner, and the description in full", () => {
    const card = entryCardOf(thread({ request: dmitry }), dmitry);
    expect(card.question).toBe(dmitry.question);
    expect(card.oneLiner).toBe(dmitry.tagline);
    expect(card.description).toBe(dmitry.context);
    expect(card.body).toEqual({ markdown: "", uiIds: [] });
  });

  it("drops a one-liner or description that only repeats the title or each other", () => {
    const same = { ...pending, tagline: pending.question, context: pending.question };
    const card = entryCardOf(thread({ request: same }), same);
    expect(card.oneLiner).toBe("");
    expect(card.description).toBe("");
  });

  it("gives each choice its own effect, the recommended one first", () => {
    const card = entryCardOf(thread({ request: { ...dmitry, recommendation: "Keep waiting" } }), { ...dmitry, recommendation: "Keep waiting" });
    expect(card.options).toEqual([
      { label: "Keep waiting", effect: "We wait for their sessions; no date." },
      { label: "I'll message him", effect: "I'll send you a two-line draft to forward to Alex." },
    ]);
  });

  it("reads effects from optionEffects too, and icons from optionMeta", () => {
    const req = { ...pending, optionEffects: { Merge: "Lands in the next roll", Hold: "Stays on its branch" }, optionMeta: { Merge: { icon: "send" } } };
    expect(entryCardOf(thread({ request: req }), req).options).toEqual([
      { label: "Merge", effect: "Lands in the next roll", icon: "send" },
      { label: "Hold", effect: "Stays on its branch" },
    ]);
  });

  it("takes the body's words and cards from the entry's own read", () => {
    const card = entryCardOf(thread({ request: pending, body: { markdown: " **Read it here.** ", uiIds: ["ui_abc", "nope"] } }), pending);
    expect(card.body).toEqual({ markdown: "**Read it here.**", uiIds: ["ui_abc"] });
  });

  it("shows an edit as an edit, from revisions, with the earlier wording", () => {
    const edited = {
      ...pending,
      updatedAt: "2026-12-17T10:46:00.000Z",
      revisions: [{ revision: 1, updatedAt: "2026-12-16T21:56:00.000Z", question: pending.question, body: { markdown: "The brief is ready. (No link.)" } }],
    };
    const card = entryCardOf(thread({ request: edited, body: { markdown: "**Read it here:** the brief." } }), edited);
    expect(card.updated).toEqual({ ms: Date.parse("2026-12-17T10:46:00.000Z"), previous: { body: "The brief is ready. (No link.)" } });
  });

  it("says Updated without a time when the entry's own time did not move past the earlier version", () => {
    const edited = { ...pending, updatedAt: "2026-12-16T21:56:00.000Z", revisions: [{ revision: 1, updatedAt: "2026-12-16T21:56:00.000Z", question: "Old title?" }] };
    expect(entryCardOf(thread({ request: edited }), edited).updated).toEqual({ ms: null, previous: { question: "Old title?" } });
  });

  it("has no Updated mark without revisions, whatever updatedAt says", () => {
    const touched = { ...pending, updatedAt: "2026-12-17T10:46:00.000Z" };
    expect(entryCardOf(thread({ request: touched }), touched).updated).toBeNull();
  });

  it("says times as the card does: the time today, with the date on another day", () => {
    const now = new Date(2026, 11, 17, 12, 0).getTime();
    expect(entryTimeLabel(new Date(2026, 11, 17, 10, 46).getTime(), now)).toBe("10:46");
    expect(entryTimeLabel(new Date(2026, 11, 16, 22, 46).getTime(), now)).toBe("22:46 (16 Dec)");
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
