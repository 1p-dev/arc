/**
 * Tests for operator-answer origin stamping on inbound channel replies and
 * choice button presses (`setupOperatorChannel`, S5-76 / T-4e8a2c6f1b93).
 */
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readOperatorChannelConfig: vi.fn(),
  sendRuntimeChannelMessage: vi.fn(),
  emitProviderEvent: vi.fn(),
}));

vi.mock("../../flowdown/runtime/provider-events.js", () => ({
  emitProviderEvent: mocks.emitProviderEvent,
}));

vi.mock("./store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store.js")>()),
  readOperatorChannelConfig: mocks.readOperatorChannelConfig,
  writeOperatorChannelConfig: vi.fn(),
  resolveOperatorChannelConfigPaths: () => ({ canonical: "", legacy: "" }),
}));

vi.mock("../runtime-channel-send.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendRuntimeChannelMessage: mocks.sendRuntimeChannelMessage,
}));

import { clearNotificationChannelsForTests, registerMessagingNotificationChannels } from "../../notifications/index.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import {
  clearCoreInteractiveHandlersForTests,
  clearPluginInteractiveHandlers,
  dispatchPluginInteractiveHandler,
} from "../../plugins/interactive.js";
import { OPERATOR_CHOICE_PREFIX } from "./choices.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  getOperatorRequest,
  recordOperatorRequestDelivery,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "./registry.js";
import { installOperatorChatBridge, type OperatorChatBridge, operatorRequestTurnInput } from "./request-entries.js";
import { setupOperatorChannel, stopOperatorTimeoutSweep } from "./setup.js";

type Delivered = Parameters<OperatorChatBridge["deliverTurn"]>[0];
type InboundClaimHandler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown>;

const ASKING_CHAT = "agent:main:aa:operator-chat";

let tmpDir: string;
let delivered: Delivered[];
let inboundClaimHandler: InboundClaimHandler | undefined;
let uninstallBridge: (() => void) | undefined;

function makeTelegramRespond() {
  return {
    reply: vi.fn(async () => {}),
    editMessage: vi.fn(async () => {}),
    editButtons: vi.fn(async () => {}),
    clearButtons: vi.fn(async () => {}),
    deleteMessage: vi.fn(async () => {}),
    acknowledge: vi.fn(async () => {}),
  };
}

function installChannel(config: {
  channels: Record<string, Array<Record<string, string>>>;
  routing: Record<string, string[]>;
}): void {
  mocks.readOperatorChannelConfig.mockReturnValue({
    channels: config.channels,
    routing: config.routing,
  });
  setupOperatorChannel({
    id: "operator-channel",
    name: "operator-channel",
    source: "test",
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    on: (name: string, fn: InboundClaimHandler) => {
      if (name === "inbound_claim") {
        inboundClaimHandler = fn;
      }
    },
  } as never);
}

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "operator-answer-origin-"));
  setOrchestrationDbPathForTests(nodePath.join(tmpDir, "test.db"));
  delivered = [];
  inboundClaimHandler = undefined;
  clearCoreInteractiveHandlersForTests();
  clearPluginInteractiveHandlers();
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
  registerMessagingNotificationChannels({
    getConfig: () => ({}) as never,
    listPlugins: () => [],
    send: async (params) => ({
      ok: true,
      accountId: params.accountId,
      conversationId: params.to,
      messageId: `msg-${params.channel}`,
    }),
  });
  mocks.readOperatorChannelConfig.mockReturnValue({});
  uninstallBridge = installOperatorChatBridge({
    appendPassive: async () => {},
    deliverTurn: async (params) => {
      delivered.push(params);
    },
    chatTitle: () => "Main",
  });
});

afterEach(() => {
  stopOperatorTimeoutSweep();
  stopOperatorDeadlineTimer();
  uninstallBridge?.();
  uninstallBridge = undefined;
  setOperatorOutboundSender(null);
  setOperatorConfigReader(null);
  clearCoreInteractiveHandlersForTests();
  clearPluginInteractiveHandlers();
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("operator channel reply and button press origin stamping (S5-76)", () => {
  it("stamps operator origin on a verified Telegram DM reply so the asking chat keeps inside follow-up", async () => {
    installChannel({
      channels: { telegram: [{ chat_id: "1001", account: "tg-main" }] },
      routing: { normal: ["telegram"] },
    });
    setOperatorOutboundSender(async () => ({
      ok: true,
      messageId: "m-1",
      conversationId: "1001",
      accountId: "tg-main",
      sessionKey: "agent:main:telegram:tg-main:direct:1001",
    }));

    await askOperator({
      question: "Proceed with rollout?",
      options: ["Yes", "No"],
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });

    await inboundClaimHandler!(
      {
        channel: "telegram",
        accountId: "tg-main",
        conversationId: "1001",
        senderId: "1001",
        content: "Yes",
        isGroup: false,
        metadata: { replyToMessageId: "m-1" },
      },
      { channelId: "telegram", sessionKey: "agent:main:telegram:tg-main:direct:1001" },
    );

    expect(delivered).toHaveLength(1);
    expect(delivered[0].input.origin).toBe("operator");
    expect(operatorRequestTurnInput(delivered[0].input).origin).toBe("operator");
  });

  it("stamps operator origin on a verified Telegram DM choice button press", async () => {
    installChannel({
      channels: { telegram: [{ chat_id: "1001", account: "tg-main" }] },
      routing: { normal: ["telegram"] },
    });
    setOperatorOutboundSender(async () => ({
      ok: true,
      messageId: "m-2",
      conversationId: "1001",
      accountId: "tg-main",
    }));

    const { requestId } = await askOperator({
      question: "Approve change?",
      options: ["Approve", "Reject"],
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });

    await dispatchPluginInteractiveHandler({
      channel: "telegram",
      data: `${OPERATOR_CHOICE_PREFIX}:${requestId}:0`,
      callbackId: "cb-dm-1",
      ctx: {
        accountId: "tg-main",
        callbackId: "cb-dm-1",
        conversationId: "1001",
        senderId: "1001",
        isGroup: false,
        isForum: false,
        auth: { isAuthorizedSender: true },
        callbackMessage: { messageId: 10, chatId: "1001" },
      },
      respond: makeTelegramRespond(),
    });

    expect(delivered).toHaveLength(1);
    expect(delivered[0].input.origin).toBe("operator");
    expect(operatorRequestTurnInput(delivered[0].input).origin).toBe("operator");
  });

  it("never stamps operator origin for an unverified sender on Telegram", async () => {
    installChannel({
      channels: { telegram: [{ chat_id: "1001", account: "tg-main" }] },
      routing: { normal: ["telegram"] },
    });
    setOperatorOutboundSender(async () => ({
      ok: true,
      messageId: "m-3",
      conversationId: "1001",
      accountId: "tg-main",
    }));

    const { requestId } = await askOperator({
      question: "Proceed?",
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });

    await inboundClaimHandler!(
      {
        channel: "telegram",
        accountId: "tg-main",
        conversationId: "1001",
        senderId: "1001",
        content: "Yes",
        isGroup: false,
        senderIdentityUnverified: true,
        metadata: { replyToMessageId: "m-3" },
      },
      { channelId: "telegram" },
    );

    expect(getOperatorRequest(requestId)?.status).toBe("pending");
    expect(delivered).toHaveLength(0);
  });

  it("stamps outside contact origin (never operator) for a group reply or group button press", async () => {
    installChannel({
      channels: { telegram: [{ chat_id: "-100999", account: "tg-main" }] },
      routing: { normal: ["telegram"] },
    });
    setOperatorOutboundSender(async () => ({
      ok: true,
      messageId: "m-4",
      conversationId: "-100999",
      accountId: "tg-main",
    }));

    const first = await askOperator({
      question: "Group reply test?",
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });
    await inboundClaimHandler!(
      {
        channel: "telegram",
        accountId: "tg-main",
        conversationId: "-100999",
        senderId: "2002",
        content: "Yes",
        isGroup: true,
        metadata: { replyToMessageId: "m-4" },
      },
      { channelId: "telegram" },
    );
    expect(delivered).toHaveLength(1);
    expect(delivered[0].input.origin).toBe("contact");

    const second = await askOperator({
      question: "Group button test?",
      options: ["Yes", "No"],
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });
    await dispatchPluginInteractiveHandler({
      channel: "telegram",
      data: `${OPERATOR_CHOICE_PREFIX}:${second.requestId}:0`,
      callbackId: "cb-grp-1",
      ctx: {
        accountId: "tg-main",
        callbackId: "cb-grp-1",
        conversationId: "-100999",
        senderId: "2002",
        isGroup: true,
        isForum: false,
        auth: { isAuthorizedSender: true },
        callbackMessage: { messageId: 11, chatId: "-100999" },
      },
      respond: makeTelegramRespond(),
    });
    expect(delivered).toHaveLength(2);
    expect(delivered[1].input.origin).toBe("contact");
    expect(first.requestId).not.toBe(second.requestId);
  });

  it("never stamps operator origin for an email reply (D-1211)", async () => {
    installChannel({
      channels: { email: [{ address: "owner@example.com" }] },
      routing: { normal: ["email"] },
    });
    let emailSeq = 0;
    setOperatorOutboundSender(async () => ({
      ok: true,
      messageId: `<msg-email-${++emailSeq}@example.com>`,
      conversationId: "owner@example.com",
    }));

    // Operator-addressed question: email never answers as operator (D-1211), even with a matching delivery row.
    const opAsk = await askOperator({
      question: "Confirm via email?",
      channels: ["email"],
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });
    recordOperatorRequestDelivery({
      requestId: opAsk.requestId,
      channel: "email",
      conversationId: "owner@example.com",
      messageId: "<msg-email-1@example.com>",
    });
    await inboundClaimHandler!(
      {
        channel: "email",
        conversationId: "owner@example.com",
        senderId: "owner@example.com",
        content: "Yes",
        isGroup: false,
        metadata: { replyToMessageId: "<msg-email-1@example.com>" },
      },
      { channelId: "email" },
    );
    expect(getOperatorRequest(opAsk.requestId)?.status).toBe("pending");
    expect(delivered).toHaveLength(0);

    // Non-operator recipient item answered over email: explicit contact origin, never operator.
    const otherAsk = await askOperator({
      question: "Confirm appointment?",
      channels: ["email"],
      recipientContactId: "contact-alice",
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });
    recordOperatorRequestDelivery({
      requestId: otherAsk.requestId,
      channel: "email",
      conversationId: "owner@example.com",
      messageId: "<msg-email-2@example.com>",
    });
    await inboundClaimHandler!(
      {
        channel: "email",
        conversationId: "owner@example.com",
        senderId: "owner@example.com",
        content: "Confirmed",
        isGroup: false,
        metadata: { replyToMessageId: "<msg-email-2@example.com>" },
      },
      { channelId: "email" },
    );
    expect(getOperatorRequest(otherAsk.requestId)?.status).toBe("answered");
    expect(delivered).toHaveLength(1);
    expect(delivered[0].input.origin).toBe("contact");
  });
});
