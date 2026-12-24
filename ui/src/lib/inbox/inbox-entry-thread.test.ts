import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { OperatorInboxThreadResult } from "@/gateway/inbox-conversation-wire";
import { historyRowOf, waitingRowOf, type InboxRequest } from "./inbox-model";
import { descriptionLinks, entryCardOf, entryOfferOf, entryOptions, entryRowOf, entryThreadRows, entryTimeLabel, isEntrySettled } from "./inbox-entry-thread";

const VAULT_FIXTURES = JSON.parse(
  readFileSync(path.resolve(__dirname, "../../../../runtime/test/fixtures/operator-inbox-vault-requests.json"), "utf8"),
) as Record<"accessPending" | "capabilityPending" | "accessApprovedHistory" | "capabilityDeniedHistory", InboxRequest>;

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
  const alex = {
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
    const card = entryCardOf(thread({ request: alex }), alex);
    expect(card.question).toBe(alex.question);
    expect(card.oneLiner).toBe(alex.tagline);
    expect(card.description).toBe(alex.context);
    expect(card.body).toEqual({ markdown: "", uiIds: [] });
  });

  it("drops a one-liner or description that only repeats the title or each other", () => {
    const same = { ...pending, tagline: pending.question, context: pending.question };
    const card = entryCardOf(thread({ request: same }), same);
    expect(card.oneLiner).toBe("");
    expect(card.description).toBe("");
  });

  it("gives each choice its own effect, the recommended one first", () => {
    const card = entryCardOf(thread({ request: { ...alex, recommendation: "Keep waiting" } }), { ...alex, recommendation: "Keep waiting" });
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

  it("prefers the newer request's body when a stale thread read is at an older revision", () => {
    const rev1 = { ...pending, revision: 1 };
    const rev2 = { ...pending, revision: 2, body: { markdown: "## Full explanation\nDetails added in revision 2." } };
    const staleThread = thread({ revision: 1, request: rev1, body: { markdown: "Old rev 1 body." } });
    const card = entryCardOf(staleThread, rev2);
    expect(card.body.markdown).toBe("## Full explanation\nDetails added in revision 2.");
    expect(card.revision).toBe(2);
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

  it("gives a waiting entry's edit its time from the entry's own updatedAt, even when the earlier version has the same", () => {
    // The server's real shape for an edited brief on a live install (17 Dec): pending, revision 2, and its one earlier version
    // stamped with the same updatedAt as the entry. The edit was then: 22:56 in Malta.
    const edited = {
      ...pending,
      status: "pending",
      revision: 2,
      updated: true,
      createdAt: "2026-12-16T21:46:12.000Z",
      updatedAt: "2026-12-16T21:56:32.519Z",
      revisions: [{ revision: 1, updatedAt: "2026-12-16T21:56:32.519Z", question: "Old title?" }],
    };
    expect(entryCardOf(thread({ request: edited }), edited).updated).toEqual({ ms: Date.parse("2026-12-16T21:56:32.519Z"), previous: { question: "Old title?" } });
  });

  it("gives a settled entry's edit no time: settling stamps updatedAt with the answer, not the edit", () => {
    const answered = {
      ...pending,
      status: "answered",
      answeredAt: "2026-12-17T15:38:00.000Z",
      updatedAt: "2026-12-17T15:38:00.000Z",
      revisions: [{ revision: 1, updatedAt: "2026-12-17T15:17:00.000Z", question: "Old title?" }],
    };
    expect(entryCardOf(thread({ request: answered }), answered).updated).toEqual({ ms: null, previous: { question: "Old title?" } });
  });

  it("draws a bare workspace address in the description as the body draws links, and leaves out one the body shows", () => {
    const brief = "workspace://82b15f74-0491-4c60-b2b7-d8593d3bc6f9/arc/work/T-1216-inbox-brief-sidekick-mobile/brief.md";
    const withLink = {
      ...pending,
      context: `Sidekick phone apps: what the new Inbox is. Nothing has gone to them yet.\n${brief}`,
      body: { markdown: `**Read it here:** [The new Inbox (brief)](${brief}).` },
    };
    expect(entryCardOf(thread({ request: withLink, body: withLink.body }), withLink).description).toBe(
      "Sidekick phone apps: what the new Inbox is. Nothing has gone to them yet.",
    );
    const other = "workspace://82b15f74-0491-4c60-b2b7-d8593d3bc6f9/arc/work/notes/Phone%20mockups.md";
    const notInBody = { ...pending, context: `The mockups: ${other}.` };
    expect(entryCardOf(thread({ request: notInBody }), notInBody).description).toBe(`The mockups: [Phone mockups.md](${other}).`);
  });

  it("leaves a description's markdown links and web addresses as they are", () => {
    expect(descriptionLinks("See [the brief](workspace://w/brief.md) and https://example.com/x.", "")).toBe(
      "See [the brief](workspace://w/brief.md) and https://example.com/x.",
    );
    expect(descriptionLinks("Autolinked <workspace://w/a.md> stays.", "")).toBe("Autolinked <workspace://w/a.md> stays.");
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

  it("uses the clean row title and omits stored JSON context for opened Vault entries of both kinds, leaving ordinary entries unchanged", () => {
    const expectedAccessTitle = "worker-a is asking to let worker-a in “Billing” use “Stripe key” for call the billing API.";
    const expectedCapabilityTitle = "worker-a is asking for Process inspection in “Billing” (Reads another process's /proc entry).";

    for (const req of [VAULT_FIXTURES.accessPending, VAULT_FIXTURES.accessApprovedHistory]) {
      const card = entryCardOf(thread({ id: String(req.id ?? "req-1"), request: req }), req);
      expect(card.question).toBe(expectedAccessTitle);
      expect(card.question).not.toContain("https://");
      expect(card.question).not.toContain("Please approve or deny this request in Arc:");
      expect(card.description).toBe("");
    }

    for (const req of [VAULT_FIXTURES.capabilityPending, VAULT_FIXTURES.capabilityDeniedHistory]) {
      const card = entryCardOf(thread({ id: String(req.id ?? "req-1"), request: req }), req);
      expect(card.question).toBe(expectedCapabilityTitle);
      expect(card.question).not.toContain("https://");
      expect(card.question).not.toContain("Please approve or deny this request in Arc:");
      expect(card.description).toBe("");
    }

    // Ordinary entry without vaultRequest keeps its full question (including any web address) and context description.
    const ordinary: InboxRequest = {
      ...pending,
      question: "Review the release notes at https://example.com/release?",
      context: '{"notes":"ready"}',
    };
    const ordinaryCard = entryCardOf(thread({ request: ordinary }), ordinary);
    expect(ordinaryCard.question).toBe("Review the release notes at https://example.com/release?");
    expect(ordinaryCard.description).toBe('{"notes":"ready"}');

    // Sanity check that fixture rows still produce valid waiting/history rows.
    expect(waitingRowOf(VAULT_FIXTURES.accessPending).id).toBe("op-vault-access-1");
    expect(historyRowOf(VAULT_FIXTURES.capabilityDeniedHistory).outcomeKind).toBe("denied");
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
