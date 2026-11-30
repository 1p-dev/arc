import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { QUIET_ASK_DEFAULT_REMIND_MS, QUIET_ASK_MIN_REMIND_MS, quietReminderDelayMs } from "./question.js";
import {
  askOperator,
  cancelOperatorRequest,
  clearOperatorChannelAdapters,
  escalateDueReminders,
  getOperatorRequest,
  listOperatorRequestDeliveries,
  listOperatorRequests,
  operatorDeadlineTimerFiresAtForTests,
  respondToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  startOperatorDeadlineTimer,
  stopOperatorDeadlineTimer,
  timeoutPastDeadline,
  type OperatorOutboundSender,
} from "./registry.js";

/**
 * A quiet question (Frank, 26 Nov 2026: put questions on Now while he is in the
 * chat, no Telegram ping, and push only if they go unanswered for a while): on
 * the bell and Now only, and pushed once to the channels its urgency routes to
 * if nobody has answered it by its reminder time. On the real registry over an
 * in-memory database, with the outbound sender recorded.
 */

const CHAT = "agent:main:aa:chat-1";
const SOURCE = { kind: "agent", agentId: "main", sessionKey: CHAT } as const;
const START = Date.parse("2026-11-26T10:00:00.000Z");

let sends: Array<Parameters<OperatorOutboundSender>[0]>;

function configureTelegram(): void {
  setOperatorConfigReader(() => ({
    channels: { telegram: [{ chat_id: "c-1" }] },
    routing: { normal: ["telegram"], fyi: ["in-app"] },
  }));
}

function minutesLater(minutes: number): void {
  vi.setSystemTime(START + minutes * 60_000);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  setOrchestrationDbPathForTests(":memory:");
  clearOperatorChannelAdapters();
  sends = [];
  setOperatorOutboundSender(async (params) => {
    sends.push(params);
    return { ok: true, messageId: `m-${sends.length}`, conversationId: "c-1" };
  });
  configureTelegram();
});

afterEach(() => {
  stopOperatorDeadlineTimer();
  vi.useRealTimers();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  clearOperatorChannelAdapters();
});

describe("how long a quiet question waits before it is pushed", () => {
  it.each([
    ["asks for nothing: the default", undefined, undefined, QUIET_ASK_DEFAULT_REMIND_MS],
    ["asks for 5 minutes", 5 * 60_000, undefined, 5 * 60_000],
    ["asks for less than the minimum: the minimum", 1_000, undefined, QUIET_ASK_MIN_REMIND_MS],
    ["asks for something that is not a number: the default", Number.NaN, undefined, QUIET_ASK_DEFAULT_REMIND_MS],
    ["asks for longer than half the deadline: half the deadline", 60 * 60_000, 40 * 60_000, 20 * 60_000],
    ["has a deadline shorter than twice the minimum: half of it", undefined, 90_000, 45_000],
    ["is already past its deadline: now", undefined, -1_000, 0],
  ])("a question that %s", (_what, asked, deadline, expected) => {
    expect(quietReminderDelayMs(asked, deadline)).toBe(expected);
  });
});

describe("a quiet question is asked quietly", () => {
  it("sends nothing to a channel, and waits on Now and the bell", async () => {
    const asked = await askOperator({ question: "Ship it?", source: SOURCE, quiet: {} });

    expect(sends).toEqual([]);
    expect(asked.notifiedChannels).toEqual(["in-app"]);
    expect(asked.failedChannels).toEqual([]);
    const request = getOperatorRequest(asked.requestId);
    expect(request).toMatchObject({ status: "pending", channels: ["in-app"], urgency: "normal" });
    expect(request?.remindAt).toBe(new Date(START + QUIET_ASK_DEFAULT_REMIND_MS).toISOString());
    expect(listOperatorRequests({ status: "pending" }).map((entry) => entry.id)).toContain(asked.requestId);
  });

  it("keeps to the bell whatever channels the caller names", async () => {
    const asked = await askOperator({ question: "Ship it?", source: SOURCE, quiet: {}, channels: ["telegram"] });
    expect(sends).toEqual([]);
    expect(getOperatorRequest(asked.requestId)?.channels).toEqual(["in-app"]);
  });

  it("refuses a critical question, and makes no row", async () => {
    await expect(
      askOperator({
        question: "Disk is full",
        source: SOURCE,
        urgency: "critical",
        reason: "Root disk is full.",
        quiet: {},
      }),
    ).rejects.toThrow(/quiet_refused_for_critical/);
    expect(listOperatorRequests()).toEqual([]);
    expect(sends).toEqual([]);
  });

  it("is an ordinary ask when it is not quiet: it goes to the channels and has no reminder", async () => {
    const asked = await askOperator({ question: "Ship it?", source: SOURCE });
    expect(sends).toHaveLength(1);
    expect(getOperatorRequest(asked.requestId)).not.toHaveProperty("remindAt");
    expect(await escalateDueReminders()).toEqual({ escalated: 0 });
  });

  it("is not a quiet question when it asks nothing: a notice stays an ordinary one", async () => {
    const asked = await askOperator({ question: "Heads up", source: SOURCE, quiet: {}, expectReply: false });
    expect(getOperatorRequest(asked.requestId)).not.toHaveProperty("remindAt");
  });
});

describe("a quiet question nobody answered is pushed once, to the channels its urgency routes to", () => {
  it("does nothing before its time, and pushes it after", async () => {
    const asked = await askOperator({ question: "Ship it?", context: "Recommend yes", source: SOURCE, quiet: {} });
    minutesLater(9);
    expect(await escalateDueReminders()).toEqual({ escalated: 0 });
    expect(sends).toEqual([]);

    minutesLater(10.5);
    expect(await escalateDueReminders()).toEqual({ escalated: 1 });
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ channel: "telegram", target: { chat_id: "c-1" } });
    expect(sends[0].text).toContain("Ship it?");
    expect(sends[0].request.id).toBe(asked.requestId);

    const request = getOperatorRequest(asked.requestId);
    expect(request?.status).toBe("pending");
    expect(request?.escalatedAt).toBe(new Date(START + 10.5 * 60_000).toISOString());
    // The row says where the question went, so a cancel or a timeout reaches every channel's adapter.
    expect(request?.channels).toEqual(["telegram", "in-app"]);
  });

  it("records the delivery, so a native reply to the pushed message answers the question", async () => {
    const asked = await askOperator({ question: "Ship it?", source: SOURCE, quiet: {} });
    minutesLater(11);
    await escalateDueReminders();
    expect(listOperatorRequestDeliveries(asked.requestId)).toEqual([
      expect.objectContaining({ channel: "telegram", conversationId: "c-1", messageId: "m-1" }),
    ]);
    const answered = await respondToOperatorRequest({ requestId: asked.requestId, answer: "yes", via: "telegram" });
    expect(answered.ok).toBe(true);
  });

  it("pushes it once however often the sweep runs", async () => {
    await askOperator({ question: "Ship it?", source: SOURCE, quiet: {} });
    minutesLater(11);
    await escalateDueReminders();
    minutesLater(20);
    expect(await escalateDueReminders()).toEqual({ escalated: 0 });
    expect(sends).toHaveLength(1);
  });

  it("does not try a failed push again: a channel with no target is reported once and left", async () => {
    setOperatorConfigReader(() => ({ channels: {}, routing: { normal: ["telegram"] } }));
    const asked = await askOperator({ question: "Ship it?", source: SOURCE, quiet: {} });
    minutesLater(11);
    expect(await escalateDueReminders()).toEqual({ escalated: 1 });
    minutesLater(12);
    expect(await escalateDueReminders()).toEqual({ escalated: 0 });
    expect(sends).toEqual([]);
    expect(getOperatorRequest(asked.requestId)?.status).toBe("pending");
  });

  it("goes to the channels its urgency routes to, not any the asker chose", async () => {
    setOperatorConfigReader(() => ({
      channels: { telegram: [{ chat_id: "c-1" }], slack: [{ user_id: "U1" }] },
      routing: { normal: ["slack"] },
    }));
    await askOperator({ question: "Ship it?", source: SOURCE, quiet: {}, channels: ["telegram"] });
    minutesLater(11);
    await escalateDueReminders();
    expect(sends.map((entry) => entry.channel)).toEqual(["slack"]);
  });

  it("is not pushed once answered", async () => {
    const asked = await askOperator({ question: "Ship it?", source: SOURCE, quiet: {} });
    await respondToOperatorRequest({ requestId: asked.requestId, answer: "yes", via: "in-app" });
    minutesLater(11);
    expect(await escalateDueReminders()).toEqual({ escalated: 0 });
    expect(sends).toEqual([]);
  });

  it("is not pushed once cancelled", async () => {
    const asked = await askOperator({ question: "Ship it?", source: SOURCE, quiet: {} });
    await cancelOperatorRequest({ requestId: asked.requestId, reason: "cancelled_by_operator" });
    minutesLater(11);
    expect(await escalateDueReminders()).toEqual({ escalated: 0 });
    expect(sends).toEqual([]);
  });

  it("is not pushed once it has passed its deadline, though its time out has not run", async () => {
    const asked = await askOperator({ question: "Ship it?", source: SOURCE, quiet: {}, timeoutMs: 4 * 60_000 });
    // Its reminder was set at half its deadline: two minutes.
    expect(getOperatorRequest(asked.requestId)?.remindAt).toBe(new Date(START + 2 * 60_000).toISOString());
    minutesLater(5);
    expect(await escalateDueReminders()).toEqual({ escalated: 0 });
    expect(sends).toEqual([]);
    await timeoutPastDeadline();
    expect(getOperatorRequest(asked.requestId)?.status).toBe("timed_out");
  });

  it("is pushed before a short deadline, when the asker wanted longer than the deadline allows", async () => {
    await askOperator({
      question: "Ship it?",
      source: SOURCE,
      quiet: { remindAfterMs: 60 * 60_000 },
      timeoutMs: 10 * 60_000,
    });
    minutesLater(5.5);
    expect(await escalateDueReminders()).toEqual({ escalated: 1 });
  });
});

describe("the deadline timer follows a quiet question's reminder", () => {
  it("fires at the reminder when it comes before the deadline", async () => {
    startOperatorDeadlineTimer();
    const asked = await askOperator({ question: "Ship it?", source: SOURCE, quiet: {} });
    const remindAt = Date.parse(getOperatorRequest(asked.requestId)?.remindAt ?? "");
    expect(operatorDeadlineTimerFiresAtForTests()).toBe(remindAt + 50);
  });

  it("goes back to the deadline once the reminder is pushed", async () => {
    startOperatorDeadlineTimer();
    const asked = await askOperator({ question: "Ship it?", source: SOURCE, quiet: {}, timeoutMs: 60 * 60_000 });
    const deadline = Date.parse(getOperatorRequest(asked.requestId)?.deadline ?? "");
    minutesLater(11);
    await escalateDueReminders();
    stopOperatorDeadlineTimer();
    startOperatorDeadlineTimer();
    expect(operatorDeadlineTimerFiresAtForTests()).toBe(deadline + 50);
  });
});
