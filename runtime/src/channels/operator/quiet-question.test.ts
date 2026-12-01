import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addChannel } from "../../flowdown/runtime/contacts.js";
import { ensureOperatorCard } from "../../flowdown/runtime/operator-card.js";
import {
  clearNotificationChannelsForTests,
  createContactMode,
  createWebUiNotificationChannel,
  registerNotificationChannel,
  switchContactMode,
} from "../../notifications/index.js";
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
 * Escalation under `one-after-another` contact modes (N-07) and retirement of
 * `"quiet"` as an agent delivery choice:
 * - `"quiet"` is accepted as an alias for `"normal"` and follows the active mode.
 * - `Work` / `one-after-another` starts at step 0 (`in-app`), sets `remindAt` +
 *   `escalationStep = 0`, and advances to later steps via `escalateDueReminders`
 *   if unanswered.
 */

const CHAT = "agent:main:aa:chat-1";
const SOURCE = { kind: "agent", agentId: "main", sessionKey: CHAT } as const;
const START = Date.parse("2026-11-26T10:00:00.000Z");

let sends: Array<Parameters<OperatorOutboundSender>[0]>;

function seedEscalationMode(opts: { stepWaitMs?: number; channels?: string[] } = {}): void {
  const card = ensureOperatorCard();
  addChannel({
    contactId: card.id,
    channel: "telegram",
    address: "c-1",
    verified: true,
    verifiedBy: "operator",
  });
  const { mode } = createContactMode({
    contactId: card.id,
    name: "Work Test",
    routing: {
      urgent: { channels: ["telegram", "in-app"], strategy: "all-at-once" },
      normal: {
        channels: opts.channels ?? ["in-app", "telegram"],
        strategy: "one-after-another",
        stepWaitMs: opts.stepWaitMs ?? QUIET_ASK_DEFAULT_REMIND_MS,
      },
      low: { channels: ["in-app"], strategy: "all-at-once" },
    },
  });
  switchContactMode({ contactId: card.id, modeId: mode.id });
}

function minutesLater(minutes: number): void {
  vi.setSystemTime(START + minutes * 60_000);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  setOrchestrationDbPathForTests(":memory:");
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
  sends = [];
  setOperatorOutboundSender(async (params) => {
    sends.push(params);
    return { ok: true, messageId: `m-${sends.length}`, conversationId: "c-1" };
  });
  registerNotificationChannel(
    createWebUiNotificationChannel({
      hasConnectedBrowser: () => true,
      emitAlert: () => undefined,
    }),
  );
  seedEscalationMode();
});

afterEach(() => {
  stopOperatorDeadlineTimer();
  vi.useRealTimers();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
});

describe("how long a reminder delay waits before escalating", () => {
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

describe("retired quiet option and one-after-another escalation", () => {
  it("in one-after-another mode starts on in-app, sends nothing externally yet, and sets remindAt + escalationStep", async () => {
    const asked = await askOperator({ question: "Ship it?", source: SOURCE });

    expect(sends).toEqual([]);
    expect(asked.notifiedChannels).toEqual(["in-app"]);
    expect(asked.failedChannels).toEqual([]);
    const request = getOperatorRequest(asked.requestId);
    expect(request).toMatchObject({
      status: "pending",
      channels: ["in-app"],
      urgency: "normal",
      escalationStep: 0,
    });
    expect(request?.remindAt).toBe(new Date(START + QUIET_ASK_DEFAULT_REMIND_MS).toISOString());
    expect(listOperatorRequests({ status: "pending" }).map((entry) => entry.id)).toContain(asked.requestId);
  });

  it("retires legacy quiet: in all-at-once mode, quiet:{} routes normally like any other normal ask", async () => {
    const card = ensureOperatorCard();
    const { mode } = createContactMode({
      contactId: card.id,
      name: "All At Once",
      routing: {
        urgent: { channels: ["telegram", "in-app"], strategy: "all-at-once" },
        normal: { channels: ["telegram", "in-app"], strategy: "all-at-once" },
        low: { channels: ["in-app"], strategy: "all-at-once" },
      },
    });
    switchContactMode({ contactId: card.id, modeId: mode.id });

    const asked = await askOperator({ question: "Ship it?", source: SOURCE, quiet: {} });
    expect(sends).toHaveLength(1);
    expect(asked.notifiedChannels).toEqual(["telegram", "in-app"]);
    expect(getOperatorRequest(asked.requestId)).not.toHaveProperty("remindAt");
    expect(await escalateDueReminders()).toEqual({ escalated: 0 });
  });

  it("a notice never schedules escalation even in one-after-another mode", async () => {
    const asked = await askOperator({ question: "Heads up", source: SOURCE, expectReply: false });
    expect(getOperatorRequest(asked.requestId)).not.toHaveProperty("remindAt");
  });
});

describe("an unanswered question in one-after-another mode advances once to the next step", () => {
  it("does nothing before its time, and pushes to telegram after", async () => {
    const asked = await askOperator({ question: "Ship it?", context: "Recommend yes", source: SOURCE });
    minutesLater(9);
    expect(await escalateDueReminders()).toEqual({ escalated: 0 });
    expect(sends).toEqual([]);

    minutesLater(10.5);
    expect(await escalateDueReminders()).toEqual({ escalated: 1 });
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ channel: "telegram", target: { address: "c-1" } });
    expect(sends[0].text).toContain("Ship it?");
    expect(sends[0].request.id).toBe(asked.requestId);

    const request = getOperatorRequest(asked.requestId);
    expect(request?.status).toBe("pending");
    expect(request?.escalatedAt).toBe(new Date(START + 10.5 * 60_000).toISOString());
    expect(request?.escalationStep).toBe(1);
    expect(request?.channels).toEqual(["in-app", "telegram"]);
  });

  it("records the delivery, so a native reply to the pushed message answers the question", async () => {
    const asked = await askOperator({ question: "Ship it?", source: SOURCE });
    minutesLater(11);
    await escalateDueReminders();
    expect(listOperatorRequestDeliveries(asked.requestId)).toEqual([
      expect.objectContaining({ channel: "telegram", conversationId: "c-1", messageId: "m-1" }),
    ]);
    const answered = await respondToOperatorRequest({ requestId: asked.requestId, answer: "yes", via: "telegram" });
    expect(answered.ok).toBe(true);
  });

  it("pushes once however often the sweep runs", async () => {
    await askOperator({ question: "Ship it?", source: SOURCE });
    minutesLater(11);
    await escalateDueReminders();
    minutesLater(20);
    expect(await escalateDueReminders()).toEqual({ escalated: 0 });
    expect(sends).toHaveLength(1);
  });

  it("is not pushed once answered", async () => {
    const asked = await askOperator({ question: "Ship it?", source: SOURCE });
    await respondToOperatorRequest({ requestId: asked.requestId, answer: "yes", via: "in-app" });
    minutesLater(11);
    expect(await escalateDueReminders()).toEqual({ escalated: 0 });
    expect(sends).toEqual([]);
  });

  it("is not pushed once cancelled", async () => {
    const asked = await askOperator({ question: "Ship it?", source: SOURCE });
    await cancelOperatorRequest({ requestId: asked.requestId, reason: "cancelled_by_operator" });
    minutesLater(11);
    expect(await escalateDueReminders()).toEqual({ escalated: 0 });
    expect(sends).toEqual([]);
  });

  it("is not pushed once it has passed its deadline, though its time out has not run", async () => {
    const asked = await askOperator({ question: "Ship it?", source: SOURCE, timeoutMs: 4 * 60_000 });
    // Its reminder was capped at half its deadline: two minutes.
    expect(getOperatorRequest(asked.requestId)?.remindAt).toBe(new Date(START + 2 * 60_000).toISOString());
    minutesLater(5);
    expect(await escalateDueReminders()).toEqual({ escalated: 0 });
    expect(sends).toEqual([]);
    await timeoutPastDeadline();
    expect(getOperatorRequest(asked.requestId)?.status).toBe("timed_out");
  });

  it("is pushed before a short deadline when stepWaitMs is longer than the deadline allows", async () => {
    const card = ensureOperatorCard();
    const { mode } = createContactMode({
      contactId: card.id,
      name: "Slow Wait",
      routing: {
        urgent: { channels: ["telegram"], strategy: "all-at-once" },
        normal: { channels: ["in-app", "telegram"], strategy: "one-after-another", stepWaitMs: 60 * 60_000 },
        low: { channels: ["in-app"], strategy: "all-at-once" },
      },
    });
    switchContactMode({ contactId: card.id, modeId: mode.id });
    await askOperator({
      question: "Ship it?",
      source: SOURCE,
      timeoutMs: 10 * 60_000,
    });
    minutesLater(5.5);
    expect(await escalateDueReminders()).toEqual({ escalated: 1 });
  });
});

describe("the deadline timer follows an escalating question's reminder", () => {
  it("fires at the reminder when it comes before the deadline", async () => {
    startOperatorDeadlineTimer();
    const asked = await askOperator({ question: "Ship it?", source: SOURCE });
    const remindAt = Date.parse(getOperatorRequest(asked.requestId)?.remindAt ?? "");
    expect(operatorDeadlineTimerFiresAtForTests()).toBe(remindAt + 50);
  });

  it("goes back to the deadline once the reminder is pushed", async () => {
    startOperatorDeadlineTimer();
    const asked = await askOperator({ question: "Ship it?", source: SOURCE, timeoutMs: 60 * 60_000 });
    const deadline = Date.parse(getOperatorRequest(asked.requestId)?.deadline ?? "");
    minutesLater(11);
    await escalateDueReminders();
    stopOperatorDeadlineTimer();
    startOperatorDeadlineTimer();
    expect(operatorDeadlineTimerFiresAtForTests()).toBe(deadline + 50);
  });
});
