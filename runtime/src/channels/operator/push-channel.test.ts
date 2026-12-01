import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addChannel } from "../../flowdown/runtime/contacts.js";
import { ensureOperatorCard } from "../../flowdown/runtime/operator-card.js";
import { operatorHandlers } from "../../gateway/server-methods/operator.js";
import type { GatewayRequestHandlerOptions } from "../../gateway/server-methods/types.js";
import {
  clearNotificationChannelsForTests,
  createContactMode,
  createPhoneNotificationChannel,
  createWebUiNotificationChannel,
  PHONE_NOTIFICATION_CHANNEL_ID,
  readNotificationChannelDeclaration,
  registerNotificationChannel,
  switchContactMode,
  type PhoneNotificationPort,
} from "../../notifications/index.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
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
} from "./registry.js";

/**
 * The Sidekick phone apps as a first-class notification channel routed through
 * `notifications/router.ts` and contact modes (N-07 retired `push-routing.ts`).
 */

const CHAT = "agent:main:aa:chat-1";
const SOURCE = { kind: "agent", agentId: "main", sessionKey: CHAT } as const;
const START = Date.parse("2026-11-26T10:00:00.000Z");

type Notified = Parameters<PhoneNotificationPort["notify"]>[0];

let telegramSends: Array<Parameters<OperatorOutboundSender>[0]>;
let notified: Notified[];
let phoneRegistered: boolean;
let browserConnected: boolean;
let notifyImpl: PhoneNotificationPort["notify"];

function seedOperatorWithTelegramAndPush(
  routing: {
    urgent?: { channels: string[]; strategy: "all-at-once" | "best-one" | "one-after-another"; stepWaitMs?: number };
    normal?: { channels: string[]; strategy: "all-at-once" | "best-one" | "one-after-another"; stepWaitMs?: number };
    low?: { channels: string[]; strategy: "all-at-once" | "best-one" | "one-after-another"; stepWaitMs?: number };
  } = {},
): string {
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
    name: "Custom Push",
    routing: {
      urgent: routing.urgent ?? {
        channels: ["telegram", PHONE_NOTIFICATION_CHANNEL_ID, "in-app"],
        strategy: "all-at-once",
      },
      normal: routing.normal ?? {
        channels: ["telegram", PHONE_NOTIFICATION_CHANNEL_ID, "in-app"],
        strategy: "all-at-once",
      },
      low: routing.low ?? { channels: ["in-app"], strategy: "all-at-once" },
    },
  });
  switchContactMode({ contactId: card.id, modeId: mode.id });
  return card.id;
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
  browserConnected = true;
  notifyImpl = async (params) => {
    notified.push(params);
    return true;
  };
  setOperatorOutboundSender(async (params) => {
    telegramSends.push(params);
    return { ok: true, messageId: `m-${telegramSends.length}`, conversationId: "c-1" };
  });
  registerNotificationChannel(
    createWebUiNotificationChannel({
      hasConnectedBrowser: () => browserConnected,
      emitAlert: () => undefined,
    }),
  );
  registerNotificationChannel(
    createPhoneNotificationChannel({
      hasPhone: () => phoneRegistered,
      notify: async (params) => await notifyImpl(params),
    }),
  );
  seedOperatorWithTelegramAndPush();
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

describe("a question routed via contact modes", () => {
  it("goes to the phones beside the configured channel and the bell when the active mode includes push", async () => {
    const asked = await askOperator({
      question: "Ship it?",
      source: SOURCE,
      options: ["No", "Yes"],
      recommendation: "Yes",
    });

    expect(asked.notifiedChannels).toEqual(["telegram", PHONE_NOTIFICATION_CHANNEL_ID, "in-app"]);
    expect(asked.failedChannels).toEqual([]);
    expect(getOperatorRequest(asked.requestId)?.channels).toEqual([
      "telegram",
      PHONE_NOTIFICATION_CHANNEL_ID,
      "in-app",
    ]);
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

  it("reaches the phones on an instance with no other channel configured when the mode names push", async () => {
    const card = ensureOperatorCard();
    const { mode } = createContactMode({
      contactId: card.id,
      name: "Push Only",
      routing: {
        urgent: { channels: [PHONE_NOTIFICATION_CHANNEL_ID, "in-app"], strategy: "all-at-once" },
        normal: { channels: [PHONE_NOTIFICATION_CHANNEL_ID, "in-app"], strategy: "all-at-once" },
        low: { channels: ["in-app"], strategy: "all-at-once" },
      },
    });
    switchContactMode({ contactId: card.id, modeId: mode.id });
    const asked = await askOperator({ question: "Ship it?", source: SOURCE });
    expect(asked.notifiedChannels).toEqual([PHONE_NOTIFICATION_CHANNEL_ID, "in-app"]);
    expect(notified).toHaveLength(1);
  });

  it("at low urgency stays off the phones when the mode's low rule omits push", async () => {
    const asked = await askOperator({ question: "Any thoughts on the logo?", source: SOURCE, urgency: "fyi" });
    expect(asked.notifiedChannels).toEqual(["in-app"]);
    expect(notified).toEqual([]);
  });

  it("at low urgency reaches the phones when the active mode's low rule names them", async () => {
    const card = ensureOperatorCard();
    const { mode } = createContactMode({
      contactId: card.id,
      name: "Low Push",
      routing: {
        urgent: { channels: ["telegram", PHONE_NOTIFICATION_CHANNEL_ID], strategy: "all-at-once" },
        normal: { channels: ["telegram"], strategy: "all-at-once" },
        low: { channels: [PHONE_NOTIFICATION_CHANNEL_ID, "in-app"], strategy: "all-at-once" },
      },
    });
    switchContactMode({ contactId: card.id, modeId: mode.id });
    const asked = await askOperator({ question: "Any thoughts on the logo?", source: SOURCE, urgency: "fyi" });
    expect(asked.notifiedChannels).toEqual([PHONE_NOTIFICATION_CHANNEL_ID, "in-app"]);
    expect(notified).toHaveLength(1);
    expect(notified[0]).toMatchObject({ level: "low", expectReply: true });
  });

  it("sent to channels the caller named goes to those and to no phone", async () => {
    const asked = await askOperator({ question: "Test send", source: SOURCE, channels: ["telegram"] });
    expect(asked.notifiedChannels).toEqual(["telegram"]);
    expect(notified).toEqual([]);
  });

  it("skips the phones cleanly without error when none is registered", async () => {
    phoneRegistered = false;
    const asked = await askOperator({ question: "Ship it?", source: SOURCE });
    expect(asked.notifiedChannels).toEqual(["telegram", "in-app"]);
    expect(asked.failedChannels).toEqual([]);
    expect(getOperatorRequest(asked.requestId)?.channels).toEqual(["telegram", "in-app"]);
    expect(notified).toEqual([]);
  });

  it("in Work mode (one-after-another) starts on in-app and escalates to push on the next step", async () => {
    switchContactMode({ modeId: "work" });
    const asked = await askOperator({ question: "Ship it?", source: SOURCE });
    expect(asked.notifiedChannels).toEqual(["in-app"]);
    expect(notified).toEqual([]);

    vi.setSystemTime(START + 11 * 60_000);
    expect(await escalateDueReminders()).toEqual({ escalated: 1 });

    expect(notified).toHaveLength(1);
    expect(notified[0]).toMatchObject({ expectReply: true, itemId: asked.requestId });
    expect(getOperatorRequest(asked.requestId)?.channels).toEqual(["in-app", PHONE_NOTIFICATION_CHANNEL_ID]);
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
    expect(sent.notifiedChannels).toEqual(["telegram", PHONE_NOTIFICATION_CHANNEL_ID, "in-app"]);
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

  it("in Sleep mode stays off the phones for normal and low notices", async () => {
    switchContactMode({ modeId: "sleep" });
    for (const urgency of ["normal", "low", "fyi"] as const) {
      const sent = await notifyOperator({ message: "The backup finished", source: SOURCE, urgency });
      expect(sent.notifiedChannels).not.toContain(PHONE_NOTIFICATION_CHANNEL_ID);
    }
    expect(notified).toEqual([]);
  });
});

describe("a phone channel that cannot deliver", () => {
  it("the service finding no phone after all is a failed channel, and the ask still stands", async () => {
    notifyImpl = async () => false;
    const asked = await askOperator({ question: "Ship it?", source: SOURCE });
    expect(asked.notifiedChannels).toEqual(["telegram", "in-app"]);
    expect(asked.failedChannels).toEqual([{ channel: PHONE_NOTIFICATION_CHANNEL_ID, error: "no_phone_registered" }]);
    expect(getOperatorRequest(asked.requestId)?.status).toBe("pending");
  });

  it("a channel that throws fails its own channel and no other", async () => {
    notifyImpl = async () => {
      throw new Error("push store unreadable");
    };
    const asked = await askOperator({ question: "Ship it?", source: SOURCE });
    expect(asked.notifiedChannels).toEqual(["telegram", "in-app"]);
    expect(asked.failedChannels).toEqual([{ channel: PHONE_NOTIFICATION_CHANNEL_ID, error: "push store unreadable" }]);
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
    expect(PHONE_NOTIFICATION_CHANNEL_ID).toBe("push");
    expect(readNotificationChannelDeclaration(PHONE_NOTIFICATION_CHANNEL_ID)).toEqual({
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
    expect(readNotificationChannelDeclaration(PHONE_NOTIFICATION_CHANNEL_ID)?.availability).toEqual({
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

  it("supports operator.testChannel through the unified contract, surfacing no_phone_registered directly", async () => {
    const okRes = await invokeHandler("operator.testChannel", { channel: PHONE_NOTIFICATION_CHANNEL_ID });
    expect(okRes.ok).toBe(true);
    expect(okRes.payload).toMatchObject({ ok: true, notified: [PHONE_NOTIFICATION_CHANNEL_ID], failed: [] });
    expect(notified).toHaveLength(1);
    expect(notified[0]).toMatchObject({ kind: "test", expectReply: false, senderAgentId: "ui" });
    expect(notified[0]?.itemId).toBeTruthy();

    phoneRegistered = false;
    const unregRes = await invokeHandler("operator.testChannel", { channel: PHONE_NOTIFICATION_CHANNEL_ID });
    expect(unregRes.ok).toBe(true);
    expect(unregRes.payload).toMatchObject({
      ok: false,
      failed: [{ channel: PHONE_NOTIFICATION_CHANNEL_ID, error: "no_phone_registered" }],
      error: "no_phone_registered",
    });

    phoneRegistered = true;
    notifyImpl = async () => false;
    const failRes = await invokeHandler("operator.testChannel", { channel: PHONE_NOTIFICATION_CHANNEL_ID });
    expect(failRes.ok).toBe(true);
    expect(failRes.payload).toMatchObject({
      ok: false,
      failed: [{ channel: PHONE_NOTIFICATION_CHANNEL_ID, error: "no_phone_registered" }],
      error: "no_phone_registered",
    });
  });
});
