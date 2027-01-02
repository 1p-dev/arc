/**
 * Tests for operator-answer origin stamping on inbound channel replies and
 * choice button presses (`setupOperatorChannel`).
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

import { withholdsOperatorFacts } from "../../agents/prompt/operator-section.js";
import { registerChannelChatOwnerCheck } from "../../agents/tools/policy/inside-session.js";
import type { FinalizedMsgContext } from "../../auto-reply/templating.js";
import { deriveInboundMessageHookContext, toPluginInboundClaimEvent } from "../../hooks/message-hook-mappers.js";
import { resetOperatorChannelTargetCheckForTests } from "../../infra/operator-card-facts.js";
import { clearNotificationChannelsForTests, registerMessagingNotificationChannels } from "../../notifications/index.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import {
  clearCoreInteractiveHandlersForTests,
  clearPluginInteractiveHandlers,
  dispatchPluginInteractiveHandler,
} from "../../plugins/interactive.js";
import { acquireConversationLock } from "../flow-conversation-locks.js";
import { OPERATOR_CHOICE_PREFIX } from "./choices.js";
import { channelCanAnswerAsOperator } from "./inbound-authority.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  getOperatorRequest,
  recordOperatorRequestDelivery,
  registerOperatorSourceCallback,
  respondToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "./registry.js";
import {
  installOperatorChatBridge,
  type OperatorChatBridge,
  operatorRequestTurnInput,
  relayOperatorReplyToChat,
} from "./request-entries.js";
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
  resetOperatorChannelTargetCheckForTests();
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
  resetOperatorChannelTargetCheckForTests();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("operator channel reply and button press origin stamping", () => {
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
      channels: {
        telegram: [
          { chat_id: "-100999", account: "tg-main" },
          { user_id: "2002", account: "tg-main" },
        ],
      },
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

  it("refuses operator origin for group or channel session keys even when isGroup is omitted", async () => {
    installChannel({
      channels: {
        googlechat: [{ address: "spaces/AAA" }, { user_id: "users/123" }],
        twitch: [{ address: "chan-main" }, { user_id: "u-99" }],
      },
      routing: { normal: ["googlechat", "twitch"] },
    });
    const sentMessageIds = new Map<string, string>();
    let seq = 0;
    setOperatorOutboundSender(async ({ channel, target }) => {
      const conversationId = target.address ?? target.user_id ?? "";
      const messageId = `m-grp-${++seq}`;
      sentMessageIds.set(`${channel}:${conversationId}`, messageId);
      return {
        ok: true,
        messageId,
        conversationId,
      };
    });

    // Text reply arriving from a group session key with no isGroup flag must not stamp operator origin.
    const textAsk = await askOperator({
      question: "Approve from group?",
      channels: ["googlechat"],
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });
    await inboundClaimHandler!(
      {
        channel: "googlechat",
        conversationId: "spaces/AAA",
        senderId: "users/123",
        content: "Yes",
        metadata: { replyToMessageId: sentMessageIds.get("googlechat:spaces/AAA") },
      },
      { channelId: "googlechat", sessionKey: "agent:main:googlechat:group:spaces/AAA" },
    );
    expect(getOperatorRequest(textAsk.requestId)?.status).toBe("answered");
    expect(delivered).toHaveLength(1);
    expect(delivered[0].input.origin).toBe("contact");

    // Inbound choice text arriving from a group session key with no isGroup flag must not stamp operator origin.
    const choiceAsk = await askOperator({
      question: "Pick option from group?",
      options: ["Approve", "Reject"],
      channels: ["googlechat"],
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });
    await inboundClaimHandler!(
      {
        channel: "googlechat",
        conversationId: "spaces/AAA",
        senderId: "users/123",
        content: `${OPERATOR_CHOICE_PREFIX}:${choiceAsk.requestId}:0`,
      },
      { channelId: "googlechat", sessionKey: "agent:main:googlechat:group:spaces/AAA" },
    );
    expect(getOperatorRequest(choiceAsk.requestId)?.status).toBe("answered");
    expect(delivered).toHaveLength(2);
    expect(delivered[1].input.origin).toBe("contact");

    // Channel session key with no isGroup flag must also stamp contact origin.
    const channelAsk = await askOperator({
      question: "Approve from channel?",
      channels: ["twitch"],
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });
    await inboundClaimHandler!(
      {
        channel: "twitch",
        conversationId: "chan-main",
        senderId: "u-99",
        content: "Yes",
        metadata: { replyToMessageId: sentMessageIds.get("twitch:chan-main") },
      },
      { channelId: "twitch", sessionKey: "agent:main:twitch:channel:chan-main" },
    );
    expect(getOperatorRequest(channelAsk.requestId)?.status).toBe("answered");
    expect(delivered).toHaveLength(3);
    expect(delivered[2].input.origin).toBe("contact");
  });

  it("never stamps operator origin for unauthenticated-sender channels such as IRC", async () => {
    expect(channelCanAnswerAsOperator("irc")).toBe(false);
    expect(channelCanAnswerAsOperator("internet-relay-chat")).toBe(false);
    expect(channelCanAnswerAsOperator("telegram")).toBe(true);

    installChannel({
      channels: { irc: [{ address: "owner-nick" }] },
      routing: { normal: ["irc"] },
    });
    let ircSeq = 0;
    setOperatorOutboundSender(async () => ({
      ok: true,
      messageId: `irc-msg-${++ircSeq}`,
      conversationId: "owner-nick",
    }));

    // Operator-addressed question on IRC cannot be answered as operator.
    const opAsk = await askOperator({
      question: "Confirm over IRC?",
      channels: ["irc"],
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });
    recordOperatorRequestDelivery({
      requestId: opAsk.requestId,
      channel: "irc",
      conversationId: "owner-nick",
      messageId: "irc-msg-1",
    });
    await inboundClaimHandler!(
      {
        channel: "irc",
        conversationId: "owner-nick",
        senderId: "owner-nick!user@host",
        content: "Yes",
        isGroup: false,
        metadata: { replyToMessageId: "irc-msg-1" },
      },
      { channelId: "irc", sessionKey: "agent:main:irc:direct:owner-nick" },
    );
    expect(getOperatorRequest(opAsk.requestId)?.status).toBe("pending");
    expect(delivered).toHaveLength(0);

    // Non-operator recipient item answered over IRC stamps outside contact origin, never operator.
    const otherAsk = await askOperator({
      question: "Confirm schedule?",
      channels: ["irc"],
      recipientContactId: "contact-bob",
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });
    recordOperatorRequestDelivery({
      requestId: otherAsk.requestId,
      channel: "irc",
      conversationId: "owner-nick",
      messageId: "irc-msg-2",
    });
    await inboundClaimHandler!(
      {
        channel: "irc",
        conversationId: "owner-nick",
        senderId: "owner-nick!user@host",
        content: "Confirmed",
        isGroup: false,
        metadata: { replyToMessageId: "irc-msg-2" },
      },
      { channelId: "irc", sessionKey: "agent:main:irc:direct:owner-nick" },
    );
    expect(getOperatorRequest(otherAsk.requestId)?.status).toBe("answered");
    expect(delivered).toHaveLength(1);
    expect(delivered[0].input.origin).toBe("contact");
  });

  it("wires verified operator WhatsApp target into operator card facts while still withholding unverified, email, and IRC DMs", () => {
    registerChannelChatOwnerCheck((chat) => chat.channel === "telegram" && chat.peerId === "owner-tg");
    installChannel({
      channels: {
        whatsapp: [{ phone: "+15550000001" }],
        email: [{ address: "owner@example.com" }],
        irc: [{ address: "owner-nick" }],
      },
      routing: { normal: ["whatsapp"] },
    });

    expect(withholdsOperatorFacts({ agentId: "main", sessionKey: "agent:main:whatsapp:direct:+15550000001" })).toBe(
      false,
    );
    expect(withholdsOperatorFacts({ agentId: "main", sessionKey: "agent:main:whatsapp:direct:+15550009999" })).toBe(
      true,
    );
    expect(withholdsOperatorFacts({ agentId: "main", sessionKey: "agent:main:email:direct:owner@example.com" })).toBe(
      true,
    );
    expect(withholdsOperatorFacts({ agentId: "main", sessionKey: "agent:main:irc:direct:owner-nick" })).toBe(true);
  });

  describe("WhatsApp and private-chat operator identity checks", () => {
    const OWNER_PHONE = "+15550000001";
    const BOT_PHONE = "+15550001111";
    const OTHER_PHONE = "+447700900111";
    const GROUP_JID = "120363000000000001@g.us";

    function whatsappClaimEvent(params: {
      from: string;
      to: string;
      senderId: string;
      body: string;
      chatType?: "direct" | "group";
      groupSubject?: string;
      replyToId?: string;
      messageId?: string;
    }) {
      const canonical = deriveInboundMessageHookContext({
        Provider: "whatsapp",
        Surface: "whatsapp",
        OriginatingChannel: "whatsapp",
        AccountId: "default",
        From: params.from,
        To: params.to,
        OriginatingTo: params.from,
        SenderId: params.senderId,
        SenderE164: params.senderId,
        ChatType: params.chatType ?? "direct",
        GroupSubject: params.groupSubject,
        Body: params.body,
        RawBody: params.body,
        BodyForCommands: params.body,
        MessageSid: params.messageId ?? `wa-${Math.random()}`,
        ReplyToId: params.replyToId,
      } as FinalizedMsgContext);
      return toPluginInboundClaimEvent(canonical) as unknown as Record<string, unknown>;
    }

    it("ignores another allowed person's plain WhatsApp message when one question is open", async () => {
      installChannel({
        channels: { whatsapp: [{ phone: OWNER_PHONE, account: "default" }] },
        routing: { normal: ["whatsapp"] },
      });
      setOperatorOutboundSender(async () => ({
        ok: true,
        messageId: "wa-out-1",
        conversationId: OWNER_PHONE,
        accountId: "default",
      }));

      const { requestId } = await askOperator({
        question: "Proceed with release?",
        source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
      });

      await inboundClaimHandler!(
        whatsappClaimEvent({
          from: OTHER_PHONE,
          to: OWNER_PHONE,
          senderId: OTHER_PHONE,
          body: "Yes",
        }),
        { channelId: "whatsapp", sessionKey: `agent:main:whatsapp:default:direct:${OTHER_PHONE}` },
      );

      expect(getOperatorRequest(requestId)?.status).toBe("pending");
      expect(delivered).toHaveLength(0);
    });

    it("answers with operator origin when the owner replies in their own WhatsApp chat", async () => {
      installChannel({
        channels: { whatsapp: [{ phone: OWNER_PHONE, account: "default" }] },
        routing: { normal: ["whatsapp"] },
      });
      setOperatorOutboundSender(async () => ({
        ok: true,
        messageId: "wa-out-self",
        conversationId: OWNER_PHONE,
        accountId: "default",
      }));

      const { requestId } = await askOperator({
        question: "Proceed with release?",
        source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
      });

      await inboundClaimHandler!(
        whatsappClaimEvent({
          from: OWNER_PHONE,
          to: OWNER_PHONE,
          senderId: OWNER_PHONE,
          body: "Yes",
        }),
        { channelId: "whatsapp", sessionKey: `agent:main:whatsapp:default:direct:${OWNER_PHONE}` },
      );

      expect(getOperatorRequest(requestId)).toMatchObject({ status: "answered", answer: "Yes" });
      expect(delivered).toHaveLength(1);
      expect(delivered[0].input.origin).toBe("operator");
    });

    it("answers with operator origin when the owner replies to a separate Arc WhatsApp number", async () => {
      installChannel({
        channels: { whatsapp: [{ phone: OWNER_PHONE, account: "default" }] },
        routing: { normal: ["whatsapp"] },
      });
      setOperatorOutboundSender(async () => ({
        ok: true,
        messageId: "wa-out-sep",
        conversationId: OWNER_PHONE,
        accountId: "default",
      }));

      const { requestId } = await askOperator({
        question: "Ship to staging?",
        source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
      });

      await inboundClaimHandler!(
        whatsappClaimEvent({
          from: OWNER_PHONE,
          to: BOT_PHONE,
          senderId: OWNER_PHONE,
          body: "Ship it",
        }),
        { channelId: "whatsapp", sessionKey: `agent:main:whatsapp:default:direct:${OWNER_PHONE}` },
      );

      expect(getOperatorRequest(requestId)).toMatchObject({ status: "answered", answer: "Ship it" });
      expect(delivered).toHaveLength(1);
      expect(delivered[0].input.origin).toBe("operator");
    });

    it("verifies sender identity and stamps contact origin in a configured WhatsApp group", async () => {
      installChannel({
        channels: {
          whatsapp: [
            { jid: GROUP_JID, account: "default" },
            { phone: OWNER_PHONE, account: "default" },
          ],
        },
        routing: { normal: ["whatsapp"] },
      });
      setOperatorOutboundSender(async ({ target }) => ({
        ok: true,
        messageId: target.jid ? "wa-grp-msg" : "wa-dm-msg",
        conversationId: target.jid ?? target.phone,
        accountId: "default",
      }));

      const { requestId } = await askOperator({
        question: "Deploy group build?",
        source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
      });

      await inboundClaimHandler!(
        whatsappClaimEvent({
          from: GROUP_JID,
          to: OWNER_PHONE,
          senderId: OTHER_PHONE,
          chatType: "group",
          groupSubject: "Release",
          replyToId: "wa-grp-msg",
          body: "Yes",
        }),
        { channelId: "whatsapp", sessionKey: `agent:main:whatsapp:group:${GROUP_JID}` },
      );
      expect(getOperatorRequest(requestId)?.status).toBe("pending");
      expect(delivered).toHaveLength(0);

      await inboundClaimHandler!(
        whatsappClaimEvent({
          from: GROUP_JID,
          to: OWNER_PHONE,
          senderId: OWNER_PHONE,
          chatType: "group",
          groupSubject: "Release",
          replyToId: "wa-grp-msg",
          body: "Yes",
        }),
        { channelId: "whatsapp", sessionKey: `agent:main:whatsapp:group:${GROUP_JID}` },
      );
      expect(getOperatorRequest(requestId)).toMatchObject({ status: "answered", answer: "Yes" });
      expect(delivered).toHaveLength(1);
      expect(delivered[0].input.origin).toBe("contact");
    });

    it("routes private-chat native replies only from the operator's own WhatsApp conversation", async () => {
      installChannel({
        channels: { whatsapp: [{ phone: OWNER_PHONE, account: "default" }] },
        routing: { normal: ["whatsapp"] },
      });
      setOperatorOutboundSender(async () => ({
        ok: true,
        messageId: "wa-native-1",
        conversationId: OWNER_PHONE,
        accountId: "default",
      }));

      const { requestId } = await askOperator({
        question: "Deploy finished",
        expectReply: false,
        source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
      });

      await inboundClaimHandler!(
        whatsappClaimEvent({
          from: OTHER_PHONE,
          to: OWNER_PHONE,
          senderId: OTHER_PHONE,
          replyToId: "wa-native-1",
          body: "Run follow-up",
        }),
        { channelId: "whatsapp", sessionKey: `agent:main:whatsapp:default:direct:${OTHER_PHONE}` },
      );
      expect(delivered).toHaveLength(0);

      await inboundClaimHandler!(
        whatsappClaimEvent({
          from: OWNER_PHONE,
          to: BOT_PHONE,
          senderId: OWNER_PHONE,
          replyToId: "wa-native-1",
          body: "Run follow-up",
        }),
        { channelId: "whatsapp", sessionKey: `agent:main:whatsapp:default:direct:${OWNER_PHONE}` },
      );
      expect(delivered).toHaveLength(1);
      expect(delivered[0].input.data?.event).toBe("reply");
      expect(getOperatorRequest(requestId)?.status).toBe("pending");
    });

    it("routes private-chat typed choice values only from the operator's own WhatsApp conversation", async () => {
      installChannel({
        channels: { whatsapp: [{ phone: OWNER_PHONE, account: "default" }] },
        routing: { normal: ["whatsapp"] },
      });
      setOperatorOutboundSender(async () => ({
        ok: true,
        messageId: "wa-choice-1",
        conversationId: OWNER_PHONE,
        accountId: "default",
      }));

      const { requestId } = await askOperator({
        question: "Choose target",
        options: ["Staging", "Hold"],
        source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
      });

      await inboundClaimHandler!(
        whatsappClaimEvent({
          from: OTHER_PHONE,
          to: OWNER_PHONE,
          senderId: OTHER_PHONE,
          body: `${OPERATOR_CHOICE_PREFIX}:${requestId}:0`,
        }),
        { channelId: "whatsapp", sessionKey: `agent:main:whatsapp:default:direct:${OTHER_PHONE}` },
      );
      expect(getOperatorRequest(requestId)?.status).toBe("pending");
      expect(delivered).toHaveLength(0);

      await inboundClaimHandler!(
        whatsappClaimEvent({
          from: OWNER_PHONE,
          to: BOT_PHONE,
          senderId: OWNER_PHONE,
          body: `${OPERATOR_CHOICE_PREFIX}:${requestId}:0`,
        }),
        { channelId: "whatsapp", sessionKey: `agent:main:whatsapp:default:direct:${OWNER_PHONE}` },
      );
      expect(getOperatorRequest(requestId)).toMatchObject({ status: "answered", answer: "Staging" });
      expect(delivered).toHaveLength(1);
      expect(delivered[0].input.origin).toBe("operator");
    });

    it("keeps a flow-locked WhatsApp contact chat separate from the owner's own chat", async () => {
      installChannel({
        channels: { whatsapp: [{ phone: OWNER_PHONE, account: "default" }] },
        routing: { normal: ["whatsapp"] },
      });
      setOperatorOutboundSender(async () => ({
        ok: true,
        messageId: "wa-owner-q",
        conversationId: OWNER_PHONE,
        accountId: "default",
      }));

      acquireConversationLock({
        channel: "whatsapp",
        accountId: "default",
        conversationId: OTHER_PHONE,
        flowName: "support-flow",
        runId: "run-1",
      });

      const { requestId } = await askOperator({
        question: "Approve invoice?",
        source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
      });

      const contactClaim = await inboundClaimHandler!(
        whatsappClaimEvent({
          from: OTHER_PHONE,
          to: OWNER_PHONE,
          senderId: OTHER_PHONE,
          body: "Confirming delivery",
        }),
        { channelId: "whatsapp", sessionKey: `agent:main:whatsapp:default:direct:${OTHER_PHONE}` },
      );
      expect(contactClaim).toEqual({ handled: true });
      expect(getOperatorRequest(requestId)?.status).toBe("pending");
      expect(delivered).toHaveLength(0);

      const ownerClaim = await inboundClaimHandler!(
        whatsappClaimEvent({
          from: OWNER_PHONE,
          to: OWNER_PHONE,
          senderId: OWNER_PHONE,
          body: "Approved",
        }),
        { channelId: "whatsapp", sessionKey: `agent:main:whatsapp:default:direct:${OWNER_PHONE}` },
      );
      expect(ownerClaim).toEqual({ handled: false });
      expect(getOperatorRequest(requestId)).toMatchObject({ status: "answered", answer: "Approved" });
      expect(delivered).toHaveLength(1);
      expect(delivered[0].input.origin).toBe("operator");
    });

    it("delivers a contact's WhatsApp answer to a flow waiting on a pre-existing delivery and lock", async () => {
      installChannel({
        channels: { whatsapp: [{ phone: OWNER_PHONE, account: "default" }] },
        routing: { normal: ["whatsapp"] },
      });
      const flowAnswers: Array<{ requestId: string; answer?: string }> = [];
      registerOperatorSourceCallback("flow", async (_source, request) => {
        flowAnswers.push({ requestId: request.id, answer: request.answer });
        return { handled: true };
      });

      const { requestId } = await askOperator({
        question: "Please confirm your booking",
        channels: ["whatsapp"],
        recipientContactId: "contact-customer-1",
        source: { kind: "flow", runId: "run-existing", dispatchId: "disp-1", stepName: "ask_human" },
      });
      // Stored delivery and conversation lock written under the contact's number.
      recordOperatorRequestDelivery({
        requestId,
        channel: "whatsapp",
        accountId: "default",
        conversationId: OTHER_PHONE,
        messageId: "wa-contact-existing-1",
      });
      acquireConversationLock({
        channel: "whatsapp",
        accountId: "default",
        conversationId: OTHER_PHONE,
        flowName: "booking-flow",
        runId: "run-existing",
      });

      const claim = await inboundClaimHandler!(
        whatsappClaimEvent({
          from: OTHER_PHONE,
          to: OWNER_PHONE,
          senderId: OTHER_PHONE,
          replyToId: "wa-contact-existing-1",
          body: "Confirmed for Tuesday",
        }),
        { channelId: "whatsapp", sessionKey: `agent:main:whatsapp:default:direct:${OTHER_PHONE}` },
      );

      expect(claim).toEqual({ handled: true });
      expect(getOperatorRequest(requestId)).toMatchObject({ status: "answered", answer: "Confirmed for Tuesday" });
      expect(flowAnswers).toEqual([{ requestId, answer: "Confirmed for Tuesday" }]);
    });

    it("does not relay an outside contact's native reply to a settled entry into an operator chat", async () => {
      installChannel({
        channels: { whatsapp: [{ phone: OWNER_PHONE, account: "default" }] },
        routing: { normal: ["whatsapp"] },
      });

      const { requestId } = await askOperator({
        question: "Confirm appointment?",
        channels: ["whatsapp"],
        recipientContactId: "contact-customer-3",
        replyTo: ASKING_CHAT,
        source: {
          kind: "flow",
          runId: "run-other-2",
          dispatchId: "disp-other-2",
          stepName: "ask_human",
          ownerAgentId: "main",
        },
      });
      recordOperatorRequestDelivery({
        requestId,
        channel: "whatsapp",
        accountId: "default",
        conversationId: OTHER_PHONE,
        messageId: "wa-other-settled-1",
      });
      await respondToOperatorRequest({
        requestId,
        answer: "Confirmed",
        via: "whatsapp",
      });
      delivered.length = 0;

      await inboundClaimHandler!(
        whatsappClaimEvent({
          from: OTHER_PHONE,
          to: OWNER_PHONE,
          senderId: OTHER_PHONE,
          replyToId: "wa-other-settled-1",
          body: "Follow-up message",
        }),
        { channelId: "whatsapp", sessionKey: `agent:main:whatsapp:default:direct:${OTHER_PHONE}` },
      );

      expect(delivered).toHaveLength(0);

      const settled = getOperatorRequest(requestId);
      expect(settled).not.toBeNull();
      const relayed = await relayOperatorReplyToChat({
        request: settled!,
        text: "Follow-up message",
        via: "whatsapp",
        replySessionKey: `agent:main:whatsapp:default:direct:${OTHER_PHONE}`,
        replyMessageId: "wa-direct-relay-1",
      });
      expect(relayed).toBe(false);
      expect(delivered).toHaveLength(0);
    });
  });
});
