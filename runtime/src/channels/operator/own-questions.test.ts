import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onArcChanged, type ArcChangedPayload } from "../../arc-live/events.js";
import { addChannel } from "../../flowdown/runtime/contacts.js";
import { ensureOperatorCard } from "../../flowdown/runtime/operator-card.js";
import {
  clearNotificationChannelsForTests,
  createContactMode,
  createWebUiNotificationChannel,
  registerNotificationChannel,
  switchContactMode,
} from "../../notifications/index.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { askOwnQuestion, informOwnEntry, replaceOwnQuestion } from "./ask-own-question.js";
import {
  answerOwnQuestionHere,
  closeOwnEntry,
  listOwnEntries,
  listOwnQuestions,
  MAX_OPEN_QUESTIONS_PER_CHAT,
  moveOwnReminder,
  updateOwnQuestion,
  withdrawOwnQuestion,
} from "./own-questions.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  dismissOperatorRequest,
  escalateDueReminders,
  getOperatorRequest,
  listOperatorRequests,
  markOperatorNoticesRead,
  notifyOpenChat,
  notifyOperator,
  operatorDeadlineTimerFiresAtForTests,
  respondToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  startOperatorDeadlineTimer,
  stopOperatorDeadlineTimer,
} from "./registry.js";
import { installOperatorChatBridge, type OperatorChatBridge } from "./request-entries.js";

/**
 * A chat manages the questions it asked the operator: ask, list, update,
 * replace, withdraw, record an answer given in the chat, and move a reminder.
 * Only the chat that asked: the row names it, so the caller's word counts for
 * nothing, and every other kind of request answers "not found". On the real
 * registry over an in-memory database.
 */

const CHAT = "agent:main:aa:chat-1";
const OTHER_CHAT = "agent:main:aa:chat-2";
const SOURCE = { kind: "agent", agentId: "main", sessionKey: CHAT } as const;
const START = Date.parse("2026-11-26T10:00:00.000Z");

let heard: ArcChangedPayload[] = [];
let off: () => void = () => undefined;
let uninstall: (() => void) | null = null;
let edits: Array<Parameters<NonNullable<OperatorChatBridge["editMessage"]>>[0]> = [];
let turns: Array<Parameters<OperatorChatBridge["deliverTurn"]>[0]> = [];
let sends: Array<{ channel: string; text: string }> = [];

let workModeId = "";
let currentModeId = "";

function setMode(which: "work-test" | "current-test"): void {
  switchContactMode({ modeId: which === "work-test" ? workModeId : currentModeId });
}

function seedOperatorModes(active: "work-test" | "current-test" = "work-test"): void {
  const card = ensureOperatorCard();
  addChannel({
    contactId: card.id,
    channel: "telegram",
    address: "c-1",
    verified: true,
    verifiedBy: "operator",
  });
  addChannel({
    contactId: card.id,
    channel: "slack",
    address: "U1",
    verified: true,
    verifiedBy: "operator",
  });
  workModeId = createContactMode({
    contactId: card.id,
    name: "Work Test",
    routing: {
      urgent: { channels: ["telegram", "slack"], strategy: "all-at-once" },
      normal: { channels: ["in-app", "telegram"], strategy: "one-after-another", stepWaitMs: 10 * 60_000 },
      low: { channels: ["in-app"], strategy: "all-at-once" },
    },
  }).mode.id;
  currentModeId = createContactMode({
    contactId: card.id,
    name: "Current Test",
    routing: {
      urgent: { channels: ["telegram", "slack"], strategy: "all-at-once" },
      normal: { channels: ["telegram", "in-app"], strategy: "all-at-once" },
      low: { channels: ["in-app"], strategy: "all-at-once" },
    },
  }).mode.id;
  setMode(active);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  setOrchestrationDbPathForTests(":memory:");
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
  registerNotificationChannel(
    createWebUiNotificationChannel({
      hasConnectedBrowser: () => true,
      emitAlert: () => undefined,
    }),
  );
  seedOperatorModes("work-test");
  sends = [];
  setOperatorOutboundSender(async ({ channel, text }) => {
    sends.push({ channel, text });
    return { ok: true, messageId: `m-${sends.length}`, conversationId: "c-1" };
  });
  heard = [];
  edits = [];
  turns = [];
  off = onArcChanged((change) => heard.push(change));
  uninstall = installOperatorChatBridge({
    appendPassive: async () => undefined,
    deliverTurn: async (params) => {
      turns.push(params);
    },
    chatTitle: () => undefined,
    editMessage: async (params) => {
      edits.push(params);
      return true;
    },
  });
});

afterEach(() => {
  stopOperatorDeadlineTimer();
  uninstall?.();
  off();
  vi.useRealTimers();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
});

const questionChanges = () => heard.filter((change) => change.what === "session" && change.reason === "question");

const ask = (extra: Partial<Parameters<typeof askOwnQuestion>[0]> = {}) =>
  askOwnQuestion({ agentId: "main", sessionKey: CHAT, question: "Ship it?", ...extra });

async function askQuiet(): Promise<string> {
  const asked = await ask({ urgency: "quiet" });
  if (!asked.ok) {
    throw new Error(asked.error);
  }
  return asked.requestId;
}

/** Make a quiet question's reminder due and push it, as the timer would. */
async function pushNow(requestId: string): Promise<void> {
  getOrchestrationDb()
    .prepare("UPDATE operator_requests SET remindAt = ? WHERE id = ?")
    .run("2000-01-01T00:00:00.000Z", requestId);
  await escalateDueReminders();
}

describe("a chat asks a question", () => {
  it("quiet: on Now and the bell only, nothing sent, a reminder set", async () => {
    const asked = await ask({ urgency: "quiet", context: "Recommend yes" });
    expect(asked).toMatchObject({ ok: true, urgency: "normal", notifiedChannels: ["in-app"], failedChannels: [] });
    expect(sends).toEqual([]);
    expect(getOperatorRequest((asked as { requestId: string }).requestId)).toMatchObject({
      status: "pending",
      urgency: "normal",
      context: "Recommend yes",
      channels: ["in-app"],
      source: { kind: "agent", agentId: "main", sessionKey: CHAT },
      remindAt: new Date(START + 10 * 60_000).toISOString(),
    });
  });

  it("normal in all-at-once mode: goes straight to configured channels, and legacy quiet aliases normal", async () => {
    setMode("current-test");
    await ask();
    expect(sends.map((entry) => entry.channel)).toEqual(["telegram"]);

    sends = [];
    const aliased = await ask({ urgency: "quiet" });
    expect(aliased).toMatchObject({ ok: true, urgency: "normal" });
    expect(sends.map((entry) => entry.channel)).toEqual(["telegram"]);
  });

  it("urgent: stores urgent with its reason, routes to urgent channels, and is never quiet", async () => {
    const asked = await ask({ urgency: "urgent", reason: "Disk is at 99%." });
    expect(sends.map((entry) => entry.channel)).toEqual(["telegram", "slack"]);
    expect(sends[0]?.text).toContain("Urgent: Disk is at 99%.");
    const request = getOperatorRequest((asked as { requestId: string }).requestId);
    expect(request).toMatchObject({ urgency: "urgent", reason: "Disk is at 99%." });
    expect(request).not.toHaveProperty("remindAt");
  });

  it("is refused without a chat, a question, a known urgency, an urgent reason, or a sensible expiry", async () => {
    expect(await ask({ sessionKey: "  " })).toEqual({ ok: false, error: "no_chat" });
    expect(await ask({ question: "  " })).toEqual({ ok: false, error: "missing_question" });
    expect(await ask({ urgency: "whenever" as never })).toEqual({ ok: false, error: "bad_urgency" });
    expect(await ask({ urgency: "urgent" })).toMatchObject({ ok: false, error: "urgent_reason_required" });
    expect(await ask({ expiresInMs: 0 })).toEqual({ ok: false, error: "bad_expiry" });
    expect(await ask({ expiresInMs: Number.NaN })).toEqual({ ok: false, error: "bad_expiry" });
    expect(await ask({ expiresInMs: 365 * 24 * 60 * 60_000 })).toEqual({ ok: false, error: "bad_expiry" });
    expect(listOperatorRequests()).toEqual([]);
    expect(sends).toEqual([]);
  });

  it("is refused past the open-question limit of one chat, and another chat is not held to it", async () => {
    for (let i = 0; i < MAX_OPEN_QUESTIONS_PER_CHAT; i++) {
      expect((await ask({ urgency: "quiet", question: `Q${i}?` })).ok).toBe(true);
    }
    expect(await ask({ urgency: "quiet" })).toEqual({ ok: false, error: "too_many_open_questions" });
    expect((await ask({ urgency: "quiet", sessionKey: OTHER_CHAT })).ok).toBe(true);
  });

  it("takes choices, which are tidied the way every ask tidies them", async () => {
    const asked = await ask({ urgency: "quiet", options: [" Yes ", "yes", "No", ""] });
    expect(getOperatorRequest((asked as { requestId: string }).requestId)?.options).toEqual(["Yes", "No"]);
  });
});

describe("a chat lists its open questions", () => {
  it("lists its own pending questions, and nothing of another chat, a notice, a nudge or a settled question", async () => {
    const mine = await askQuiet();
    const answered = await askQuiet();
    await respondToOperatorRequest({ requestId: answered, answer: "yes", via: "in-app" });
    await askOperator({ question: "Theirs?", source: { kind: "agent", agentId: "main", sessionKey: OTHER_CHAT } });
    await askOperator({ question: "A flow's?", source: { kind: "flow", runId: "r", dispatchId: "d", stepName: "s" } });
    await notifyOperator({ message: "Heads up", source: SOURCE });
    await notifyOpenChat({ prompt: "Try the tour", source: SOURCE });

    expect(listOwnQuestions(CHAT).map((request) => request.id)).toEqual([mine]);
    expect(listOwnQuestions(OTHER_CHAT).map((request) => request.question)).toEqual(["Theirs?"]);
    expect(listOwnQuestions("   ")).toEqual([]);
  });
});

describe("a chat lists and updates its own information entry while it is still unread", () => {
  async function inform(sessionKey = CHAT, question = "Build is green"): Promise<string> {
    const informed = await informOwnEntry({ agentId: "main", sessionKey, question });
    if (!informed.ok) {
      throw new Error(informed.error);
    }
    return informed.requestId;
  }
  const bell = () => listOperatorRequests({ unreadNotices: true, limit: 50 }).map((request) => request.id);

  it("is filed settled at birth, and list shows it beside the chat's questions, never another chat's", async () => {
    const asked = await askQuiet();
    const info = await inform();
    await inform(OTHER_CHAT, "Theirs");
    await notifyOperator({ message: "Heads up", source: SOURCE });

    expect(getOperatorRequest(info)).toMatchObject({ status: "cancelled", cancelReason: "info_only", unread: true });
    expect(listOwnEntries(CHAT).map((request) => request.id)).toEqual([asked, info]);
    expect(listOwnEntries(OTHER_CHAT).map((request) => request.question)).toEqual(["Theirs"]);
    expect(listOwnEntries("   ")).toEqual([]);
    // The open-question cap still counts questions only.
    expect(listOwnQuestions(CHAT).map((request) => request.id)).toEqual([asked]);
  });

  it("updates in place, keeps one unread bell entry, and announces the change once", async () => {
    const info = await inform();
    expect(bell()).toEqual([info]);
    heard = [];

    expect(updateOwnQuestion({ requestId: info, sessionKey: CHAT, question: "Build is green on main" })).toEqual({
      ok: true,
      revision: 2,
    });
    expect(getOperatorRequest(info)).toMatchObject({
      question: "Build is green on main",
      status: "cancelled",
      unread: true,
      revision: 2,
    });
    expect(getOperatorRequest(info)?.revisions?.[0]?.question).toBe("Build is green");
    expect(bell()).toEqual([info]);
    // An information entry is announced to the open Inbox list (#1555), never as a chat question.
    expect(heard.filter((change) => change.what === "inbox" && change.reason === "question")).toHaveLength(1);
    expect(questionChanges()).toEqual([]);
    expect(turns).toEqual([]);
  });

  it("refuses choices: an information entry has nothing to answer", async () => {
    const info = await inform();
    const before = getOperatorRequest(info);
    expect(updateOwnQuestion({ requestId: info, sessionKey: CHAT, options: ["Yes", "No"] })).toEqual({
      ok: false,
      error: "info_takes_no_choices",
    });
    expect(updateOwnQuestion({ requestId: info, sessionKey: CHAT, recommendation: "Yes" })).toEqual({
      ok: false,
      error: "info_takes_no_choices",
    });
    expect(getOperatorRequest(info)).toEqual(before);
  });

  it("once the operator reads it, list drops it and update says it was read", async () => {
    const info = await inform();
    markOperatorNoticesRead([info]);
    expect(listOwnEntries(CHAT)).toEqual([]);
    expect(updateOwnQuestion({ requestId: info, sessionKey: CHAT, question: "Changed" })).toEqual({
      ok: false,
      error: "already_read",
    });
    expect(getOperatorRequest(info)?.question).toBe("Build is green");
  });

  it("once the chat closes it, list drops it and update says it was closed, not read", async () => {
    const info = await inform();
    expect(await closeOwnEntry({ requestId: info, sessionKey: CHAT, outcome: "Deployed" })).toEqual({
      ok: true,
      outcome: "Deployed",
    });
    expect(listOwnEntries(CHAT)).toEqual([]);
    expect(updateOwnQuestion({ requestId: info, sessionKey: CHAT, question: "Changed" })).toEqual({
      ok: false,
      error: "already_closed",
      outcome: "Deployed",
    });
    expect(getOperatorRequest(info)?.question).toBe("Build is green");
  });

  it("once the operator dismisses it, even inside the undo window, list drops it and update refuses", async () => {
    const info = await inform();
    await dismissOperatorRequest({ requestId: info, via: "in-app" });
    expect(listOwnEntries(CHAT)).toEqual([]);
    expect(updateOwnQuestion({ requestId: info, sessionKey: CHAT, question: "Changed" })).toEqual({
      ok: false,
      error: "already_dismissed",
    });
    expect(getOperatorRequest(info)?.question).toBe("Build is green");
  });

  it("close says how the operator settled it, and leaves the entry as it was", async () => {
    const read = await inform();
    markOperatorNoticesRead([read]);
    const dismissed = await inform();
    await dismissOperatorRequest({ requestId: dismissed, via: "in-app" });

    for (const [requestId, error] of [
      [read, "already_read"],
      [dismissed, "already_dismissed"],
    ] as const) {
      const before = getOperatorRequest(requestId);
      expect(await closeOwnEntry({ requestId, sessionKey: CHAT, outcome: "Deployed" })).toEqual({ ok: false, error });
      expect(getOperatorRequest(requestId)).toEqual(before);
    }

    // A question that was taken off answers as it always has.
    const withdrawn = await askQuiet();
    await withdrawOwnQuestion({ requestId: withdrawn, sessionKey: CHAT, reason: "out_of_date" });
    expect(await closeOwnEntry({ requestId: withdrawn, sessionKey: CHAT, outcome: "Deployed" })).toEqual({
      ok: false,
      error: "already_cancelled",
    });
  });

  it("another chat cannot list or update it, and is told not_found as for any unknown id", async () => {
    const info = await inform();
    expect(updateOwnQuestion({ requestId: info, sessionKey: OTHER_CHAT, question: "Hijacked" })).toEqual({
      ok: false,
      error: "not_found",
    });
    expect(listOwnEntries(OTHER_CHAT)).toEqual([]);
    expect(getOperatorRequest(info)?.question).toBe("Build is green");
  });
});

describe("a chat withdraws its own question", () => {
  it("takes it off what waits, with the reason, and tells the chat's pages", async () => {
    const requestId = await askQuiet();
    heard = [];

    expect(await withdrawOwnQuestion({ requestId, sessionKey: CHAT, reason: "answered_in_chat" })).toEqual({
      ok: true,
    });

    expect(getOperatorRequest(requestId)).toMatchObject({
      status: "cancelled",
      cancelReason: "withdrawn by the asking chat: the operator answered it in the chat",
    });
    expect(listOperatorRequests({ status: "pending" })).toEqual([]);
    expect(questionChanges()).toHaveLength(1);
  });

  it("records no answer as the operator's, and refuses a later answer", async () => {
    const requestId = await askQuiet();
    await withdrawOwnQuestion({ requestId, sessionKey: CHAT, reason: "out_of_date" });

    expect(getOperatorRequest(requestId)).not.toHaveProperty("answer", expect.anything());
    expect(await respondToOperatorRequest({ requestId, answer: "yes", via: "in-app" })).toMatchObject({
      ok: false,
      error: "already_cancelled",
    });
  });

  it("closes the copy already pushed to a channel", async () => {
    const requestId = await askQuiet();
    await pushNow(requestId);
    await withdrawOwnQuestion({ requestId, sessionKey: CHAT, reason: "out_of_date" });

    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ channel: "telegram", conversationId: "c-1", messageId: "m-1" });
    expect(edits[0].text).toContain("⌛");
  });

  it("does not undo an answer: an answered question stays answered, and the failure says what the answer was", async () => {
    const requestId = await askQuiet();
    await respondToOperatorRequest({ requestId, answer: "yes", via: "telegram" });
    expect(await withdrawOwnQuestion({ requestId, sessionKey: CHAT, reason: "out_of_date" })).toEqual({
      ok: false,
      error: "already_answered",
      answer: "yes",
      answeredVia: "telegram",
    });
    expect(getOperatorRequest(requestId)).toMatchObject({ status: "answered", answer: "yes" });
  });
});

describe("only the chat that asked may act on a question", () => {
  const actions: Array<[string, (requestId: string, sessionKey: string) => unknown]> = [
    ["withdraw", (requestId, sessionKey) => withdrawOwnQuestion({ requestId, sessionKey, reason: "out_of_date" })],
    ["answered_here", (requestId, sessionKey) => answerOwnQuestionHere({ requestId, sessionKey, answer: "yes" })],
    ["update", (requestId, sessionKey) => updateOwnQuestion({ requestId, sessionKey, question: "Changed?" })],
    ["remind", (requestId, sessionKey) => moveOwnReminder({ requestId, sessionKey, delayMs: 120_000 })],
    [
      "replace",
      (requestId, sessionKey) => replaceOwnQuestion({ agentId: "main", sessionKey, requestId, question: "New?" }),
    ],
  ];

  it.each(actions)(
    "%s: another chat of the same agent is refused, and the question is untouched",
    async (_name, act) => {
      const requestId = await askQuiet();
      const before = getOperatorRequest(requestId);
      expect(await act(requestId, OTHER_CHAT)).toEqual({ ok: false, error: "not_found" });
      expect(getOperatorRequest(requestId)).toEqual(before);
      expect(listOperatorRequests({ status: "pending" })).toHaveLength(1);
    },
  );

  it.each(actions)("%s: a key that is nearly the chat's is refused", async (_name, act) => {
    const requestId = await askQuiet();
    for (const sessionKey of [CHAT.toUpperCase(), CHAT.slice(0, -2), "", "   "]) {
      expect(await act(requestId, sessionKey)).toEqual({ ok: false, error: "not_found" });
    }
    expect(getOperatorRequest(requestId)?.status).toBe("pending");
  });

  it.each(actions)(
    "%s: an unknown id answers like another chat's question, so it cannot probe for requests",
    async (_name, act) => {
      const requestId = await askQuiet();
      expect(await act("op_nope", OTHER_CHAT)).toEqual(await act(requestId, OTHER_CHAT));
    },
  );

  it.each([
    ["a flow's question", { kind: "flow", runId: "run-1", dispatchId: "d-1", stepName: "approve" } as const],
    ["a job's question", { kind: "job", jobId: "job-1" } as const],
    ["a question from an agent with no chat", { kind: "agent", agentId: "main" } as const],
    ["a harness's question", { kind: "harness", contactId: "c-1", displayName: "Claude Code" } as const],
  ])("every action refuses %s", async (_what, source) => {
    const { requestId } = await askOperator({ question: "Ship it?", source });
    for (const [, act] of actions) {
      expect(await act(requestId, CHAT)).toEqual({ ok: false, error: "not_found" });
    }
    expect(getOperatorRequest(requestId)?.status).toBe("pending");
  });

  it("every action refuses a notice and a one-click nudge this chat sent, which are not questions", async () => {
    await notifyOperator({ message: "Heads up", source: SOURCE });
    await notifyOpenChat({ prompt: "Try the tour", source: SOURCE });
    const ids = listOperatorRequests().map((request) => request.id);
    expect(ids.length).toBeGreaterThan(1);
    for (const requestId of ids) {
      for (const [, act] of actions) {
        expect(await act(requestId, CHAT)).toEqual({ ok: false, error: "not_found" });
      }
    }
  });
});

describe("a chat records an answer the operator gave in it", () => {
  it("answers the question, as relayed by the asking chat, and tells that chat nothing it knows already", async () => {
    const requestId = await askQuiet();
    heard = [];

    expect(await answerOwnQuestionHere({ requestId, sessionKey: CHAT, answer: "  Yes, ship it  " })).toEqual({
      ok: true,
      answer: "Yes, ship it",
    });

    expect(getOperatorRequest(requestId)).toMatchObject({
      status: "answered",
      answer: "Yes, ship it",
      answeredVia: "chat",
      answeredFrom: { sessionKey: CHAT, displayName: "relayed by the asking chat" },
    });
    expect(listOperatorRequests({ status: "pending" })).toEqual([]);
    expect(questionChanges()).toHaveLength(1);
    expect(turns).toEqual([]);
  });

  it("turns a choice's number or text into the choice, as every other answer does", async () => {
    const first = await ask({ urgency: "quiet", options: ["Ship", "Hold"] });
    const second = await ask({ urgency: "quiet", options: ["Ship", "Hold"] });
    await answerOwnQuestionHere({
      requestId: (first as { requestId: string }).requestId,
      sessionKey: CHAT,
      answer: "2",
    });
    await answerOwnQuestionHere({
      requestId: (second as { requestId: string }).requestId,
      sessionKey: CHAT,
      answer: "ship",
    });
    expect(getOperatorRequest((first as { requestId: string }).requestId)?.answer).toBe("Hold");
    expect(getOperatorRequest((second as { requestId: string }).requestId)?.answer).toBe("Ship");
  });

  it("marks a copy already pushed to a channel as answered", async () => {
    const requestId = await askQuiet();
    await pushNow(requestId);
    await answerOwnQuestionHere({ requestId, sessionKey: CHAT, answer: "Yes" });
    expect(edits).toHaveLength(1);
    expect(edits[0].text).toContain("✅ Yes");
  });

  it("cannot settle a pushed question that was answered elsewhere first: the first answer stands and is reported", async () => {
    const requestId = await askQuiet();
    await pushNow(requestId);
    await respondToOperatorRequest({ requestId, answer: "No, hold", via: "telegram" });

    expect(await answerOwnQuestionHere({ requestId, sessionKey: CHAT, answer: "Yes" })).toEqual({
      ok: false,
      error: "already_answered",
      answer: "No, hold",
      answeredVia: "telegram",
    });
    expect(getOperatorRequest(requestId)).toMatchObject({
      status: "answered",
      answer: "No, hold",
      answeredVia: "telegram",
    });
  });

  it("cannot overwrite an answer that lands between the check and the write: the first stands and is reported", async () => {
    const requestId = await askQuiet();
    const db = getOrchestrationDb();
    const realPrepare = db.prepare.bind(db);
    let raced = false;
    const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      if (!raced && sql.includes("SET status = 'answered'")) {
        raced = true;
        realPrepare(
          "UPDATE operator_requests SET status = 'answered', answer = 'No, hold', answeredVia = 'telegram' WHERE id = ?",
        ).run(requestId);
      }
      return realPrepare(sql);
    }) as never);

    const result = await answerOwnQuestionHere({ requestId, sessionKey: CHAT, answer: "Yes" });
    spy.mockRestore();

    expect(raced).toBe(true);
    expect(result).toEqual({ ok: false, error: "already_answered", answer: "No, hold", answeredVia: "telegram" });
    expect(getOperatorRequest(requestId)).toMatchObject({
      status: "answered",
      answer: "No, hold",
      answeredVia: "telegram",
    });
    expect(getOperatorRequest(requestId)?.answeredFrom).toBeUndefined();
  });

  it("cannot settle a question that expired, or one taken off", async () => {
    const expired = await ask({ urgency: "quiet", expiresInMs: 120_000 });
    const taken = await askQuiet();
    await withdrawOwnQuestion({ requestId: taken, sessionKey: CHAT, reason: "out_of_date" });
    vi.setSystemTime(START + 3 * 60_000);

    expect(
      await answerOwnQuestionHere({
        requestId: (expired as { requestId: string }).requestId,
        sessionKey: CHAT,
        answer: "Yes",
      }),
    ).toEqual({
      ok: false,
      error: "already_timed_out",
    });
    expect(await answerOwnQuestionHere({ requestId: taken, sessionKey: CHAT, answer: "Yes" })).toEqual({
      ok: false,
      error: "already_cancelled",
    });
  });

  it("needs an answer, and not a huge one", async () => {
    const requestId = await askQuiet();
    expect(await answerOwnQuestionHere({ requestId, sessionKey: CHAT, answer: "   " })).toEqual({
      ok: false,
      error: "missing_answer",
    });
    expect(await answerOwnQuestionHere({ requestId, sessionKey: CHAT, answer: "x".repeat(4_001) })).toEqual({
      ok: false,
      error: "answer_too_long",
    });
    expect(getOperatorRequest(requestId)?.status).toBe("pending");
  });
});

describe("a chat changes a question before it reaches a channel", () => {
  it("changes the wording, context and choices in the same row, and Now reads again", async () => {
    const requestId = await askQuiet();
    const before = getOperatorRequest(requestId);
    heard = [];

    expect(
      updateOwnQuestion({
        requestId,
        sessionKey: CHAT,
        question: " Ship 4.0.39? ",
        context: "Now it is green",
        options: ["Yes", "No"],
      }),
    ).toEqual({ ok: true, revision: 2 });

    expect(getOperatorRequest(requestId)).toMatchObject({
      id: requestId,
      question: "Ship 4.0.39?",
      context: "Now it is green",
      options: ["Yes", "No"],
      deadline: before?.deadline,
      remindAt: before?.remindAt,
      createdAt: before?.createdAt,
    });
    expect(questionChanges()).toHaveLength(1);
  });

  it("clears the context or the choices when given empty ones, and leaves what it is not given", async () => {
    const asked = await ask({ urgency: "quiet", context: "Why", options: ["A", "B"] });
    const requestId = (asked as { requestId: string }).requestId;
    updateOwnQuestion({ requestId, sessionKey: CHAT, context: "", options: [] });
    const request = getOperatorRequest(requestId);
    expect(request?.question).toBe("Ship it?");
    expect(request).not.toHaveProperty("options");
    expect(request?.context).toBeUndefined();
  });

  it("refuses an empty question", async () => {
    const requestId = await askQuiet();
    expect(updateOwnQuestion({ requestId, sessionKey: CHAT, question: "  " })).toEqual({
      ok: false,
      error: "missing_question",
    });
  });

  it("allows updating in place after a copy has reached a channel and preserves the prior revision", async () => {
    const escalated = await askQuiet();
    await pushNow(escalated);
    setMode("current-test");
    const normal = await ask();
    for (const requestId of [escalated, (normal as { requestId: string }).requestId]) {
      const res = updateOwnQuestion({ requestId, sessionKey: CHAT, question: "Changed?" });
      expect(res).toEqual({ ok: true, revision: 2 });
      const updated = getOperatorRequest(requestId)!;
      expect(updated.question).toBe("Changed?");
      expect(updated.revision).toBe(2);
      expect(updated.updated).toBe(true);
      expect(updated.revisions).toHaveLength(1);
      expect(updated.revisions?.[0]?.question).toBe("Ship it?");
    }
  });
});

describe("a chat changes how long its question stays open", () => {
  const MINUTE = 60_000;
  const expiry = (requestId: string, expiresInMs: number) =>
    updateOwnQuestion({ requestId, sessionKey: CHAT, expiresInMs });

  it("counts the new time from now, longer or shorter, and the timer follows it", async () => {
    startOperatorDeadlineTimer();
    setMode("current-test");
    const asked = await ask({ hold: true, expiresInMs: 5 * MINUTE });
    const requestId = (asked as { requestId: string }).requestId;
    vi.setSystemTime(START + MINUTE);

    const longer = new Date(START + 1_441 * MINUTE).toISOString();
    expect(expiry(requestId, 1_440 * MINUTE)).toEqual({ ok: true, revision: 2, expiresAt: longer });
    expect(getOperatorRequest(requestId)?.deadline).toBe(longer);

    const shorter = new Date(START + 2 * MINUTE).toISOString();
    expect(expiry(requestId, MINUTE)).toEqual({ ok: true, revision: 3, expiresAt: shorter });
    expect(getOperatorRequest(requestId)?.deadline).toBe(shorter);
    expect(operatorDeadlineTimerFiresAtForTests()).toBe(START + 2 * MINUTE + 50);
  });

  it("brings a waiting reminder forward with a sooner expiry, and leaves one that is in time", async () => {
    const requestId = await askQuiet();
    expect(getOperatorRequest(requestId)?.remindAt).toBe(new Date(START + 10 * MINUTE).toISOString());
    expiry(requestId, 60 * MINUTE);
    expect(getOperatorRequest(requestId)?.remindAt).toBe(new Date(START + 10 * MINUTE).toISOString());
    expiry(requestId, 8 * MINUTE);
    expect(getOperatorRequest(requestId)?.remindAt).toBe(new Date(START + 4 * MINUTE).toISOString());
  });

  it("refuses a time that is no expiry, and one for an information entry, and changes nothing", async () => {
    const requestId = await askQuiet();
    const before = getOperatorRequest(requestId)?.deadline;
    for (const bad of [0, -1, Number.NaN, 365 * 24 * 60 * MINUTE]) {
      expect(expiry(requestId, bad)).toEqual({ ok: false, error: "bad_expiry" });
    }
    expect(getOperatorRequest(requestId)?.deadline).toBe(before);

    const informed = await informOwnEntry({ agentId: "main", sessionKey: CHAT, question: "Shipped" });
    expect(expiry((informed as { requestId: string }).requestId, MINUTE)).toEqual({
      ok: false,
      error: "info_takes_no_expiry",
    });
  });
});

describe("a chat replaces a question in place under the same identity", () => {
  it("revises the same entry id in place, keeping the previous ask in revisions with no twin row", async () => {
    const old = await askQuiet();
    const replaced = await replaceOwnQuestion({
      agentId: "main",
      sessionKey: CHAT,
      requestId: old,
      question: "Ship 4.0.39?",
      urgency: "quiet",
    });

    expect(replaced).toMatchObject({ ok: true, requestId: old, replaced: old, revision: 2, urgency: "normal" });
    const row = getOperatorRequest(old)!;
    expect(row.status).toBe("pending");
    expect(row.question).toBe("Ship 4.0.39?");
    expect(row.revision).toBe(2);
    expect(row.updated).toBe(true);
    expect(row.revisions?.[0]?.question).toBe("Ship it?");
    expect(listOperatorRequests({ status: "pending" }).map((request) => request.id)).toEqual([old]);
    expect(listOperatorRequests()).toHaveLength(1);
  });

  it("can replace a question when the chat is at its limit", async () => {
    let last = "";
    for (let i = 0; i < MAX_OPEN_QUESTIONS_PER_CHAT; i++) {
      const asked = await ask({ urgency: "quiet", question: `Q${i}?` });
      last = (asked as { requestId: string }).requestId;
    }
    const replaced = await replaceOwnQuestion({
      agentId: "main",
      sessionKey: CHAT,
      requestId: last,
      question: "New?",
      urgency: "quiet",
    });
    expect(replaced.ok).toBe(true);
    expect(listOwnQuestions(CHAT)).toHaveLength(MAX_OPEN_QUESTIONS_PER_CHAT);
  });

  it("leaves the old question when the new one cannot be asked", async () => {
    const old = await askQuiet();
    expect(await replaceOwnQuestion({ agentId: "main", sessionKey: CHAT, requestId: old, question: "   " })).toEqual({
      ok: false,
      error: "missing_question",
    });
    expect(getOperatorRequest(old)?.status).toBe("pending");
  });

  it("asks nothing when the old question is not this chat's", async () => {
    const old = await askQuiet();
    expect(
      await replaceOwnQuestion({ agentId: "main", sessionKey: OTHER_CHAT, requestId: old, question: "New?" }),
    ).toEqual({
      ok: false,
      error: "not_found",
    });
    expect(listOperatorRequests()).toHaveLength(1);
    expect(sends).toEqual([]);
  });

  it("asks nothing when the old question was already answered, and says what the answer was", async () => {
    const old = await askQuiet();
    await respondToOperatorRequest({ requestId: old, answer: "yes", via: "in-app" });
    expect(
      await replaceOwnQuestion({ agentId: "main", sessionKey: CHAT, requestId: old, question: "New?" }),
    ).toMatchObject({
      ok: false,
      error: "already_answered",
      answer: "yes",
    });
    expect(listOperatorRequests()).toHaveLength(1);
  });
});

describe("a chat moves a quiet question's reminder, and cannot switch it off", () => {
  it("sets the push for the time asked", async () => {
    const requestId = await askQuiet();
    const moved = moveOwnReminder({ requestId, sessionKey: CHAT, delayMs: 30 * 60_000 });
    expect(moved).toEqual({ ok: true, remindAt: new Date(START + 30 * 60_000).toISOString() });
    expect(getOperatorRequest(requestId)?.remindAt).toBe(moved.ok ? moved.remindAt : "");
  });

  it("keeps to the bounds: at least a minute, never past half the time left, the default when none is given", async () => {
    const requestId = await askQuiet();
    const at = (delayMs: number | undefined) => {
      const moved = moveOwnReminder({ requestId, sessionKey: CHAT, delayMs });
      return moved.ok ? Date.parse(moved.remindAt) - START : moved;
    };
    expect(at(1)).toBe(60_000);
    expect(at(-5)).toBe(60_000);
    expect(at(undefined)).toBe(10 * 60_000);
    // A day's deadline, so half of it is twelve hours.
    expect(at(30 * 24 * 60 * 60_000)).toBe(12 * 60 * 60_000);
    expect(at(Number.POSITIVE_INFINITY)).toBe(10 * 60_000);
  });

  it("is then the time it is pushed, and the timer follows it", async () => {
    startOperatorDeadlineTimer();
    const requestId = await askQuiet();
    moveOwnReminder({ requestId, sessionKey: CHAT, delayMs: 2 * 60_000 });
    expect(operatorDeadlineTimerFiresAtForTests()).toBe(START + 2 * 60_000 + 50);

    vi.setSystemTime(START + 3 * 60_000);
    await escalateDueReminders();
    expect(sends.map((entry) => entry.channel)).toEqual(["telegram"]);
  });

  it("has nothing to move for a question in an all-at-once mode, or one already pushed", async () => {
    setMode("current-test");
    const normal = await ask();
    expect(
      moveOwnReminder({ requestId: (normal as { requestId: string }).requestId, sessionKey: CHAT, delayMs: 120_000 }),
    ).toEqual({
      ok: false,
      error: "no_reminder_waiting",
    });
    setMode("work-test");
    const quiet = await askQuiet();
    await pushNow(quiet);
    expect(moveOwnReminder({ requestId: quiet, sessionKey: CHAT, delayMs: 120_000 })).toEqual({
      ok: false,
      error: "no_reminder_waiting",
    });
  });

  it("is refused for a question that is no longer open", async () => {
    const requestId = await askQuiet();
    await withdrawOwnQuestion({ requestId, sessionKey: CHAT, reason: "out_of_date" });
    expect(moveOwnReminder({ requestId, sessionKey: CHAT, delayMs: 120_000 })).toEqual({
      ok: false,
      error: "already_cancelled",
    });
  });
});
