import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pinTimeZone } from "@/components/apps/arc-live.test-helpers";
import * as model from "./inbox-model";
import type { InboxRequest } from "./inbox-model";

const VAULT_FIXTURES = JSON.parse(
  readFileSync(path.resolve(__dirname, "../../../../runtime/test/fixtures/operator-inbox-vault-requests.json"), "utf8"),
) as Record<"accessPending" | "capabilityPending" | "accessApprovedHistory" | "capabilityDeniedHistory", InboxRequest>;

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

    // A held/given-up reply overrides replyTurnAt and updatedMark with "Reply not sent".
    const notDelivered = model.waitingRowOf(
      makeRequest("nd", {
        replyTurnAt: new Date(NOW - 30 * MIN).toISOString(),
        conversationState: "not_delivered",
      }),
      NOW,
    );
    expect([notDelivered.state, notDelivered.stateLabel, notDelivered.unread]).toEqual(["not_delivered", "Reply not sent", true]);

    const updatedNotDelivered = model.waitingRowOf(
      makeRequest("nd-upd", {
        updated: true,
        conversationState: "not_delivered",
      }),
      NOW,
    );
    expect([updatedNotDelivered.state, updatedNotDelivered.stateLabel]).toEqual(["not_delivered", "Reply not sent"]);

    // While Arc still retries an outage/reset wait (nextAttemptAt set), answering stays answering past 10 minutes.
    const waitingRetry = model.waitingRowOf(
      makeRequest("wr", {
        replyTurnAt: new Date(NOW - 45 * MIN).toISOString(),
        conversationState: "answering",
        nextAttemptAt: new Date(NOW + 15 * MIN).toISOString(),
      }),
      NOW,
    );
    expect([waitingRetry.state, waitingRetry.stateLabel, waitingRetry.unread]).toEqual(["answering", "Answering", false]);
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

  it("names the agent that closed an entry, with its own outcome line, never \"you\"", () => {
    // The row as the runtime's toRequest sends a closed entry: the agent's outcome and closedAt, no answer.
    const closedAt = new Date(NOW - 7 * MIN).toISOString();
    const closed = model.historyRowOf(
      makeRequest("c1", { status: "closed", outcome: "Sent the draft to the printer", closedAt, updatedAt: closedAt, readAt: closedAt }),
      NOW,
    );
    expect([closed.outcomeKind, closed.outcomeLabel]).toEqual(["settled_in_conversation", "Settled"]);
    expect(closed.outcomeSummary).toMatch(/^Sent the draft to the printer · Ada, \d{1,2}:\d{2}$/);
    expect(closed.outcomeSummary).not.toMatch(/\byou\b/);
    expect(closed.settledMs).toBe(Date.parse(closedAt));

    const noLine = model.historyRowOf(makeRequest("c2", { status: "closed", closedAt, updatedAt: closedAt }), NOW);
    expect(noLine.outcomeSummary).toMatch(/^Settled in conversation · Ada, \d{1,2}:\d{2}$/);
  });

  it("shows an answered entry with an outcome sentence as Settled by its sender, while leaving plain answers unchanged", () => {
    const answeredAt = "2026-12-22T08:42:00.000Z"; // 09:42 Malta (UTC+1)
    const outcome = "Your default is now Opus 5.6. Change it back in Admin, Routing & Models.";
    const offerBase: InboxRequest = {
      id: "offer-1",
      question: "Switch your default model to Opus 5.6?",
      tagline: "It's available on your connection. Nothing changes unless you switch.",
      body: { markdown: "Until you switch, new chats here start on Opus 5.5." },
      options: ["Switch to Opus 5.6", "Keep Opus 5.5"],
      optionDetails: [
        { label: "Switch to Opus 5.6", effect: "Opus 5.6 takes Opus 5.5's place in your default order." },
        { label: "Keep Opus 5.5", effect: "Nothing changes. You can switch later in Admin, Routing & Models." },
      ],
      source: { kind: "system", id: "default-model-move", label: "Arc", projectId: PROJECT_ID },
      projectId: PROJECT_ID,
      projectName: "Default Project",
      urgency: "low",
      status: "answered",
      answer: "Switch to Opus 5.6",
      answeredAt,
      createdAt: "2026-12-22T08:38:00.000Z",
    };

    const withOutcome = model.historyRowOf({ ...offerBase, outcome }, NOW);
    expect([withOutcome.outcomeKind, withOutcome.outcomeLabel]).toEqual(["settled_in_conversation", "Settled"]);
    expect(withOutcome.outcomeSummary).toBe(`${outcome} · Arc, 09:42`);
    expect(withOutcome.outcomeSummary).not.toMatch(/\byou\b/i);
    expect(withOutcome.outcomeSummary).not.toContain("Switch to Opus 5.6");

    for (const emptyOutcome of [undefined, null, "", "   "]) {
      const plain = model.historyRowOf(
        { ...offerBase, outcome: emptyOutcome, answeredVia: "telegram" },
        NOW,
      );
      expect([plain.outcomeKind, plain.outcomeLabel]).toEqual(["answered", "Answered"]);
      expect(plain.outcomeSummary).toBe("Switch to Opus 5.6 · you, 09:42, from Telegram");
    }
  });

  it("shows the full username from answeredFrom.person in History instead of you, while leaving unnamed answers unchanged", () => {
    const answeredAt = "2026-12-22T08:42:00.000Z"; // 09:42 Malta (UTC+1)
    const namedInApp = model.historyRowOf(
      makeRequest("p1", {
        status: "answered",
        answer: "Ship it",
        answeredAt,
        answeredVia: "in-app",
        answeredFrom: { person: { id: "u-sam", name: "sam@example.com" } },
      }),
      NOW,
    );
    expect(namedInApp.outcomeSummary).toBe("Ship it · sam@example.com, 09:42");

    const namedViaApp = model.historyRowOf(
      makeRequest("p2", {
        status: "answered",
        answer: "Ship it",
        answeredAt,
        answeredVia: "arc-app",
        answeredFrom: { displayName: "Live arc", person: { id: "u-sam", name: "sam@example.com" } },
      }),
      NOW,
    );
    expect(namedViaApp.outcomeSummary).toBe("Ship it · sam@example.com, 09:42, from Live arc");

    const unnamedInApp = model.historyRowOf(
      makeRequest("p3", {
        status: "answered",
        answer: "Ship it",
        answeredAt,
        answeredVia: "in-app",
      }),
      NOW,
    );
    expect(unnamedInApp.outcomeSummary).toBe("Ship it · you, 09:42");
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

  it("formats past deadlines as Was due while keeping future deadlines as Due", () => {
    expect(model.deadlineLabel(NOW + 90 * MIN, NOW)).toBe("Due 02:30");
    expect(model.deadlineLabel(NOW + 2 * DAY, NOW)).toBe("Due Thu");
    expect(model.deadlineLabel(NOW + 13 * DAY, NOW)).toBe("Due 28 Dec");
    expect(model.deadlineLabel(NOW - 30 * MIN, NOW)).toBe("Was due 00:30");
    expect(model.deadlineLabel(NOW, NOW)).toBe("Was due 01:00");
    expect(model.deadlineLabel(NOW - 2 * DAY, NOW)).toBe("Was due 13 Dec");

    const overdue = model.waitingRowOf(makeRequest("late", { deadline: new Date(NOW - 30 * MIN).toISOString() }), NOW);
    expect(overdue.deadlineMs).toBeNull();
    expect(overdue.dueSoon).toBe(false);
    expect(overdue.timeLabel).toBe("5m");
    expect(model.waitingDeadlineMs(overdue)).toBe(NOW - 30 * MIN);

    const infoWithDeadline = model.waitingRowOf(
      makeRequest("late-info", { inboxKind: "notice", expectReply: false, deadline: new Date(NOW - 30 * MIN).toISOString() }),
      NOW,
    );
    expect(infoWithDeadline.deadlineMs).toBeNull();
    expect(model.waitingDeadlineMs(infoWithDeadline)).toBeNull();
  });

  it("sorts an overdue entry like one without a deadline, behind upcoming deadlines and by last update", () => {
    const future = model.waitingRowOf(
      makeRequest("future", {
        priority: "normal",
        deadline: new Date(NOW + 60 * MIN).toISOString(),
        updatedAt: new Date(NOW - 20 * MIN).toISOString(),
      }),
      NOW,
    );
    const noDeadlineNewer = model.waitingRowOf(
      makeRequest("no-deadline-newer", {
        priority: "normal",
        updatedAt: new Date(NOW - 2 * MIN).toISOString(),
      }),
      NOW,
    );
    const overdueOlder = model.waitingRowOf(
      makeRequest("overdue-older", {
        priority: "normal",
        deadline: new Date(NOW - 30 * MIN).toISOString(),
        updatedAt: new Date(NOW - 10 * MIN).toISOString(),
      }),
      NOW,
    );
    const overdueNewer = model.waitingRowOf(
      makeRequest("overdue-newer", {
        priority: "normal",
        deadline: new Date(NOW - 90 * MIN).toISOString(),
        updatedAt: new Date(NOW - 1 * MIN).toISOString(),
      }),
      NOW,
    );
    expect(model.sortWaiting([overdueOlder, noDeadlineNewer, future, overdueNewer]).map((r) => r.id)).toEqual([
      "future",
      "overdue-newer",
      "no-deadline-newer",
      "overdue-older",
    ]);
  });
});


describe("History outcomes for entries the runtime stores cancelled", () => {
  // Shaped as the runtime's `toRequest` sends them: no `inboxKind`, `expectReply` and `unread` from their columns,
  // tags from `buildNotificationTags`, `cancelledAt` and the stored `cancelReason`.
  const CANCELLED_AT = new Date(NOW - 20 * MIN).toISOString(); // 00:40 Malta
  function served(id: string, extra: Record<string, unknown>): InboxRequest {
    return {
      id,
      question: `Entry ${id}`,
      tagline: `One line for ${id}`,
      source: { kind: "agent", agentId: "ada", displayName: "Ada", sessionKey: "agent:ada:main" },
      sender: "Ada",
      urgency: "normal",
      channels: [],
      status: "cancelled",
      createdAt: new Date(NOW - 30 * MIN).toISOString(),
      updatedAt: new Date(NOW - 30 * MIN).toISOString(),
      cancelledAt: CANCELLED_AT,
      revision: 1,
      tags: ["source:agent", "kind:question", "recipient:operator"],
      ...extra,
    } as InboxRequest;
  }
  const INFO = { expectReply: false, unread: true, tags: ["source:agent", "kind:notice", "recipient:operator"] };

  it("an information entry reads as information, never a withdrawal, and its code never shows", () => {
    for (const reason of ["info_only", "notify_only"]) {
      const row = model.historyRowOf(served("i-" + reason, { ...INFO, cancelReason: reason }), NOW);
      expect([row.outcomeKind, row.outcomeLabel, row.outcomeSummary]).toEqual(["info", "Information", "Nothing to answer"]);
    }
  });

  it("an expired permission-request notice reads as Expired, never Information · Nothing to answer", () => {
    const row = model.historyRowOf(
      served("p-expired", { ...INFO, cancelReason: "expired" }),
      NOW,
    );
    expect(row.outcomeKind).toBe("expired");
    expect(row.outcomeLabel).toBe("Expired");
    expect(row.outcomeSummary).toBe("Expired unanswered at 00:40 · Ada was told");
    expect(row.outcomeSummary).not.toContain("Nothing to answer");
  });

  it("a withdrawn permission-request notice reads as Withdrawn, never Information, Expired, or Denied", () => {
    const row = model.historyRowOf(
      served("p-withdrawn", { ...INFO, cancelReason: "withdrawn by the asking chat" }),
      NOW,
    );
    expect(row.outcomeKind).toBe("withdrawn");
    expect(row.outcomeLabel).toBe("Withdrawn");
    expect(row.outcomeSummary).toBe("Withdrawn by Ada");
    expect(row.outcomeSummary).not.toContain("Nothing to answer");
  });

  it("an opened action prompt reads Opened, with when", () => {
    const row = model.historyRowOf(served("o", { cancelReason: "action_opened", unread: undefined }), NOW);
    expect([row.outcomeKind, row.outcomeLabel, row.outcomeSummary]).toEqual(["opened", "Opened", "Opened by you at 00:40"]);
  });

  it("a test send or tool probe reads as a test entry", () => {
    for (const reason of ["test_send", "runtime_tool_probe"]) {
      const row = model.historyRowOf(served("t-" + reason, { ...INFO, cancelReason: reason }), NOW);
      expect([row.outcomeKind, row.outcomeLabel, row.outcomeSummary]).toEqual(["test", "Test", "A test entry · nothing to answer"]);
    }
  });

  it("a real withdrawal keeps the agent's words, but a code is never shown", () => {
    const words = model.historyRowOf(served("w1", { cancelReason: "No longer needed, Frank merged it" }), NOW);
    expect([words.outcomeKind, words.outcomeLabel, words.outcomeSummary]).toEqual([
      "withdrawn",
      "Withdrawn",
      "Withdrawn by Ada · No longer needed, Frank merged it",
    ]);
    for (const code of ["superseded", "agent_restarted", "session-ended", "flow.cancelled"]) {
      const row = model.historyRowOf(served("w-" + code, { cancelReason: code }), NOW);
      expect(row.outcomeSummary).toBe("Withdrawn by Ada");
    }
    const dismissed = model.historyRowOf(served("d", { status: "dismissed", dismissedAt: CANCELLED_AT, cancelReason: "operator_dismissed" }), NOW);
    expect(dismissed.outcomeSummary).toBe("Dismissed · Ada was told");
  });

  it("omits 'Arc was told' when a notice from Arc itself is dismissed or expires, while keeping agent words", () => {
    const arcSources = [
      { kind: "system", id: "arc-update", label: "Arc", installationWide: true },
      { kind: "agent", agentId: "system" },
      { kind: "agent", agentId: "ui" },
    ];
    for (const source of arcSources) {
      const dismissed = model.historyRowOf(
        served("arc-d", { ...INFO, source, status: "dismissed", dismissedAt: CANCELLED_AT, cancelReason: "operator_dismissed" }),
        NOW,
      );
      expect([dismissed.outcomeKind, dismissed.outcomeLabel, dismissed.outcomeSummary]).toEqual(["dismissed", "Dismissed", "Dismissed"]);

      const expired = model.historyRowOf(
        served("arc-e", { ...INFO, source, status: "timed_out", cancelledAt: undefined, updatedAt: CANCELLED_AT }),
        NOW,
      );
      expect([expired.outcomeKind, expired.outcomeLabel, expired.outcomeSummary]).toEqual(["expired", "Expired", "Expired unanswered at 00:40"]);

      const expiredCancelled = model.historyRowOf(
        served("arc-ec", { ...INFO, source, status: "cancelled", cancelReason: "expired" }),
        NOW,
      );
      expect(expiredCancelled.outcomeSummary).toBe("Expired unanswered at 00:40");
    }

    const withReason = model.historyRowOf(
      served("arc-dr", {
        ...INFO,
        source: { kind: "system", id: "arc-update", label: "Arc" },
        status: "dismissed",
        dismissedAt: CANCELLED_AT,
        cancelReason: "Not relevant here",
      }),
      NOW,
    );
    expect(withReason.outcomeSummary).toBe("Dismissed · Not relevant here");

    // Agent entries keep "<agent> was told" on both Dismiss and expiry.
    const agentDismissed = model.historyRowOf(served("ag-d", { status: "dismissed", dismissedAt: CANCELLED_AT }), NOW);
    expect(agentDismissed.outcomeSummary).toBe("Dismissed · Ada was told");
    const agentExpired = model.historyRowOf(
      served("ag-e", { status: "timed_out", cancelledAt: undefined, updatedAt: CANCELLED_AT }),
      NOW,
    );
    expect(agentExpired.outcomeSummary).toBe("Expired unanswered at 00:40 · Ada was told");
  });

  it("strips the runtime's withdrawal prefix so a withdrawn entry never says withdrawn twice", () => {
    const outOfDate = model.historyRowOf(
      served("w-out", { cancelReason: "withdrawn by the asking chat: out of date" }),
      NOW,
    );
    expect(outOfDate.outcomeSummary).toBe("Withdrawn by Ada · out of date");

    const answeredInChat = model.historyRowOf(
      served("w-chat", { cancelReason: "withdrawn by the asking chat: the operator answered it in the chat" }),
      NOW,
    );
    expect(answeredInChat.outcomeSummary).toBe("Withdrawn by Ada · the operator answered it in the chat");

    const barePrefix = model.historyRowOf(
      served("w-bare", { cancelReason: "withdrawn by the asking chat:" }),
      NOW,
    );
    expect(barePrefix.outcomeSummary).toBe("Withdrawn by Ada");
  });

  it("formats decided Vault access and capability requests as Approved or Denied with you and clock time", () => {
    const approvedAccess = model.historyRowOf(VAULT_FIXTURES.accessApprovedHistory, NOW);
    expect([approvedAccess.outcomeKind, approvedAccess.outcomeLabel, approvedAccess.outcomeSummary]).toEqual([
      "approved",
      "Approved",
      "you, 09:42",
    ]);

    const deniedAccess = model.historyRowOf(
      { ...VAULT_FIXTURES.accessApprovedHistory, cancelReason: "access_request_deny" },
      NOW,
    );
    expect([deniedAccess.outcomeKind, deniedAccess.outcomeLabel, deniedAccess.outcomeSummary]).toEqual([
      "denied",
      "Denied",
      "you, 09:42",
    ]);

    const approvedCap = model.historyRowOf(
      { ...VAULT_FIXTURES.capabilityDeniedHistory, cancelReason: "capability_request_approve" },
      NOW,
    );
    expect([approvedCap.outcomeKind, approvedCap.outcomeLabel, approvedCap.outcomeSummary]).toEqual([
      "approved",
      "Approved",
      "you, 09:42",
    ]);

    const deniedCap = model.historyRowOf(VAULT_FIXTURES.capabilityDeniedHistory, NOW);
    expect([deniedCap.outcomeKind, deniedCap.outcomeLabel, deniedCap.outcomeSummary]).toEqual([
      "denied",
      "Denied",
      "you, 09:42",
    ]);
  });

  it("says a Vault request that ran out before it was decided expired, never that it was approved", () => {
    for (const [entry, cancelReason] of [
      [VAULT_FIXTURES.accessApprovedHistory, "access_request_expired"],
      [VAULT_FIXTURES.capabilityDeniedHistory, "capability_request_expired"],
    ] as const) {
      const row = model.historyRowOf({ ...entry, cancelReason }, NOW);
      expect([row.outcomeKind, row.outcomeLabel, row.outcomeSummary]).toEqual([
        "expired",
        "Expired",
        "Nobody decided it in time",
      ]);
      expect(model.historyRowOf({ ...entry, cancelReason: "expired" }, NOW).outcomeKind).not.toBe("expired");
    }
  });

  it("renders cancelled, item-deleted, and missing Vault requests as Withdrawn with accurate summaries", () => {
    const cancelledAccess = model.historyRowOf(
      { ...VAULT_FIXTURES.accessApprovedHistory, cancelReason: "access_request_cancelled" },
      NOW,
    );
    expect([cancelledAccess.outcomeKind, cancelledAccess.outcomeLabel, cancelledAccess.outcomeSummary]).toEqual([
      "withdrawn",
      "Withdrawn",
      `Withdrawn by ${cancelledAccess.agent.name}`,
    ]);

    const deletedItem = model.historyRowOf(
      { ...VAULT_FIXTURES.accessApprovedHistory, cancelReason: "access_request_item_deleted" },
      NOW,
    );
    expect([deletedItem.outcomeKind, deletedItem.outcomeLabel, deletedItem.outcomeSummary]).toEqual([
      "withdrawn",
      "Withdrawn",
      "Vault item deleted",
    ]);

    for (const [entry, cancelReason] of [
      [VAULT_FIXTURES.accessApprovedHistory, "access_request_gone"],
      [VAULT_FIXTURES.capabilityDeniedHistory, "capability_request_gone"],
    ] as const) {
      const gone = model.historyRowOf({ ...entry, cancelReason }, NOW);
      expect([gone.outcomeKind, gone.outcomeLabel, gone.outcomeSummary]).toEqual([
        "withdrawn",
        "Withdrawn",
        "No longer in the Vault",
      ]);
    }
  });

  it("gives the Vault's outcomes only to entries with a Vault request, and lets other entries fall through", () => {
    for (const reason of [
      "access_request_approve",
      "access_request_deny",
      "access_request_expired",
      "access_request_cancelled",
      "access_request_item_deleted",
      "access_request_gone",
      "capability_request_approve",
      "capability_request_deny",
      "capability_request_expired",
      "capability_request_cancelled",
      "capability_request_gone",
    ]) {
      const row = model.historyRowOf(
        makeRequest(`plain-${reason}`, { status: "cancelled", cancelReason: reason }),
        NOW,
      );
      expect([row.outcomeKind, row.outcomeLabel]).toEqual(["withdrawn", "Withdrawn"]);
    }

    const invalidRef = model.historyRowOf(
      makeRequest("bad-ref", {
        status: "cancelled",
        cancelReason: "access_request_approve",
        vaultRequest: { kind: "other", id: "vreq-1" },
      }),
      NOW,
    );
    expect([invalidRef.outcomeKind, invalidRef.outcomeLabel]).toEqual(["withdrawn", "Withdrawn"]);

    const infoRow = model.historyRowOf(
      makeRequest("info-cancel", {
        status: "cancelled",
        expectReply: false,
        inboxKind: "info",
        cancelReason: "access_request_approve",
      }),
      NOW,
    );
    expect([infoRow.outcomeKind, infoRow.outcomeLabel]).toEqual(["info", "Information"]);
  });
});

describe("long notice list rows", () => {
  const noticeReq = (id: string, extra: Record<string, unknown> = {}): InboxRequest => ({
    id,
    status: "cancelled",
    cancelReason: "notify_only",
    expectReply: false,
    inboxKind: "notice",
    unread: true,
    tags: ["kind:notice"],
    source: { kind: "agent", agentId: "ada", displayName: "Ada", sessionKey: "agent:ada:main" },
    createdAt: new Date(NOW - 5 * MIN).toISOString(),
    updatedAt: new Date(NOW - 5 * MIN).toISOString(),
    ...extra,
  });

  it("uses the split title and start of the rest as preview when no tagline is set, keeping order, counts, unread and askChanged intact", () => {
    const bodyText =
      "Greenhouse check finished. No valves moved.\n\nOpen items:\n• Bench two needs potting mix.\n• Water meter needs a fresh battery.";
    const req = noticeReq("n-long", { question: bodyText });
    const row = model.waitingRowOf(req, NOW);
    expect(row.subject).toBe("Greenhouse check finished.");
    expect(row.tagline).toBe("No valves moved.");
    expect(row.unread).toBe(true);
    expect(row.isInfo).toBe(true);

    const hist = model.historyRowOf(req, NOW);
    expect(hist.subject).toBe("Greenhouse check finished.");

    // Explicit tagline wins over the split preview.
    const withTagline = model.waitingRowOf(noticeReq("n-tag", { question: bodyText, tagline: "Explicit summary" }), NOW);
    expect(withTagline.subject).toBe("Greenhouse check finished.");
    expect(withTagline.tagline).toBe("Explicit summary");

    // askChanged still detects edits to the later text in question.
    const edited = model.waitingRowOf(noticeReq("n-long", { question: bodyText.replace("No valves moved.", "One valve opened.") }), NOW);
    expect(model.askChanged(row.askSig, edited.askSig)).toBe(true);

    // Order and actionable/unread counts remain unchanged.
    const q = model.waitingRowOf(makeRequest("q-1"), NOW);
    expect(model.sortWaiting([row, q]).map((r) => r.id)).toEqual(["q-1", "n-long"]);
    expect(model.waitingActionCount([row, q])).toBe(1);
    expect(model.unreadCount([row, q])).toBe(2);
  });

  it("leaves a long question row and a short notice row unchanged", () => {
    const longQ = model.waitingRowOf(
      makeRequest("q-long", {
        question: "Approve the kiln schedule?\nTwo batches are queued for Saturday morning.",
        tagline: "",
        context: "",
      }),
      NOW,
    );
    expect(longQ.subject).toBe("Approve the kiln schedule? Two batches are queued for Saturday morning.");

    const shortNotice = model.waitingRowOf(noticeReq("n-short", { question: "The kiln cooled overnight." }), NOW);
    expect(shortNotice.subject).toBe("The kiln cooled overnight.");
    expect(shortNotice.tagline).toBe("");
  });
});
