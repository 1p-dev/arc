import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { operatorHandlers } from "../../gateway/server-methods/operator.js";
import type { GatewayRequestHandlerOptions } from "../../gateway/server-methods/types.js";
import {
  clearNotificationChannelsForTests,
  createPhoneNotificationChannel,
  PHONE_NOTIFICATION_CHANNEL_ID,
  readNotificationChannelDeclaration,
  registerNotificationChannel,
  type PhoneNotificationPort,
} from "../../notifications/index.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { OPERATOR_PUSH_CHANNEL, operatorPushApplies } from "./push-routing.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  escalateDueReminders,
  getOperatorRequest,
  notifyOperator,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
  type OperatorOutboundSender,
  type OperatorRouting,
} from "./registry.js";

/**
 * The Sidekick phone apps as a first-class notification channel: the real
 * registry over an in-memory database, the real fan-out, and the phone
 * `NotificationChannel` with a recorded port where the push service would be.
 * Which requests reach a phone stays on the urgency rule in `push-routing.ts`
 * until N-07 replaces it with contact modes.
 */

const CHAT = "agent:main:aa:chat-1";
const SOURCE = { kind: "agent", agentId: "main", sessionKey: CHAT } as const;
const START = Date.parse("2026-11-26T10:00:00.000Z");

type Notified = Parameters<PhoneNotificationPort["notify"]>[0];

let telegramSends: Array<Parameters<OperatorOutboundSender>[0]>;
let notified: Notified[];
let phoneRegistered: boolean;
let notifyImpl: PhoneNotificationPort["notify"];

function configure(routing: OperatorRouting = { normal: ["telegram"], critical: ["telegram"], fyi: [] }): void {
  setOperatorConfigReader(() => ({ channels: { telegram: [{ chat_id: "c-1" }] }, routing }));
}

function invokeHandler(
  name: keyof typeof operatorHandlers,
  params: Record<string, unknown>,
): Promise<{ ok: boolean; payload: unknown }> {
  return new Promise((resolve) => {
    const handler = operatorHandlers[name];
    void handler({
      params,
      respond: (ok, payload) => resolve({ ok, payload }),
    } as GatewayRequestHandlerOptions);
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  setOrchestrationDbPathForTests(":memory:");
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
  telegramSends = [];
  notified = [];
  phoneRegistered = true;
  notifyImpl = async (params) => {
    notified.push(params);
    return true;
  };
  setOperatorOutboundSender(async (params) => {
    telegramSends.push(params);
    return { ok: true, messageId: `m-${telegramSends.length}`, conversationId: "c-1" };
  });
  configure();
  registerNotificationChannel(
    createPhoneNotificationChannel({
      hasPhone: () => phoneRegistered,
      notify: async (params) => await notifyImpl(params),
    }),
  );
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

describe("which urgency reaches the phones", () => {
  it.each([
    ["critical", true, true],
    ["critical", false, true],
    ["normal", true, true],
    ["normal", false, false],
    ["fyi", true, false],
    ["fyi", false, false],
  ] as const)("%s, expecting a reply %s: %s", (urgency, expectReply, applies) => {
    expect(operatorPushApplies({ urgency, expectReply })).toBe(applies);
  });
});

describe("a question", () => {
  it("goes to the phones beside the configured channel and the bell, through the one fan-out", async () => {
    const asked = await askOperator({
      question: "Ship it?",
      source: SOURCE,
      options: ["No", "Yes"],
      recommendation: "Yes",
    });

    expect(asked.notifiedChannels).toEqual(["telegram", OPERATOR_PUSH_CHANNEL, "in-app"]);
    expect(asked.failedChannels).toEqual([]);
    expect(getOperatorRequest(asked.requestId)?.channels).toEqual(["telegram", OPERATOR_PUSH_CHANNEL, "in-app"]);
    expect(telegramSends).toHaveLength(1);
    expect(notified).toHaveLength(1);
    expect(notified[0]).toMatchObject({
      itemId: asked.requestId,
      kind: "question",
      level: "normal",
      expectReply: true,
      text: "Ship it?",
      chatId: CHAT,
      senderAgentId: "main",
      options: ["No", "Yes"],
      recommendation: "Yes",
    });
    expect(notified[0]?.tags).toEqual(
      expect.arrayContaining(["source:agent", "kind:question", "recipient:operator", "channel:push"]),
    );
  });

  it("reaches the phones on an instance with no other channel configured", async () => {
    configure({});
    const asked = await askOperator({ question: "Ship it?", source: SOURCE });
    expect(asked.notifiedChannels).toEqual([OPERATOR_PUSH_CHANNEL, "in-app"]);
    expect(notified).toHaveLength(1);
  });

  it("at the quiet tier stays off the phones", async () => {
    const asked = await askOperator({ question: "Any thoughts on the logo?", source: SOURCE, urgency: "fyi" });
    expect(asked.notifiedChannels).toEqual(["in-app"]);
    expect(notified).toEqual([]);
  });

  it("at the quiet tier reaches the phones when the operator's routing names them", async () => {
    configure({ normal: ["telegram"], fyi: [OPERATOR_PUSH_CHANNEL] });
    const asked = await askOperator({ question: "Any thoughts on the logo?", source: SOURCE, urgency: "fyi" });
    expect(asked.notifiedChannels).toEqual([OPERATOR_PUSH_CHANNEL, "in-app"]);
    expect(notified).toHaveLength(1);
    expect(notified[0]).toMatchObject({ level: "low", expectReply: true });
  });

  it("the routing naming the phones itself does not send to them twice", async () => {
    configure({ normal: [OPERATOR_PUSH_CHANNEL, "telegram"] });
    const asked = await askOperator({ question: "Ship it?", source: SOURCE });
    expect(asked.notifiedChannels).toEqual([OPERATOR_PUSH_CHANNEL, "telegram", "in-app"]);
    expect(notified).toHaveLength(1);
  });

  it("sent to channels the caller named goes to those and to no phone", async () => {
    const asked = await askOperator({ question: "Test send", source: SOURCE, channels: ["telegram"] });
    expect(asked.notifiedChannels).toEqual(["telegram", "in-app"]);
    expect(notified).toEqual([]);
  });

  it("does not list the phones when none is registered", async () => {
    phoneRegistered = false;
    const asked = await askOperator({ question: "Ship it?", source: SOURCE });
    expect(getOperatorRequest(asked.requestId)?.channels).toEqual(["telegram", "in-app"]);
    expect(notified).toEqual([]);
  });

  it("kept quiet stays off the phones until its reminder, and joins them then", async () => {
    const asked = await askOperator({ question: "Ship it?", source: SOURCE, quiet: {} });
    expect(asked.notifiedChannels).toEqual(["in-app"]);
    expect(notified).toEqual([]);

    vi.setSystemTime(START + 11 * 60_000);
    expect(await escalateDueReminders()).toEqual({ escalated: 1 });

    expect(notified).toHaveLength(1);
    expect(notified[0]).toMatchObject({ expectReply: true, itemId: asked.requestId });
    expect(getOperatorRequest(asked.requestId)?.channels).toEqual(["telegram", OPERATOR_PUSH_CHANNEL, "in-app"]);
  });
});

describe("a notice", () => {
  it("that is urgent goes to the phones with its reason field, as a notice and not as a question", async () => {
    const sent = await notifyOperator({
      message: "The disk is full",
      source: SOURCE,
      urgency: "urgent",
      reason: "Root disk hit 99% capacity.",
    });
    expect(sent.notifiedChannels).toEqual(["telegram", OPERATOR_PUSH_CHANNEL, "in-app"]);
    expect(notified).toHaveLength(1);
    expect(notified[0]).toMatchObject({
      itemId: sent.requestId,
      kind: "notice",
      level: "urgent",
      reason: "Root disk hit 99% capacity.",
      expectReply: false,
      text: "The disk is full",
    });
  });

  it.each(["normal", "low", "fyi"] as const)("at %s urgency stays off the phones", async (urgency) => {
    const sent = await notifyOperator({ message: "The backup finished", source: SOURCE, urgency });
    expect(sent.notifiedChannels).not.toContain(OPERATOR_PUSH_CHANNEL);
    expect(notified).toEqual([]);
  });
});

describe("a phone channel that cannot deliver", () => {
  it("the service finding no phone after all is a failed channel, and the ask still stands", async () => {
    notifyImpl = async () => false;
    const asked = await askOperator({ question: "Ship it?", source: SOURCE });
    expect(asked.notifiedChannels).toEqual(["telegram", "in-app"]);
    expect(asked.failedChannels).toEqual([{ channel: OPERATOR_PUSH_CHANNEL, error: "no_phone_registered" }]);
    expect(getOperatorRequest(asked.requestId)?.status).toBe("pending");
  });

  it("a channel that throws fails its own channel and no other", async () => {
    notifyImpl = async () => {
      throw new Error("push store unreadable");
    };
    const asked = await askOperator({ question: "Ship it?", source: SOURCE });
    expect(asked.notifiedChannels).toEqual(["telegram", "in-app"]);
    expect(asked.failedChannels).toEqual([{ channel: OPERATOR_PUSH_CHANNEL, error: "push store unreadable" }]);
    expect(telegramSends).toHaveLength(1);
  });

  it("is not there at all before the gateway starts the notifications: nothing changes for the other channels", async () => {
    clearNotificationChannelsForTests();
    const asked = await askOperator({ question: "Ship it?", source: SOURCE });
    expect(asked.notifiedChannels).toEqual(["telegram", "in-app"]);
    expect(asked.failedChannels).toEqual([]);
  });
});

describe("the phone notification channel (D11)", () => {
  it("declares all seven capabilities and reflects live registration availability", () => {
    expect(PHONE_NOTIFICATION_CHANNEL_ID).toBe(OPERATOR_PUSH_CHANNEL);
    expect(readNotificationChannelDeclaration(OPERATOR_PUSH_CHANNEL)).toEqual({
      id: "push",
      label: "Phone",
      description: "Push notifications on paired Sidekick iOS and Android phones.",
      addressing: { kind: "self-registered", unit: "device" },
      payload: { content: "pointer-or-preview", markdown: false },
      answering: {
        modes: ["open-item", "buttons"],
        maxOptionButtons: 3,
        buttonDispatch: "gateway-rpc",
      },
      canUpdate: false,
      navigation: { openItem: true, openChat: true, openFreshChat: false },
      testable: true,
      availability: { ok: true },
    });

    phoneRegistered = false;
    expect(readNotificationChannelDeclaration(OPERATOR_PUSH_CHANNEL)?.availability).toEqual({
      ok: false,
      reason: "no_phone_registered",
    });
  });

  it("hands the phone request.options unmodified even when a separate recommendation is present", async () => {
    const threePlusRec = await askOperator({
      question: "Pick one?",
      source: SOURCE,
      options: ["A", "B", "C"],
      recommendation: "D",
    });
    expect(notified).toHaveLength(1);
    expect(notified[0]).toMatchObject({
      itemId: threePlusRec.requestId,
      options: ["A", "B", "C"],
      recommendation: "D",
    });

    const recOnly = await askOperator({
      question: "Free text with recommendation?",
      source: SOURCE,
      recommendation: "D",
    });
    expect(notified).toHaveLength(2);
    expect(notified[1]?.itemId).toBe(recOnly.requestId);
    expect(notified[1]?.options).toBeUndefined();
    expect(notified[1]?.recommendation).toBe("D");
  });

  it("supports operator.testChannel through the unified contract", async () => {
    const okRes = await invokeHandler("operator.testChannel", { channel: OPERATOR_PUSH_CHANNEL });
    expect(okRes.ok).toBe(true);
    expect(okRes.payload).toMatchObject({ ok: true, notified: [OPERATOR_PUSH_CHANNEL, "in-app"], failed: [] });
    expect(notified).toHaveLength(1);
    expect(notified[0]).toMatchObject({ kind: "test", expectReply: false, senderAgentId: "ui" });
    expect(notified[0]?.itemId).toBeTruthy();

    notifyImpl = async () => false;
    const failRes = await invokeHandler("operator.testChannel", { channel: OPERATOR_PUSH_CHANNEL });
    expect(failRes.ok).toBe(true);
    expect(failRes.payload).toMatchObject({
      ok: false,
      failed: [{ channel: OPERATOR_PUSH_CHANNEL, error: "no_phone_registered" }],
      error: "no_phone_registered",
    });
  });
});
