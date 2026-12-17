import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pinTimeZone } from "@/components/apps/arc-live.test-helpers";
import * as model from "./inbox-model";
import type { InboxRequest } from "./inbox-model";

/**
 * The Inbox page's model (`inbox-model.ts`), ported from Live arc's `inbox-model.js`. That script went with Live arc's
 * Inbox tab, and with it the parity checks against it: these are the model's own rules.
 */

pinTimeZone("Europe/Malta");

const NOW = Date.parse("2026-12-15T00:00:00Z"); // 01:00 Malta (UTC+1)
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";

function makeRequest(id: string, extra: Record<string, unknown> = {}): InboxRequest {
  return {
    id,
    question: `Question ${id}?`,
    tagline: `Summary for ${id}`,
    context: `Context body for ${id}`,
    status: "pending",
    urgency: "normal",
    priority: "normal",
    expectReply: true,
    inboxKind: "question",
    projectId: PROJECT_ID,
    projectName: "Player One",
    tags: ["kind:question", `project:${PROJECT_ID}`, "ui"],
    source: { kind: "agent", agentId: "ada", displayName: "Ada", sessionKey: "agent:ada:main" },
    createdAt: new Date(NOW - 10 * MIN).toISOString(),
    updatedAt: new Date(NOW - 5 * MIN).toISOString(),
    ...extra,
  };
}

describe("inbox model", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("maps legacy urgency critical -> urgent and fyi -> low without turning questions into Info", () => {
    expect(model.normalizeUrgency("critical")).toBe("urgent");
    expect(model.normalizeUrgency("fyi")).toBe("low");
    expect(model.normalizeUrgency("urgent")).toBe("urgent");
    expect(model.normalizeUrgency("low")).toBe("low");
    expect(model.normalizeUrgency("normal")).toBe("normal");

    // A low-urgency / fyi question is still a waiting question, never Info.
    const fyiQuestion = makeRequest("q-fyi", { urgency: "fyi", expectReply: true, inboxKind: "question" });
    expect(model.isInfoEntry(fyiQuestion)).toBe(false);
    const row = model.waitingRowOf(fyiQuestion, NOW);
    expect([row.urgency, row.state, row.isInfo, row.unread]).toEqual(["low", "waiting", false, true]);

    // Info comes strictly from kind / expectsReply=false.
    const infoNotice = makeRequest("n-1", {
      status: "cancelled",
      noticeUnread: true,
      expectReply: false,
      inboxKind: "notice",
      urgency: "normal",
      tags: ["kind:info", `project:${PROJECT_ID}`, "release"],
    });
    expect(model.isInfoEntry(infoNotice)).toBe(true);
    const infoRow = model.waitingRowOf(infoNotice, NOW);
    expect([infoRow.state, infoRow.stateLabel, infoRow.isInfo, infoRow.unread]).toEqual(["info", "Info", true, false]);
  });

  it("derives the fixed one-word state slot and transitions Answering -> No reply yet at 10 minutes", () => {
    const waiting = model.waitingRowOf(makeRequest("w"), NOW);
    expect([waiting.state, waiting.stateLabel, waiting.unread]).toEqual(["waiting", "", true]);

    const replied = model.waitingRowOf(
      makeRequest("r", {
        replyTurnAt: new Date(NOW - 5 * MIN).toISOString(),
        agentRepliedAt: new Date(NOW - 2 * MIN).toISOString(),
      }),
      NOW,
    );
    expect([replied.state, replied.stateLabel, replied.unread]).toEqual(["replied", "Replied", true]);

    const updated = model.waitingRowOf(makeRequest("u", { updatedMark: true }), NOW);
    expect([updated.state, updated.stateLabel, updated.unread]).toEqual(["updated", "Updated", true]);
    // The server's own shape (`toRequest`): `updated: true`, no `updatedMark`.
    const fromServer = model.waitingRowOf(makeRequest("s", { updated: true }), NOW);
    expect([fromServer.state, fromServer.stateLabel, fromServer.unread, fromServer.updatedMark]).toEqual(["updated", "Updated", true, true]);

    const answeringReq = makeRequest("a", { replyTurnAt: new Date(NOW - 4 * MIN).toISOString() });
    const answering = model.waitingRowOf(answeringReq, NOW);
    expect([answering.state, answering.stateLabel, answering.unread]).toEqual(["answering", "Answering", false]);

    // Six minutes later (10 min total with no agent reply): transitions to "No reply yet".
    const noReply = model.waitingRowOf(answeringReq, NOW + 6 * MIN);
    expect([noReply.state, noReply.stateLabel, noReply.unread]).toEqual(["no_reply", "No reply yet", false]);
  });

  it("orders waiting by priority then deadline, then answering, then info, and counts only actionable rows", () => {
    const rows = [
      model.waitingRowOf(makeRequest("info", { inboxKind: "notice", expectReply: false, priority: "low" }), NOW),
      model.waitingRowOf(makeRequest("ans", { priority: "high", replyTurnAt: new Date(NOW - 2 * MIN).toISOString() }), NOW),
      model.waitingRowOf(makeRequest("norm", { priority: "normal" }), NOW),
      model.waitingRowOf(makeRequest("high-late", { priority: "high", deadline: new Date(NOW + 90 * MIN).toISOString() }), NOW),
      model.waitingRowOf(makeRequest("high-soon", { priority: "high", deadline: new Date(NOW + 30 * MIN).toISOString() }), NOW),
    ];
    expect(model.sortWaiting(rows).map((r) => r.id)).toEqual(["high-soon", "high-late", "norm", "ans", "info"]);
    expect(model.waitingActionCount(rows)).toBe(4);
  });

  it("bumps an entry to the top on next list opening when its ask changes, never while open or on body-only edits", () => {
    const tracker = model.createOrderTracker();
    const top = model.waitingRowOf(makeRequest("top", { priority: "high", deadline: new Date(NOW + 30 * MIN).toISOString() }), NOW);
    const lower = model.waitingRowOf(makeRequest("lower", { priority: "normal", question: "Old question?" }), NOW);

    const initial = tracker.reopen([lower, top], NOW);
    expect(initial.map((r) => r.id)).toEqual(["top", "lower"]);

    // Body/context-only reword does NOT mark an ask change.
    const bodyOnly = model.waitingRowOf(
      makeRequest("lower", { priority: "normal", question: "Old question?", context: "Reworded body only" }),
      NOW + MIN,
    );
    expect(model.askChanged(lower.askSig, bodyOnly.askSig)).toBe(false);
    expect(tracker.orderWhileOpen([top, bodyOnly], NOW + MIN).map((r) => r.id)).toEqual(["top", "lower"]);
    expect(tracker.hasPendingBumps()).toBe(false);

    // Changing the question line (or options / moving priority or deadline closer) queues a bump without moving while open.
    const askEdited = model.waitingRowOf(makeRequest("lower", { priority: "normal", question: "Revised question?" }), NOW + 2 * MIN);
    expect(model.askChanged(lower.askSig, askEdited.askSig)).toBe(true);
    expect(tracker.orderWhileOpen([top, askEdited], NOW + 2 * MIN).map((r) => r.id)).toEqual(["top", "lower"]);
    expect(tracker.hasPendingBumps()).toBe(true);

    // On next list open (`reopen`), the entry whose ask changed moves to the top.
    expect(tracker.reopen([top, askEdited], NOW + 3 * MIN).map((r) => r.id)).toEqual(["lower", "top"]);
    expect(tracker.hasPendingBumps()).toBe(false);
  });

  it("formats all five History outcome kinds cleanly", () => {
    const answered = model.historyRowOf(
      makeRequest("h1", {
        status: "answered",
        answer: "Merge with fix",
        answeredAt: new Date(NOW - 2 * MIN).toISOString(),
        answeredVia: "telegram",
      }),
      NOW,
    );
    expect(answered.outcomeKind).toBe("answered");
    expect(answered.outcomeLabel).toBe("Answered");
    expect(answered.outcomeSummary).toContain("Merge with fix");
    expect(answered.outcomeSummary).toContain("from Telegram");

    const settled = model.historyRowOf(
      makeRequest("h2", {
        status: "closed",
        answer: "Settled in conversation",
        answeredAt: new Date(NOW - 19 * MIN).toISOString(),
      }),
      NOW,
    );
    expect([settled.outcomeKind, settled.outcomeLabel]).toEqual(["settled_in_conversation", "Settled"]);

    const dismissed = model.historyRowOf(makeRequest("h3", { status: "dismissed", dismissedAt: new Date(NOW - 34 * MIN).toISOString() }), NOW);
    expect([dismissed.outcomeKind, dismissed.outcomeLabel]).toEqual(["dismissed", "Dismissed"]);
    expect(dismissed.outcomeSummary).toContain("Ada was told");

    const withdrawn = model.historyRowOf(makeRequest("h4", { status: "cancelled", cancelReason: "no longer needed" }), NOW);
    expect([withdrawn.outcomeKind, withdrawn.outcomeLabel]).toEqual(["withdrawn", "Withdrawn"]);
    expect(withdrawn.outcomeSummary).toContain("Withdrawn by Ada");

    const expired = model.historyRowOf(makeRequest("h5", { status: "timed_out", updatedAt: new Date(NOW - 60 * MIN).toISOString() }), NOW);
    expect([expired.outcomeKind, expired.outcomeLabel]).toEqual(["expired", "Expired"]);
    expect(expired.outcomeSummary).toContain("Expired unanswered");
  });

  it("follows server row.unread strictly when present and falls back to state only when absent", () => {
    const readQuestion = model.waitingRowOf(makeRequest("r-read", { unread: false }), NOW);
    expect(readQuestion.state).toBe("waiting");
    expect(readQuestion.unread).toBe(false);

    const unreadQuestion = model.waitingRowOf(makeRequest("r-unread", { unread: true }), NOW);
    expect(unreadQuestion.unread).toBe(true);

    const unreadInfo = model.waitingRowOf(makeRequest("r-info-unread", { inboxKind: "notice", expectReply: false, unread: true }), NOW);
    expect(unreadInfo.isInfo).toBe(true);
    expect(unreadInfo.unread).toBe(true);

    const legacyWaiting = model.waitingRowOf(makeRequest("r-legacy"), NOW);
    expect(legacyWaiting.unread).toBe(true);

    expect(model.unreadCount([readQuestion, unreadQuestion, unreadInfo])).toBe(2);
  });
});

