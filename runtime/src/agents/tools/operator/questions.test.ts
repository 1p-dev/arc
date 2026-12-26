import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearOperatorChannelAdapters,
  explainOperatorRequest,
  getOperatorRequest,
  listOperatorRequests,
  markOperatorNoticesRead,
  respondToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
} from "../../../channels/operator/registry.js";
import { addChannel } from "../../../flowdown/runtime/contacts.js";
import { ensureOperatorCard } from "../../../flowdown/runtime/operator-card.js";
import {
  clearNotificationChannelsForTests,
  createContactMode,
  createWebUiNotificationChannel,
  registerNotificationChannel,
  switchContactMode,
} from "../../../notifications/index.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../../player-one-db/orchestration-store.js";
import { markInboxWritingSkillConfirmedForTests, resetInboxWritingGateForTests } from "./inbox-writing-gate.js";
import { createQuestionsTool } from "./questions.js";

/**
 * The `questions` tool: its contract, and that each action reaches the
 * registry as the chat that called it, whatever the arguments say. The
 * ownership rules themselves are pinned in
 * `channels/operator/own-questions.test.ts`.
 */

const CHAT = "agent:main:aa:chat-1";
const OTHER_CHAT = "agent:main:aa:chat-2";

let sends: string[];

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
  workModeId = createContactMode({
    contactId: card.id,
    name: "Work Test",
    routing: {
      urgent: { channels: ["telegram", "in-app"], strategy: "all-at-once" },
      normal: { channels: ["in-app", "telegram"], strategy: "one-after-another", stepWaitMs: 10 * 60_000 },
      low: { channels: ["in-app"], strategy: "all-at-once" },
    },
  }).mode.id;
  currentModeId = createContactMode({
    contactId: card.id,
    name: "Current Test",
    routing: {
      urgent: { channels: ["telegram", "in-app"], strategy: "all-at-once" },
      normal: { channels: ["telegram", "in-app"], strategy: "all-at-once" },
      low: { channels: ["in-app"], strategy: "all-at-once" },
    },
  }).mode.id;
  setMode(active);
}

beforeEach(() => {
  // A frozen clock, so a reminder's time can be compared with the time it was asked.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-11-26T10:00:00.000Z"));
  setOrchestrationDbPathForTests(":memory:");
  resetInboxWritingGateForTests();
  markInboxWritingSkillConfirmedForTests(CHAT);
  markInboxWritingSkillConfirmedForTests(OTHER_CHAT);
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
  sends = [];
  registerNotificationChannel(
    createWebUiNotificationChannel({
      hasConnectedBrowser: () => true,
      emitAlert: () => undefined,
    }),
  );
  seedOperatorModes("work-test");
  setOperatorOutboundSender(async ({ channel }) => {
    sends.push(channel);
    return { ok: true, messageId: `m-${sends.length}`, conversationId: "c-1" };
  });
});

afterEach(() => {
  vi.useRealTimers();
  resetInboxWritingGateForTests();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
});

/** What the tool answers with, for the fields these tests read. */
type Reply = {
  ok: boolean;
  error?: string;
  message?: string;
  hint?: string;
  requestId: string;
  status?: string;
  urgency?: string;
  answer?: string;
  answeredVia?: string;
  remindAt: string;
  replaced?: string;
  reachedChannels?: string[];
  questions: Array<{ requestId: string; question: string; urgency: string; sentToChannels: boolean }>;
};

async function call(tool: ReturnType<typeof createQuestionsTool>, params: Record<string, unknown>) {
  const result = (await tool.execute("id", params)) as { content: Array<{ type: string; text: string }> };
  expect(result.content).toHaveLength(1);
  expect(result.content[0].type).toBe("text");
  return JSON.parse(result.content[0].text) as Reply;
}

describe("the questions tool's contract", () => {
  const tool = createQuestionsTool("main", CHAT);

  it("is one tool called questions, whose only required argument is the action", () => {
    expect(tool.name).toBe("questions");
    expect(tool.parameters.required).toEqual(["action"]);
    expect(tool.parameters.properties.action.enum).toEqual([
      "ask",
      "inform",
      "list",
      "update",
      "replace",
      "close",
      "withdraw",
      "answered_here",
      "remind",
    ]);
    expect(tool.parameters.properties.urgency.enum).toEqual(["urgent", "normal", "low", "critical", "quiet", "fyi"]);
    expect(tool.parameters.properties.reason).toEqual({
      type: "string",
      description: expect.stringContaining("answered_in_chat"),
    });
  });

  it("offers no way to switch a reminder off or to name the channels", () => {
    const names = Object.keys(tool.parameters.properties);
    expect(names).not.toEqual(expect.arrayContaining(["channels"]));
    expect(names.filter((name) => /off|disable|channel|remind$/i.test(name))).toEqual([]);
  });

  it("works only from a chat", async () => {
    expect(await call(createQuestionsTool("main"), { action: "list" })).toMatchObject({ ok: false, error: "no_chat" });
    expect(await call(createQuestionsTool("main", "  "), { action: "ask", question: "Ship it?" })).toMatchObject({
      ok: false,
      error: "no_chat",
    });
    expect(listOperatorRequests()).toEqual([]);
  });

  it("names the actions when asked for one it does not have", async () => {
    const answer = await call(tool, { action: "delete" });
    expect(answer).toMatchObject({ ok: false, error: "bad_action" });
    expect(answer.message).toContain("withdraw");
  });
});

describe("the questions tool, action by action", () => {
  it("ask: in one-after-another mode goes to Now first, sets remindAt from mode stepWaitMs, and aliases legacy quiet to normal", async () => {
    const answer = await call(createQuestionsTool("main", CHAT), {
      action: "ask",
      question: "Ship it?",
      context: "I recommend yes",
      urgency: "quiet",
    });
    expect(answer).toMatchObject({ ok: true, urgency: "normal", reachedChannels: [] });
    expect(answer.hint).toContain("arrives in this chat");
    expect(sends).toEqual([]);
    const request = getOperatorRequest(answer.requestId);
    expect(request).toMatchObject({
      context: "I recommend yes",
      source: { kind: "agent", agentId: "main", sessionKey: CHAT },
    });
    expect(Date.parse(answer.remindAt) - Date.parse(request?.createdAt ?? "")).toBe(10 * 60_000);
  });

  it("ask: in all-at-once mode routes normal (and legacy quiet alias) directly to channels, and urgent with reason", async () => {
    setMode("current-test");
    const tool = createQuestionsTool("main", CHAT);
    expect(await call(tool, { action: "ask", question: "Ship it?" })).toMatchObject({
      ok: true,
      urgency: "normal",
      reachedChannels: ["telegram"],
    });
    expect(await call(tool, { action: "ask", question: "Legacy quiet?", urgency: "quiet" })).toMatchObject({
      ok: true,
      urgency: "normal",
      reachedChannels: ["telegram"],
    });
    expect(
      await call(tool, {
        action: "ask",
        question: "Disk is full",
        urgency: "urgent",
        reason: "Root disk is at 99% and backups will fail.",
      }),
    ).toMatchObject({
      ok: true,
      urgency: "urgent",
      reason: "Root disk is at 99% and backups will fail.",
    });
  });

  it("ask: requires a one-line reason at urgent with a helpful missing-field message", async () => {
    const tool = createQuestionsTool("main", CHAT);
    const missing = await call(tool, { action: "ask", question: "Disk is full", urgency: "urgent" });
    expect(missing).toMatchObject({ ok: false, error: "urgent_reason_required" });
    expect(missing.message).toContain("reason");

    const legacyMissing = await call(tool, { action: "ask", question: "Disk is full", urgency: "critical" });
    expect(legacyMissing).toMatchObject({ ok: false, error: "urgent_reason_required" });

    const tooLong = await call(tool, {
      action: "ask",
      question: "Disk is full",
      urgency: "urgent",
      reason: "x".repeat(201),
    });
    expect(tooLong).toMatchObject({ ok: false, error: "urgent_reason_too_long" });
  });

  it("ask: accepts legacy level aliases and refuses an unknown urgency with a helpful message", async () => {
    const tool = createQuestionsTool("main", CHAT);
    expect(
      await call(tool, {
        action: "ask",
        question: "Ship it?",
        urgency: "critical",
        reason: "Release cutoff is now.",
      }),
    ).toMatchObject({ ok: true, urgency: "urgent", reason: "Release cutoff is now." });
    expect(await call(tool, { action: "ask", question: "FYI check?", urgency: "fyi" })).toMatchObject({
      ok: true,
      urgency: "low",
    });

    const answer = await call(tool, {
      action: "ask",
      question: "Ship it?",
      urgency: "whenever",
    });
    expect(answer).toMatchObject({
      ok: false,
      error: "bad_urgency",
      message: "urgency is urgent, normal or low (legacy aliases critical, quiet and fyi are also accepted).",
    });
  });

  it("list, update, withdraw: a chat sees and changes only its own", async () => {
    const mine = createQuestionsTool("main", CHAT);
    const theirs = createQuestionsTool("main", OTHER_CHAT);
    const asked = await call(mine, { action: "ask", question: "Ship it?", urgency: "quiet" });
    await call(theirs, { action: "ask", question: "Theirs?", urgency: "quiet" });

    const listed = await call(mine, { action: "list" });
    expect(listed.questions).toEqual([
      expect.objectContaining({
        requestId: asked.requestId,
        question: "Ship it?",
        urgency: "normal",
        sentToChannels: false,
      }),
    ]);

    expect(await call(theirs, { action: "update", requestId: asked.requestId, question: "Hijacked?" })).toMatchObject({
      ok: false,
      error: "not_found",
    });
    expect(await call(mine, { action: "update", requestId: asked.requestId, question: "Ship 4.0.39?" })).toMatchObject({
      ok: true,
    });
    expect(getOperatorRequest(asked.requestId)?.question).toBe("Ship 4.0.39?");

    expect(await call(theirs, { action: "withdraw", requestId: asked.requestId })).toMatchObject({
      ok: false,
      error: "not_found",
    });
    expect(await call(mine, { action: "withdraw", requestId: asked.requestId })).toMatchObject({
      ok: true,
      status: "withdrawn",
    });
    expect(getOperatorRequest(asked.requestId)).toMatchObject({
      status: "cancelled",
      cancelReason: "withdrawn by the asking chat: out of date",
    });
    expect((await call(mine, { action: "list" })).questions).toEqual([]);
  });

  it("list: says what an entry has that it doesn't show, and gives one entry whole by its requestId", async () => {
    const mine = createQuestionsTool("main", CHAT);
    const theirs = createQuestionsTool("main", OTHER_CHAT);
    const asked = await call(mine, {
      action: "ask",
      question: "Ship it?",
      context: "The build is green.",
      body: { markdown: "Three fixes and one new page." },
      options: ["Ship", "Wait"],
      recommendation: "Ship",
    });
    const plain = await call(mine, { action: "ask", question: "Anything else?" });

    const listed = (await call(mine, { action: "list" })).questions as Array<Record<string, unknown>>;
    const inShort = listed.find((entry) => entry.requestId === asked.requestId);
    expect(inShort?.leftOut).toEqual(["context", "body", "options", "recommendation"]);
    expect(inShort).not.toHaveProperty("body");
    expect(listed.find((entry) => entry.requestId === plain.requestId)).not.toHaveProperty("leftOut");

    const whole = (await call(mine, { action: "list", requestId: asked.requestId })).questions;
    expect(whole).toHaveLength(1);
    expect(whole[0]).toMatchObject({
      requestId: asked.requestId,
      question: "Ship it?",
      context: "The build is green.",
      body: { markdown: "Three fixes and one new page." },
      options: ["Ship", "Wait"],
      recommendation: "Ship",
    });
    expect(whole[0]).not.toHaveProperty("leftOut");

    // Another chat's entry reads as one that isn't there.
    expect(await call(theirs, { action: "list", requestId: asked.requestId })).toMatchObject({
      ok: false,
      error: "not_found",
    });
  });

  it("update: expiresInMinutes moves when the question expires, and the answer says when", async () => {
    const tool = createQuestionsTool("main", CHAT);
    const asked = await call(tool, { action: "ask", question: "Ship it?", hold: true, expiresInMinutes: 30 });
    const expiresAt = "2026-11-27T10:00:00.000Z";
    expect(await call(tool, { action: "update", requestId: asked.requestId, expiresInMinutes: 1440 })).toMatchObject({
      ok: true,
      expiresAt,
    });
    expect(getOperatorRequest(asked.requestId)?.deadline).toBe(expiresAt);
  });

  it("list, update: the chat that filed an information entry sees and changes it until the operator reads it", async () => {
    const mine = createQuestionsTool("main", CHAT);
    const theirs = createQuestionsTool("main", OTHER_CHAT);
    const informed = await call(mine, { action: "inform", question: "Build is green" });
    expect(informed).toMatchObject({ ok: true, kind: "info" });

    expect((await call(mine, { action: "list" })).questions).toEqual([
      expect.objectContaining({ requestId: informed.requestId, kind: "info", question: "Build is green" }),
    ]);
    expect((await call(theirs, { action: "list" })).questions).toEqual([]);
    expect(await call(theirs, { action: "update", requestId: informed.requestId, question: "Hijacked" })).toMatchObject(
      { ok: false, error: "not_found" },
    );

    expect(
      await call(mine, { action: "update", requestId: informed.requestId, question: "Build is green on main" }),
    ).toMatchObject({ ok: true, revision: 2 });
    expect(getOperatorRequest(informed.requestId)?.question).toBe("Build is green on main");

    markOperatorNoticesRead([informed.requestId]);
    expect((await call(mine, { action: "list" })).questions).toEqual([]);
    expect(await call(mine, { action: "update", requestId: informed.requestId, question: "Again" })).toMatchObject({
      ok: false,
      error: "already_read",
      message: expect.stringContaining("already read"),
    });
  });

  it("update: an information entry the chat has closed itself is said to be closed, not read by the operator", async () => {
    const tool = createQuestionsTool("main", CHAT);
    const informed = await call(tool, { action: "inform", question: "Build is green" });
    expect(await call(tool, { action: "close", requestId: informed.requestId, outcome: "Deployed" })).toMatchObject({
      ok: true,
    });

    const refused = await call(tool, { action: "update", requestId: informed.requestId, question: "Again" });
    expect(refused).toMatchObject({ ok: false, error: "already_closed", outcome: "Deployed" });
    expect(refused.message).toBe("That entry was already closed.");
  });

  it("close: an information entry the operator has read leaves nothing to close, and asks for no new one", async () => {
    const tool = createQuestionsTool("main", CHAT);
    const informed = await call(tool, { action: "inform", question: "Build is green" });
    markOperatorNoticesRead([informed.requestId]);

    expect(await call(tool, { action: "close", requestId: informed.requestId, outcome: "Deployed" })).toEqual({
      ok: false,
      error: "already_read",
      message: "The operator has already read that information entry, so there is nothing left to close.",
    });
  });

  it("withdraw: takes the reason it knows and refuses an unknown withdraw reason (N-08 P3-6)", async () => {
    const tool = createQuestionsTool("main", CHAT);
    const first = await call(tool, { action: "ask", question: "One?", urgency: "quiet" });
    const second = await call(tool, { action: "ask", question: "Two?", urgency: "quiet" });
    await call(tool, { action: "withdraw", requestId: first.requestId, reason: "answered_in_chat" });
    const bad = await call(tool, { action: "withdraw", requestId: second.requestId, reason: "because" });
    expect(bad).toMatchObject({ ok: false, error: "bad_withdraw_reason" });
    expect(getOperatorRequest(first.requestId)?.cancelReason).toContain("answered it in the chat");
    expect(getOperatorRequest(second.requestId)?.status).toBe("pending");
  });

  it("replace: the new question is on Now and the old one is off", async () => {
    const tool = createQuestionsTool("main", CHAT);
    const old = await call(tool, { action: "ask", question: "Ship 4.0.38?", urgency: "quiet" });
    const replaced = await call(tool, {
      action: "replace",
      requestId: old.requestId,
      question: "Ship 4.0.39?",
      urgency: "quiet",
    });
    expect(replaced).toMatchObject({ ok: true, replaced: old.requestId });
    expect(
      (await call(tool, { action: "list" })).questions.map((entry: { requestId: string }) => entry.requestId),
    ).toEqual([replaced.requestId]);
  });

  it("answered_here: records the answer the operator gave in the chat, and a second try is told the first answer", async () => {
    const tool = createQuestionsTool("main", CHAT);
    const asked = await call(tool, { action: "ask", question: "Ship it?", urgency: "quiet" });
    expect(await call(tool, { action: "answered_here", requestId: asked.requestId, answer: "Yes" })).toMatchObject({
      ok: true,
      status: "answered",
      answer: "Yes",
    });
    expect(getOperatorRequest(asked.requestId)).toMatchObject({ status: "answered", answeredVia: "chat" });
    const again = await call(tool, { action: "answered_here", requestId: asked.requestId, answer: "No" });
    expect(again).toMatchObject({ ok: false, error: "already_answered", answer: "Yes", answeredVia: "chat" });
    expect(again.message).toContain("already answered");
  });

  it("answered_here: a question answered on a channel first keeps that answer", async () => {
    const tool = createQuestionsTool("main", CHAT);
    const asked = await call(tool, { action: "ask", question: "Ship it?" });
    await respondToOperatorRequest({ requestId: asked.requestId, answer: "Hold", via: "telegram" });
    expect(await call(tool, { action: "answered_here", requestId: asked.requestId, answer: "Ship" })).toMatchObject({
      ok: false,
      error: "already_answered",
      answer: "Hold",
      answeredVia: "telegram",
    });
  });

  it("remind: moves a waiting escalation push, and says plainly when an all-at-once question has none to move", async () => {
    const tool = createQuestionsTool("main", CHAT);
    const waiting = await call(tool, { action: "ask", question: "Ship it?" });
    const moved = await call(tool, { action: "remind", requestId: waiting.requestId, remindAfterMinutes: 30 });
    expect(moved).toMatchObject({ ok: true });
    expect(Date.parse(moved.remindAt) - Date.parse(getOperatorRequest(waiting.requestId)?.createdAt ?? "")).toBe(
      30 * 60_000,
    );

    setMode("current-test");
    const immediate = await call(tool, { action: "ask", question: "Deploy?" });
    const none = await call(tool, { action: "remind", requestId: immediate.requestId, remindAfterMinutes: 30 });
    expect(none).toMatchObject({ ok: false, error: "no_reminder_waiting" });
    expect(none.message).toContain("no reminder waiting");
  });
});

// Frank, 26 Nov 2026: a question carries the asker's recommendation, shown first and highlighted.
describe("the questions tool: a recommendation", () => {
  it("ask: is filed with the question, as the option it names in that option's own words", async () => {
    const tool = createQuestionsTool("main", CHAT);
    const named = await call(tool, {
      action: "ask",
      question: "Ship it?",
      options: ["Ship", "Hold"],
      recommendation: " HOLD ",
    });
    expect(named).toMatchObject({ ok: true });
    expect(getOperatorRequest(named.requestId)).toMatchObject({ options: ["Ship", "Hold"], recommendation: "Hold" });

    const own = await call(tool, {
      action: "ask",
      question: "Which day?",
      options: ["Monday", "Friday"],
      recommendation: "After the test run",
    });
    expect(getOperatorRequest(own.requestId)?.recommendation).toBe("After the test run");
  });

  it("ask: a question without one has none", async () => {
    const tool = createQuestionsTool("main", CHAT);
    const none = await call(tool, { action: "ask", question: "Ship it?", options: ["Ship", "Hold"] });
    const blank = await call(tool, { action: "ask", question: "Hold it?", recommendation: "  " });
    expect(getOperatorRequest(none.requestId)).not.toHaveProperty("recommendation");
    expect(getOperatorRequest(blank.requestId)).not.toHaveProperty("recommendation");
  });

  it("ask: refuses one over 80 characters, says what to do, and asks nothing", async () => {
    const answer = await call(createQuestionsTool("main", CHAT), {
      action: "ask",
      question: "Ship it?",
      recommendation: "x".repeat(81),
    });
    expect(answer).toMatchObject({ ok: false, error: "recommendation_too_long" });
    expect(answer.message).toContain("80 characters");
    expect(listOperatorRequests()).toEqual([]);
    expect(sends).toEqual([]);
  });

  it("replace: the new question carries its recommendation", async () => {
    const tool = createQuestionsTool("main", CHAT);
    const old = await call(tool, { action: "ask", question: "Ship 4.0.38?", urgency: "quiet" });
    const replaced = await call(tool, {
      action: "replace",
      requestId: old.requestId,
      question: "Ship 4.0.39?",
      options: ["Ship", "Hold"],
      recommendation: "ship",
      urgency: "quiet",
    });
    expect(replaced).toMatchObject({ ok: true, replaced: old.requestId });
    expect(getOperatorRequest(replaced.requestId)).toMatchObject({ question: "Ship 4.0.39?", recommendation: "Ship" });
  });

  it("update: changes it before the question reaches a channel, and an empty one takes it away", async () => {
    const tool = createQuestionsTool("main", CHAT);
    const asked = await call(tool, {
      action: "ask",
      question: "Ship it?",
      options: ["Ship", "Hold"],
      urgency: "quiet",
    });

    expect(await call(tool, { action: "update", requestId: asked.requestId, recommendation: "hold" })).toMatchObject({
      ok: true,
    });
    expect(getOperatorRequest(asked.requestId)?.recommendation).toBe("Hold");

    expect(await call(tool, { action: "update", requestId: asked.requestId, recommendation: "" })).toMatchObject({
      ok: true,
    });
    expect(getOperatorRequest(asked.requestId)).not.toHaveProperty("recommendation");
  });
});

// Frank, 26 Nov 2026: the card says "Asked to explain" until the asker next writes to the question.
describe("the questions tool: after Explain more", () => {
  it("update: clears the request to explain, and the next press is taken at once for the new words", async () => {
    const tool = createQuestionsTool("main", CHAT);
    const asked = await call(tool, {
      action: "ask",
      question: "Ship it?",
      options: ["Ship", "Hold"],
      urgency: "quiet",
    });
    expect(await explainOperatorRequest({ requestId: asked.requestId, via: "in-app" })).toEqual({
      ok: true,
      explained: true,
    });
    expect(getOperatorRequest(asked.requestId)?.explainRequestedAt).toBe("2026-11-26T10:00:00.000Z");

    const updated = await call(tool, { action: "update", requestId: asked.requestId, context: "The tests pass." });
    expect(updated).toMatchObject({ ok: true });

    expect(getOperatorRequest(asked.requestId)).not.toHaveProperty("explainRequestedAt");
    // The same minute, the clock frozen: a press about the new words is not held back.
    expect(await explainOperatorRequest({ requestId: asked.requestId, via: "in-app" })).toEqual({
      ok: true,
      explained: true,
    });
  });

  it("replace: the new question carries no request to explain", async () => {
    const tool = createQuestionsTool("main", CHAT);
    const old = await call(tool, { action: "ask", question: "Ship 4.0.38?", urgency: "quiet" });
    await explainOperatorRequest({ requestId: old.requestId, via: "in-app" });

    const replaced = await call(tool, {
      action: "replace",
      requestId: old.requestId,
      question: "Ship 4.0.39?",
      urgency: "quiet",
    });

    expect(replaced).toMatchObject({ ok: true, replaced: old.requestId });
    expect(getOperatorRequest(replaced.requestId)).not.toHaveProperty("explainRequestedAt");
  });
});
