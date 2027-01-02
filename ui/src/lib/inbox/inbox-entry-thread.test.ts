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

describe("long notices split into title and body", () => {
  const noticeBase: InboxRequest = {
    id: "n-1",
    status: "cancelled",
    cancelReason: "notify_only",
    expectReply: false,
    inboxKind: "notice",
    unread: true,
    tags: ["kind:notice"],
    createdAt: "2026-12-29T10:00:00.000Z",
    source: { kind: "agent", agentId: "planner", displayName: "Lumi", sessionKey: "agent:planner:main" },
  };

  it("splits a multi-paragraph notice with bullet lines into a short title and formatted body", () => {
    const question = [
      "The studio's quarterly stocktake is finished. Nothing was moved, and no order needs signing today.",
      "",
      "Much smoother than in October: every shelf count matched, and backorders are no longer stacking up.",
      "",
      "Still open:",
      "• The east storeroom is 84% full again after Tuesday's delivery. Sam is clearing two bays before noon, though nothing yet caps incoming crates.",
      "• 14 sample tins remain on the bench, down from 42, beside two cracked glazing trays.",
      "• Several colour shifts still show up only in the final firing, which wastes kiln cycles.",
      "• Receiving hasn't started the label tidy-up from last month.",
      "",
      "The kiln, packing and sales leads each have their own sheet. One older supplier query slipped off Pat's board; she has it ready for later. I couldn't open the freight ledger.",
    ].join("\n");
    const req = { ...noticeBase, question };
    const card = entryCardOf(thread({ request: req, body: null }), req);
    expect(card.question).toBe("The studio's quarterly stocktake is finished.");
    expect(card.untrustedDescription).toBe(true);
    expect(card.description).toContain("Nothing was moved, and no order needs signing today.\n\nMuch smoother than in October:");
    expect(card.description).toContain("Still open:\n- The east storeroom is 84% full");
    expect(card.description).toContain("- Receiving hasn't started the label tidy-up from last month.");
    expect(card.description).toContain("I couldn't open the freight ledger.");
    expect(card.description).not.toContain("The studio's quarterly stocktake is finished.");
  });

  it("leaves a short one-line notice up to 160 characters unchanged", () => {
    const short = "The bakery oven reached temperature on schedule.";
    const req = { ...noticeBase, question: short };
    const card = entryCardOf(thread({ request: req, body: null }), req);
    expect(card.question).toBe(short);
    expect(card.description).toBe("");
    expect(card.untrustedDescription).toBeUndefined();

    const exact160 = "A".repeat(160);
    const card160 = entryCardOf(thread({ request: { ...noticeBase, question: exact160 }, body: null }), { ...noticeBase, question: exact160 });
    expect(card160.question).toBe(exact160);
    expect(card160.description).toBe("");
  });

  it("splits a long single line at the first sentence, or at the last clause break before 160 when the first sentence is over 160", () => {
    const twoSentences =
      "The nightly harvest completed without errors. Every greenhouse zone stayed within the target moisture band and the irrigation pump cycled twice overnight before dawn.";
    const card1 = entryCardOf(thread({ request: { ...noticeBase, question: twoSentences }, body: null }), { ...noticeBase, question: twoSentences });
    expect(card1.question).toBe("The nightly harvest completed without errors.");
    expect(card1.description).toBe(
      "Every greenhouse zone stayed within the target moisture band and the irrigation pump cycled twice overnight before dawn.",
    );

    const longClause =
      "Quarterly greenhouse maintenance finished across the north and south wings: three vents were resealed; sensor calibrations passed — full readings are logged in the ledger for Friday's walk-through.";
    const card2 = entryCardOf(thread({ request: { ...noticeBase, question: longClause }, body: null }), { ...noticeBase, question: longClause });
    expect(card2.question).toBe(
      "Quarterly greenhouse maintenance finished across the north and south wings: three vents were resealed; sensor calibrations passed",
    );
    expect(card2.question.length).toBeLessThan(160);
    expect(card2.description).toBe("full readings are logged in the ledger for Friday's walk-through.");

    const noBreak = "Word ".repeat(40).trim() + ".";
    const card3 = entryCardOf(thread({ request: { ...noticeBase, question: noBreak }, body: null }), { ...noticeBase, question: noBreak });
    expect(card3.question).toBe(noBreak);
    expect(card3.description).toBe("");
  });

  it("keeps a first line ending with a colon as the title and puts the following lines in the description", () => {
    const req = { ...noticeBase, question: "Items needing a look:\n• First crate\n• Second crate" };
    const card = entryCardOf(thread({ request: req, body: null }), req);
    expect(card.question).toBe("Items needing a look:");
    expect(card.description).toBe("- First crate\n- Second crate");
  });

  it("does not cut on version numbers, e.g., addresses, or inside bold, code or links", () => {
    const req = {
      ...noticeBase,
      question:
        "Version 4.2.1 (e.g. from https://status.example.test/v4.2.1) with **bold. inside**, `cmd --flag.x` and [release! notes](https://example.test/notes) is live. Next check runs at noon.",
    };
    const card = entryCardOf(thread({ request: req, body: null }), req);
    expect(card.question).toBe(
      "Version 4.2.1 (e.g. from https://status.example.test/v4.2.1) with bold. inside, cmd --flag.x and release! notes is live.",
    );
    expect(card.description).toBe("Next check runs at noon.");
  });

  it("handles written \\n escapes and leaves bullet glyphs inside fenced code blocks literal", () => {
    const req = {
      ...noticeBase,
      question: "First line done.\\n```txt\\n• keep literal\\n```\\n• real item",
    };
    const card = entryCardOf(thread({ request: req, body: null }), req);
    expect(card.question).toBe("First line done.");
    expect(card.description).toBe("```txt\n• keep literal\n```\n- real item");
  });

  it("leaves questions, notices with context, and notices with a body or cards unchanged", () => {
    const longText = "First sentence here. Second sentence follows.\n\n• Bullet item one\n• Bullet item two";
    const longQuestion = { ...pending, question: longText };
    const qCard = entryCardOf(thread({ request: longQuestion, body: null }), longQuestion);
    expect(qCard.question).toBe("First sentence here. Second sentence follows. • Bullet item one • Bullet item two");
    expect(qCard.description).toBe("");

    const withContext = { ...noticeBase, question: longText, context: "Explicit description." };
    expect(entryCardOf(thread({ request: withContext, body: null }), withContext).description).toBe("Explicit description.");

    const withBody = { ...noticeBase, question: longText, body: { markdown: "Own body." } };
    const bodyCard = entryCardOf(thread({ request: withBody, body: withBody.body }), withBody);
    expect(bodyCard.question).toContain("Bullet item two");
    expect(bodyCard.description).toBe("");

    const withUiCard = { ...noticeBase, question: longText, body: { uiIds: ["ui_card1"] } };
    const uiCard = entryCardOf(thread({ request: withUiCard, body: withUiCard.body }), withUiCard);
    expect(uiCard.question).toContain("Bullet item two");
    expect(uiCard.description).toBe("");
  });

  it("avoids duplicating words with a tagline, keeps formatted descriptions, and compares revisions against stored question", () => {
    const question = "Opening line done.\nRemaining details here.";
    const sameAsAll = { ...noticeBase, question, tagline: "Opening line done. Remaining details here." };
    const cardAll = entryCardOf(thread({ request: sameAsAll, body: null }), sameAsAll);
    expect(cardAll.question).toBe("Opening line done.");
    expect(cardAll.oneLiner).toBe("");
    expect(cardAll.description).toBe("Remaining details here.");

    // Split notice whose tagline matches the plain words of formatted rest: drop oneLiner, keep formatted description.
    const formattedRest = {
      ...noticeBase,
      question: "Opening line done.\n\nSee [the log](https://example.test/log).",
      tagline: "See the log.",
    };
    const cardFormatted = entryCardOf(thread({ request: formattedRest, body: null }), formattedRest);
    expect(cardFormatted.question).toBe("Opening line done.");
    expect(cardFormatted.oneLiner).toBe("");
    expect(cardFormatted.description).toBe("See [the log](https://example.test/log).");

    // Non-split entry with explicit context keeps base behaviour: formatted context is not dropped for plain tagline.
    const unsplitFormatted = {
      ...pending,
      tagline: "See the log.",
      context: "See [the log](https://example.test/log).",
    };
    const unsplitCard = entryCardOf(thread({ request: unsplitFormatted, body: null }), unsplitFormatted);
    expect(unsplitCard.oneLiner).toBe("See the log.");
    expect(unsplitCard.description).toBe("See [the log](https://example.test/log).");

    // Unchanged stored question does not claim a title change.
    const unchangedRev = {
      ...noticeBase,
      question,
      revisions: [{ revision: 1, updatedAt: "2026-12-29T09:50:00.000Z", question, tagline: "Old one-liner" }],
    };
    const revCard = entryCardOf(thread({ request: unchangedRev, body: null }), unchangedRev);
    expect(revCard.updated?.previous.question).toBeUndefined();
    expect(revCard.updated?.previous.description).toBeUndefined();
    expect(revCard.updated?.previous.oneLiner).toBe("Old one-liner");

    // Real edits (short -> long and link URL change) show the earlier stored question whole.
    const shortToLong = {
      ...noticeBase,
      question: "Stocktake finished.\n\nEverything matched.",
      revisions: [{ revision: 1, updatedAt: "2026-12-29T09:50:00.000Z", question: "Stocktake finished." }],
    };
    expect(entryCardOf(thread({ request: shortToLong, body: null }), shortToLong).updated?.previous.question).toBe(
      "Stocktake finished.",
    );

    const urlChanged = {
      ...noticeBase,
      question: "Opening line done.\n\nSee [log](https://b.test/log).",
      revisions: [
        { revision: 1, updatedAt: "2026-12-29T09:50:00.000Z", question: "Opening line done.\n\nSee [log](https://a.test/log)." },
      ],
    };
    expect(entryCardOf(thread({ request: urlChanged, body: null }), urlChanged).updated?.previous.question).toBe(
      "Opening line done.\n\nSee [log](https://a.test/log).",
    );
  });

  it("strips leading heading hashes from the title and does not split notices starting with a list mark", () => {
    const h1 = { ...noticeBase, question: "# Weekly report\nAll checks passed." };
    expect(entryCardOf(thread({ request: h1, body: null }), h1)).toMatchObject({
      question: "Weekly report",
      description: "All checks passed.",
    });

    const h6 = { ...noticeBase, question: "###### Deep heading\nMore details." };
    expect(entryCardOf(thread({ request: h6, body: null }), h6)).toMatchObject({
      question: "Deep heading",
      description: "More details.",
    });

    for (const listed of [
      "• First crate\n• Second crate",
      "- First crate\n- Second crate",
      "* First crate\n* Second crate",
      "1. First crate.\n2. Second crate.",
      "1) First crate.\n2) Second crate.",
    ]) {
      const req = { ...noticeBase, question: listed };
      const card = entryCardOf(thread({ request: req, body: null }), req);
      expect(card.description).toBe("");
      expect(card.question).toContain("Second");
    }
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

    // A notice with an action button takes no reply from the start; a notice waiting on a chat card keeps its reply box.
    const actionNotice = {
      ...pending,
      options: [],
      expectReply: false,
      action: { kind: "open_chat", agentId: "main", prompt: "Help.", label: "Open chat" },
    };
    expect(entryOfferOf(thread(target), actionNotice)).toMatchObject({ settled: false, isInfo: true, canReply: false, canExplain: false });
    const chatCardNotice = { ...pending, options: [], expectReply: false };
    expect(entryOfferOf(thread(target), chatCardNotice)).toMatchObject({ settled: false, isInfo: true, canReply: true });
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
