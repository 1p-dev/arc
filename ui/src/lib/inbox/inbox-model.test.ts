import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appQuestionText } from "@/apps-ui/question-readers";
import { clearArcLiveGlobals, pinTimeZone, runArcLiveScripts } from "@/components/apps/arc-live.test-helpers";
import * as model from "./inbox-model";
import type { InboxRequest } from "./inbox-model";

/**
 * The Inbox page's model (`inbox-model.ts`), ported from Live arc's `inbox-model.js`: its own rules, then parity with
 * the script over a fixture set, so the port says what the Live arc tab says.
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

// --- Parity with Live arc's script ---------------------------------------------------------------------------------

type ScriptModel = typeof model & { NO_REPLY_YET_MS: number; DUE_SOON_MS: number; DISMISS_UNDO_MS: number };
type ScriptArcModel = Required<model.NamesFromTreeDeps>;

const iso = (ms: number) => new Date(ms).toISOString();

/** Every shape the Inbox meets, as the server sends it. */
function fixtures(): InboxRequest[] {
  return [
    makeRequest("plain"),
    makeRequest("md", {
      question: "**Merge** the `fix` into [main](https://example.com/main) _now_?\nSecond line",
      tagline: "",
      context: "- Merge the **fix** into main now? Second line\n\n* The real *tagline* with `code`\nMore",
    }),
    makeRequest("ctx-only", { tagline: null, context: "\n\n• First bullet line\nSecond" }),
    makeRequest("no-question", { question: "", tagline: undefined, context: undefined }),
    makeRequest("info-notice", { inboxKind: "notice", expectReply: false, tags: ["kind:info", "release"], unread: true }),
    makeRequest("info-expects", { expectsReply: false, inboxKind: "question" }),
    makeRequest("info-kind-test", { tags: ["kind:test", "#Ops", "ops", "Release"] }),
    makeRequest("legacy-critical", { urgency: "critical", priority: undefined, reason: "  prod is down " }),
    makeRequest("legacy-fyi", { urgency: "fyi", priority: "" }),
    makeRequest("legacy-quiet", { urgency: "quiet", priority: null, inboxKind: "notice" }),
    makeRequest("urgent-high", { urgency: "URGENT", priority: " High ", reason: "now" }),
    makeRequest("low-prio", { priority: "low" }),
    makeRequest("dl-past", { deadline: iso(NOW - 3 * HOUR) }),
    makeRequest("dl-soon", { deadline: iso(NOW + 45 * MIN) }),
    makeRequest("dl-today", { deadline: iso(NOW + 15 * HOUR) }),
    makeRequest("dl-tomorrow-morning", { deadline: iso(NOW + 17 * HOUR) }),
    makeRequest("dl-days", { deadline: iso(NOW + 3 * DAY) }),
    makeRequest("dl-far", { deadline: iso(NOW + 20 * DAY) }),
    makeRequest("dl-number", { deadline: NOW + 4 * HOUR, createdAt: NOW - 3 * DAY, updatedAt: null }),
    makeRequest("dl-info", { deadline: iso(NOW + 30 * MIN), inboxKind: "notice" }),
    makeRequest("rev-updated", { updatedMark: true }),
    makeRequest("rev-updated-1", { updatedMark: 1, unread: false }),
    makeRequest("conv-answering", { conversationState: "answering" }),
    makeRequest("conv-replied", { conversationState: "replied" }),
    makeRequest("conv-no-reply-yet", { conversationState: "no_reply_yet" }),
    makeRequest("turn-answering", { replyTurnAt: iso(NOW - 3 * MIN) }),
    makeRequest("turn-no-reply", { replyTurnAt: iso(NOW - 12 * MIN), agentRepliedAt: iso(NOW - 20 * MIN) }),
    makeRequest("turn-replied", { replyTurnAt: iso(NOW - 12 * MIN), agentRepliedAt: iso(NOW - 1 * MIN) }),
    makeRequest("for-others", {
      tags: ["Recipient:Other", "kind:question"],
      recipientDisplayName: "  Bea ",
      channels: ["telegram", "GChat", "  ", 3, "carrier-pigeon", "constructor"],
    }),
    makeRequest("recipient-id", { recipientContactId: "c-123", channels: "telegram" }),
    makeRequest("options", {
      options: ["  Yes ", { label: "No" }, { label: 5 }, null, "", { value: "x" }],
      recommendation: " Yes ",
    }),
    makeRequest("approval", { tags: ["kind:approval"], inboxKind: "approval" }),
    makeRequest("flow-src", {
      tags: [],
      source: { kind: "flow", flowName: "nightly-build", sessionKey: "agent:flowbot:flowdown:1" },
      projectId: null,
      projectName: null,
    }),
    makeRequest("job-src", { source: { kind: "job", jobName: "agent:x:y" }, projectName: "deadbeefdeadbeef", projectId: "my-cool_project" }),
    makeRequest("cron-src", { source: { kind: "cron" }, projectName: "", projectId: "", tags: [`project:${PROJECT_ID}`] }),
    makeRequest("webhook-src", { source: { kind: "webhook" } }),
    makeRequest("harness-src", { source: { kind: "harness" } }),
    makeRequest("contact-src", { source: { kind: "contact", label: "Carol" } }),
    makeRequest("system-src", { source: { kind: "agent", sessionKey: "agent:system:main" } }),
    makeRequest("ui-src", { source: { agentId: "ui" } }),
    makeRequest("agent-from-key", { source: { kind: "agent", sessionKey: "agent:record-keeper:main" } }),
    makeRequest("agent-named-by-session", { source: { kind: "agent", sessionKey: "agent:named:s1" } }),
    makeRequest("agent-named-by-agent", { source: { kind: "agent", sessionKey: "agent:byagent:s9", displayName: "agent:byagent:s9" } }),
    makeRequest("raw-agent-id", { source: { agentId: "0123456789abcdef" } }),
    makeRequest("reply-to", { replyTo: " agent:ada:thread ", source: { kind: "contact" } }),
    makeRequest("no-source", { source: null }),
    makeRequest("unread-false", { unread: false }),
    makeRequest("unread-true-answering", { unread: true, conversationState: "answering" }),
    makeRequest("numeric-id", { id: 42 }),
    makeRequest("", { id: null, createdAt: "not a date", updatedAt: "" }),
    makeRequest("old", { createdAt: iso(NOW - 5 * DAY), updatedAt: iso(NOW - 3 * DAY) }),
    makeRequest("hours", { updatedAt: iso(NOW - 30 * HOUR) }),
    makeRequest("just-now", { updatedAt: iso(NOW - 10_000) }),
    makeRequest("same-time-b", { updatedAt: iso(NOW - 5 * MIN) }),
    makeRequest("same-time-a", { updatedAt: iso(NOW - 5 * MIN) }),
    // History outcomes.
    makeRequest("h-answered", { status: "answered", answer: "**Ship** it", answeredAt: iso(NOW - 2 * MIN), answeredVia: "telegram" }),
    makeRequest("h-answered-app", { status: "Answered", answeredVia: "arc-app", answeredFrom: { displayName: " Mission Control " }, answeredAt: iso(NOW - HOUR) }),
    makeRequest("h-answered-app-unnamed", { status: "answered", answeredVia: "arc-app", answeredFrom: null }),
    makeRequest("h-answered-inapp", { status: "answered", answer: "", answeredVia: "in-app", answeredAt: null, updatedAt: null, createdAt: null }),
    makeRequest("h-answered-via-only", { status: "answered", answeredVia: "mcp", answeredAt: null, updatedAt: null, createdAt: null }),
    makeRequest("h-answered-custom", { status: "answered", answeredVia: "google_chat-bridge", answeredAt: iso(NOW - 3 * DAY) }),
    makeRequest("h-answered-wa", { status: "answered", answeredVia: "WhatsApp" }),
    makeRequest("h-answered-email", { status: "answered", answeredVia: "email" }),
    makeRequest("h-settled", { status: "closed", answer: "Settled in conversation", answeredAt: iso(NOW - 19 * MIN) }),
    makeRequest("h-settled-bare", { status: "closed", answeredAt: null, updatedAt: null, createdAt: null }),
    makeRequest("h-dismissed", { status: "dismissed", dismissedAt: iso(NOW - 34 * MIN) }),
    makeRequest("h-dismissed-reason", { status: "dismissed", cancelReason: "Not *needed* any more" }),
    makeRequest("h-dismissed-machine", { status: "dismissed", cancelReason: "cancelled_by_operator" }),
    makeRequest("h-cancelled", { status: "cancelled", cancelReason: "no longer needed" }),
    makeRequest("h-cancelled-superseded", { status: "cancelled", cancelReason: "superseded" }),
    makeRequest("h-cancelled-replaced", { status: "cancelled", cancelReason: "Replaced" }),
    makeRequest("h-cancelled-test", { status: "cancelled", cancelReason: "test_send" }),
    makeRequest("h-cancelled-expired", { status: "cancelled", cancelReason: "expired" }),
    makeRequest("h-cancelled-timed-out", { status: "cancelled", cancelReason: "timed_out" }),
    makeRequest("h-expired", { status: "timed_out", updatedAt: iso(NOW - 60 * MIN) }),
    makeRequest("h-expired-bare", { status: "timed_out", updatedAt: null, createdAt: null }),
    makeRequest("h-withdrawn-unknown", { status: "weird", source: { kind: "flow" } }),
    makeRequest("h-no-status", { status: null }),
  ];
}

const OPTS: model.InboxRowOptions = {
  namesBySession: { "agent:named:s1": "Named by session" },
  namesByAgent: { byagent: "Named by agent" },
  projectNames: { "my-cool_project": "Cool Project" },
};

describe("inbox model parity with Live arc's inbox-model.js", () => {
  let js: ScriptModel;
  let arcModel: ScriptArcModel;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    // The Live arc page has Arc's question readers on `PlayerOneUI` (org-chart-entry.tsx), so `ArcLiveQuestion.plain`
    // reads with `questionPlain` there, as the port does.
    (window as unknown as { PlayerOneUI: unknown }).PlayerOneUI = Object.freeze({ questionText: appQuestionText });
    runArcLiveScripts(["dom.js", "model.js", "question.js", "inbox-model.js"]);
    const w = window as unknown as { ArcLiveInboxModel: ScriptModel; ArcLiveModel: ScriptArcModel };
    js = w.ArcLiveInboxModel;
    arcModel = w.ArcLiveModel;
  });

  afterEach(() => {
    vi.useRealTimers();
    clearArcLiveGlobals();
  });

  it("exports the script's names and constants", () => {
    const names = Object.keys(js).sort();
    for (const name of names) expect(model, name).toHaveProperty(name);
    expect([model.NO_REPLY_YET_MS, model.DUE_SOON_MS, model.DISMISS_UNDO_MS]).toEqual([js.NO_REPLY_YET_MS, js.DUE_SOON_MS, js.DISMISS_UNDO_MS]);
    expect(model.STATE_LABELS).toEqual(js.STATE_LABELS);
    expect(model.HISTORY_OUTCOME_LABELS).toEqual(js.HISTORY_OUTCOME_LABELS);
  });

  it("normalises every fixture to the same Waiting and History rows, with and without name lookups", () => {
    const reqs = fixtures();
    for (const now of [NOW, NOW + 6 * MIN, undefined]) {
      for (const opts of [undefined, OPTS, { forOthers: true }]) {
        for (const req of reqs) {
          const label = `${String(req.id)} @ ${now} ${JSON.stringify(opts)}`;
          expect(model.waitingRowOf(req, now, opts), label).toEqual(js.waitingRowOf(req, now, opts));
          expect(model.historyRowOf(req, now, opts), label).toEqual(js.historyRowOf(req, now, opts));
          expect(model.senderOf(req, opts), label).toEqual(js.senderOf(req, opts));
        }
      }
    }
    for (const req of [...reqs, null, undefined, {}]) {
      expect(model.askSignatureOf(req), String(req?.id)).toEqual(js.askSignatureOf(req));
      expect(model.isForOthers(req)).toBe(js.isForOthers(req));
      expect(model.isInfoEntry(req)).toBe(js.isInfoEntry(req));
      expect(model.freeTagsOf(req)).toEqual(js.freeTagsOf(req));
      expect(model.waitingStateOf(req, NOW)).toBe(js.waitingStateOf(req, NOW));
      expect(model.conversationStateOf(req, NOW)).toBe(js.conversationStateOf(req, NOW));
    }
    expect(model.waitingRowOf(null, NOW)).toEqual(js.waitingRowOf(null, NOW));
    expect(model.historyRowOf(undefined, NOW)).toEqual(js.historyRowOf(undefined, NOW));
    expect(model.senderOf(null)).toEqual(js.senderOf(null));
  });

  it("sorts, filters and counts the same rows the same way", () => {
    const reqs = fixtures();
    const waiting = reqs.map((r) => model.waitingRowOf(r, NOW, OPTS));
    const jsWaiting = reqs.map((r) => js.waitingRowOf(r, NOW, OPTS));
    const history = reqs.map((r) => model.historyRowOf(r, NOW, OPTS));
    const jsHistory = reqs.map((r) => js.historyRowOf(r, NOW, OPTS));

    const bumps = { "dl-far": NOW - MIN, "info-notice": NOW, plain: NOW - 2 * MIN };
    expect(model.sortWaiting(waiting).map((r) => r.id)).toEqual(js.sortWaiting(jsWaiting).map((r) => r.id));
    expect(model.sortWaiting(waiting, bumps).map((r) => r.id)).toEqual(js.sortWaiting(jsWaiting, bumps).map((r) => r.id));
    expect(model.sortWaiting([...waiting].reverse()).map((r) => r.id)).toEqual(js.sortWaiting([...jsWaiting].reverse()).map((r) => r.id));

    expect(model.tagFiltersOf(waiting)).toEqual(js.tagFiltersOf(jsWaiting));
    expect(model.tagFiltersOf(history)).toEqual(js.tagFiltersOf(jsHistory));
    const manyTags = Array.from({ length: 20 }, (_, i) => model.waitingRowOf(makeRequest(`t${i}`, { tags: [`tag-${i % 15}`] }), NOW));
    const jsManyTags = Array.from({ length: 20 }, (_, i) => js.waitingRowOf(makeRequest(`t${i}`, { tags: [`tag-${i % 15}`] }), NOW));
    expect(model.tagFiltersOf(manyTags)).toEqual(js.tagFiltersOf(jsManyTags));
    expect(model.tagFiltersOf([{ tag: "#approval" }, { freeTags: [], tag: "#flow" }, { tag: "#approval" }])).toEqual(
      js.tagFiltersOf([{ tag: "#approval" }, { freeTags: [], tag: "#flow" }, { tag: "#approval" }]),
    );

    for (const pill of [...model.tagFiltersOf(waiting), "All", "", null, undefined, "ops", "#OPS", "#nothing", "#approval", "#flow"]) {
      expect(model.filterByTag(waiting, pill).map((r) => r.id), String(pill)).toEqual(js.filterByTag(jsWaiting, pill).map((r) => r.id));
      expect(model.filterByTag(history, pill).map((r) => r.id), String(pill)).toEqual(js.filterByTag(jsHistory, pill).map((r) => r.id));
    }

    expect(model.waitingActionCount(waiting)).toBe(js.waitingActionCount(jsWaiting));
    expect(model.unreadCount(waiting)).toBe(js.unreadCount(jsWaiting));
    expect(model.unreadCount([...waiting, null, undefined])).toBe(js.unreadCount([...jsWaiting, null, undefined]));
  });

  it("orders through the tracker the same way across opens, edits, newcomers and forgets", () => {
    const steps: Array<{ op: "reopen" | "open" | "forget" | "reset"; reqs?: InboxRequest[]; at?: number; id?: string }> = [
      { op: "open", reqs: fixtures().slice(0, 12), at: NOW },
      { op: "open", reqs: [...fixtures().slice(0, 12), makeRequest("newcomer", { priority: "high" })], at: NOW + MIN },
      { op: "open", reqs: [makeRequest("plain", { question: "Changed?" }), ...fixtures().slice(1, 12)], at: NOW + 2 * MIN },
      { op: "reopen", reqs: [makeRequest("plain", { question: "Changed?" }), ...fixtures().slice(1, 14)], at: NOW + 3 * MIN },
      { op: "open", reqs: [makeRequest("dl-soon", { deadline: iso(NOW + 10 * MIN) }), ...fixtures().slice(0, 12)], at: NOW + 4 * MIN },
      { op: "forget", id: "plain" },
      { op: "reopen", reqs: fixtures().slice(0, 16), at: NOW + 5 * MIN },
      { op: "reset" },
      { op: "open", reqs: fixtures().slice(4, 20), at: NOW + 6 * MIN },
    ];
    const ts = model.createOrderTracker();
    const sc = js.createOrderTracker();
    for (const step of steps) {
      if (step.op === "forget") {
        ts.forget(step.id);
        sc.forget(step.id);
      } else if (step.op === "reset") {
        ts.reset();
        sc.reset();
      } else {
        const rows = step.reqs.map((r) => model.waitingRowOf(r, step.at));
        const jsRows = step.reqs.map((r) => js.waitingRowOf(r, step.at));
        const ours = step.op === "reopen" ? ts.reopen(rows, step.at) : ts.orderWhileOpen(rows, step.at);
        const theirs = step.op === "reopen" ? sc.reopen(jsRows, step.at) : sc.orderWhileOpen(jsRows, step.at);
        expect(ours.map((r) => r.id), JSON.stringify(step.op)).toEqual(theirs.map((r) => r.id));
      }
      expect(ts.hasPendingBumps()).toBe(sc.hasPendingBumps());
    }
  });

  it("says ages, deadlines and channels the same way", () => {
    const moments = [
      null,
      NaN,
      Infinity,
      NOW + HOUR,
      NOW,
      NOW - 30_000,
      NOW - 59 * MIN,
      NOW - 2 * HOUR,
      NOW - 47 * HOUR,
      NOW - 49 * HOUR,
      NOW - 40 * DAY,
      NOW - 3 * HOUR,
      NOW + 30 * MIN,
      NOW + 15 * HOUR,
      NOW + 17 * HOUR,
      NOW + 20 * HOUR,
      NOW + 3 * DAY,
      NOW + 6 * DAY,
      NOW + 20 * DAY,
      NOW - 2 * DAY,
      // From 23:00 (`NOW + 22h`): 17h and 18.5h ahead are tomorrow, either side of the 18-hour clock window.
      NOW + 39 * HOUR,
      NOW + 40.5 * HOUR,
    ];
    for (const ms of moments) {
      for (const now of [NOW, NOW + 22 * HOUR, undefined, 0]) {
        expect(model.compactAge(ms, now), `${ms} ${now}`).toBe(js.compactAge(ms, now));
        expect(model.deadlineLabel(ms, now), `${ms} ${now}`).toBe(js.deadlineLabel(ms, now));
      }
    }
    const vias: Array<[unknown, { displayName?: unknown } | null | undefined]> = [
      [undefined, undefined],
      ["", null],
      [" In-App ", null],
      ["telegram", null],
      ["WHATSAPP", null],
      ["email", null],
      ["mcp", null],
      ["arc-app", { displayName: " Ops board " }],
      ["arc-app", { displayName: "" }],
      ["arc-app", { displayName: 7 }],
      ["arc-app", null],
      ["google_chat-bridge", null],
      [42, null],
    ];
    for (const [via, from] of vias) expect(model.viaLabel(via, from), String(via)).toBe(js.viaLabel(via, from));
  });

  it("names chats from a tree the same way, with Live arc's naming handed in or without it", () => {
    const tree = {
      rootKey: "agent:main:main",
      divisions: [{ id: "ops", name: "Ops" }],
      sessions: [
        { key: "agent:ada:main", title: "Ada's desk" },
        { key: "agent:ops-lead:main", label: "lead:ops" },
        { key: "agent:bea:main", label: "Bea" },
        { key: "agent:bea:second", label: "Bea two" },
        { key: "agent:rk:main", agentId: "record-keeper" },
        { key: "agent:raw:main", title: "agent:raw:main" },
        { key: "", title: "No key" },
        null,
        { key: "custom-key", agentId: "carol", description: "Carol's chat" },
        { key: "odd-key", title: "Odd" },
      ],
    } as model.InboxTree;
    expect(model.namesFromTree(tree)).toEqual(
      (() => {
        // The script without Live arc's model: name by title, else label.
        const saved = (window as unknown as { ArcLiveModel?: unknown }).ArcLiveModel;
        delete (window as unknown as { ArcLiveModel?: unknown }).ArcLiveModel;
        try {
          return js.namesFromTree(tree);
        } finally {
          (window as unknown as { ArcLiveModel?: unknown }).ArcLiveModel = saved;
        }
      })(),
    );
    const deps = { divisionNamesOf: arcModel.divisionNamesOf, nameOf: arcModel.nameOf };
    expect(model.namesFromTree(tree, deps)).toEqual(js.namesFromTree(tree));
    expect(model.namesFromTree(null, deps)).toEqual(js.namesFromTree(null));
    expect(model.namesFromTree({ sessions: null })).toEqual(js.namesFromTree({ sessions: null }));
  });
});
