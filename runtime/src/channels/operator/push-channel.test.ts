import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { createPushAdapter, type OperatorPushPort } from "./adapters/push.js";
import { OPERATOR_PUSH_CHANNEL, operatorPushApplies } from "./push-routing.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  escalateDueReminders,
  getOperatorRequest,
  notifyOperator,
  registerOperatorChannelAdapter,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
  type OperatorOutboundSender,
  type OperatorRouting,
} from "./registry.js";

/**
 * The Sidekick phone apps as one more channel of the operator channel: the
 * real registry over an in-memory database, the real fan-out, and the phone
 * adapter with a recorded port where the notification service would be. Which
 * requests reach a phone is the urgency rule in `push-routing.ts`.
 */

const CHAT = "agent:main:aa:chat-1";
const SOURCE = { kind: "agent", agentId: "main", sessionKey: CHAT } as const;
const START = Date.parse("2026-11-26T10:00:00.000Z");

type Notified = Parameters<OperatorPushPort["notify"]>[0];

let telegramSends: Array<Parameters<OperatorOutboundSender>[0]>;
let notified: Notified[];
let phoneRegistered: boolean;
let notifyImpl: OperatorPushPort["notify"];

function configure(routing: OperatorRouting = { normal: ["telegram"], critical: ["telegram"], fyi: [] }): void {
  setOperatorConfigReader(() => ({ channels: { telegram: [{ chat_id: "c-1" }] }, routing }));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  setOrchestrationDbPathForTests(":memory:");
  clearOperatorChannelAdapters();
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
  registerOperatorChannelAdapter(
    createPushAdapter({ hasPhone: () => phoneRegistered, notify: async (params) => await notifyImpl(params) }),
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
    const asked = await askOperator({ question: "Ship it?", source: SOURCE });

    expect(asked.notifiedChannels).toEqual(["telegram", OPERATOR_PUSH_CHANNEL, "in-app"]);
    expect(asked.failedChannels).toEqual([]);
    expect(getOperatorRequest(asked.requestId)?.channels).toEqual(["telegram", OPERATOR_PUSH_CHANNEL, "in-app"]);
    expect(telegramSends).toHaveLength(1);
    expect(notified).toHaveLength(1);
    expect(notified[0]).toMatchObject({
      expectReply: true,
      request: { id: asked.requestId, question: "Ship it?", source: SOURCE, urgency: "normal" },
    });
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
    expect(notified[0]).toMatchObject({ expectReply: true, request: { id: asked.requestId } });
    expect(getOperatorRequest(asked.requestId)?.channels).toEqual(["telegram", OPERATOR_PUSH_CHANNEL, "in-app"]);
  });
});

describe("a notice", () => {
  it("that is urgent goes to the phones, as a notice and not as a question", async () => {
    const sent = await notifyOperator({ message: "The disk is full", source: SOURCE, urgency: "critical" });
    expect(sent.notifiedChannels).toEqual(["telegram", OPERATOR_PUSH_CHANNEL, "in-app"]);
    expect(notified).toHaveLength(1);
    expect(notified[0]).toMatchObject({ expectReply: false, request: { question: "The disk is full" } });
  });

  it.each(["normal", "fyi"] as const)("at %s urgency stays off the phones", async (urgency) => {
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

  it("an adapter that throws fails its own channel and no other", async () => {
    notifyImpl = async () => {
      throw new Error("push store unreadable");
    };
    const asked = await askOperator({ question: "Ship it?", source: SOURCE });
    expect(asked.notifiedChannels).toEqual(["telegram", "in-app"]);
    expect(asked.failedChannels).toEqual([{ channel: OPERATOR_PUSH_CHANNEL, error: "push store unreadable" }]);
    expect(telegramSends).toHaveLength(1);
  });

  it("is not there at all before the gateway starts the notifications: nothing changes for the other channels", async () => {
    clearOperatorChannelAdapters();
    const asked = await askOperator({ question: "Ship it?", source: SOURCE });
    expect(asked.notifiedChannels).toEqual(["telegram", "in-app"]);
    expect(asked.failedChannels).toEqual([]);
  });
});

describe("the phone adapter", () => {
  it("has no return path: an answer comes back through the gateway, never as a channel reply", async () => {
    const adapter = createPushAdapter({ hasPhone: () => true, notify: async () => true });
    expect(adapter.id).toBe("push");
    expect(await adapter.onInbound({ channel: "push", content: "yes" })).toEqual({ matched: false });
  });
});
