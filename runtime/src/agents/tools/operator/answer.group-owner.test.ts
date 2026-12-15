/**
 * Owner-identity gate for answering operator questions in any session,
 * including group/shared delivery targets (T-1207).
 *
 * Covers:
 * - `operator_answer` tool (`agents/tools/operator/answer.ts`)
 * - `answerOperatorRequestFromConversation` direct defence-in-depth on group/channel sessions
 * - Channel choice/explain button presses (`channels/operator/setup.ts`)
 * - Channel native-reply and sole-pending reply correlation (`channels/operator/adapters/conversation.ts`)
 * - Share join-request bells (`expectReply: false`) remaining unanswerable (`not_a_question`)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readOperatorChannelConfig: vi.fn(),
  emitProviderEvent: vi.fn(),
  sendRuntimeChannelMessage: vi.fn(),
}));

vi.mock("../../../flowdown/runtime/provider-events.js", () => ({
  emitProviderEvent: mocks.emitProviderEvent,
}));

vi.mock("../../../channels/operator/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../channels/operator/store.js")>()),
  readOperatorChannelConfig: mocks.readOperatorChannelConfig,
  writeOperatorChannelConfig: vi.fn(),
  resolveOperatorChannelConfigPaths: () => ({ canonical: "", legacy: "" }),
}));

vi.mock("../../../channels/runtime-channel-send.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendRuntimeChannelMessage: mocks.sendRuntimeChannelMessage,
}));

import type { FinalizedMsgContext } from "../../../auto-reply/templating.js";
import { OPERATOR_CHOICE_PREFIX, OPERATOR_EXPLAIN_PREFIX } from "../../../channels/operator/choices.js";
import {
  answerOperatorRequestFromConversation,
  askOperator,
  clearOperatorChannelAdapters,
  getOperatorRequest,
  recordOperatorRequestDelivery,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "../../../channels/operator/registry.js";
import { setupOperatorChannel, stopOperatorTimeoutSweep } from "../../../channels/operator/setup.js";
import type { PlayerOneConfig } from "../../../config/types.player-one.js";
import { deriveInboundMessageHookContext, toPluginInboundClaimEvent } from "../../../hooks/message-hook-mappers.js";
import {
  clearNotificationChannelsForTests,
  registerMessagingNotificationChannels,
} from "../../../notifications/index.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../../player-one-db/orchestration-store.js";
import {
  clearCoreInteractiveHandlersForTests,
  clearPluginInteractiveHandlers,
  dispatchPluginInteractiveHandler,
} from "../../../plugins/interactive.js";
import { createOperatorAnswerTool } from "./answer.js";

const GROUP_CHAT_ID = "-100999888";
const OWNER_USER_ID = "555000123";
const GROUP_MEMBER_ID = "888777666";
const GROUP_SESSION_KEY = `agent:main:telegram:tg-main:group:${GROUP_CHAT_ID}`;
const DM_SESSION_KEY = `agent:main:telegram:tg-main:direct:${OWNER_USER_ID}`;

const OWNER_CFG = {
  commands: {
    ownerAllowFrom: [`telegram:${OWNER_USER_ID}`],
  },
} as unknown as PlayerOneConfig;

type InboundClaimHandler = (
  event: Record<string, unknown>,
  ctx?: Record<string, unknown>,
) => Promise<{ handled: boolean }>;

let tmpDir: string;
let claimHandler: InboundClaimHandler;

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

function installOperatorChannel(cfg: PlayerOneConfig = OWNER_CFG): void {
  const handlers = new Map<string, InboundClaimHandler>();
  const api = {
    id: "operator-channel",
    name: "operator-channel",
    source: "test",
    config: cfg,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    on: (name: string, handler: InboundClaimHandler) => handlers.set(name, handler),
  };
  setupOperatorChannel(api as never);
  const claim = handlers.get("inbound_claim");
  if (!claim) {
    throw new Error("inbound_claim handler not registered");
  }
  claimHandler = claim;
}

describe("operator_answer and channel answers enforce owner identity in group sessions (T-1207)", () => {
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-op-answer-group-"));
    setOrchestrationDbPathForTests(path.join(tmpDir, "orchestration.db"));
    mocks.readOperatorChannelConfig.mockReset();
    mocks.emitProviderEvent.mockReset();
    mocks.sendRuntimeChannelMessage.mockReset();

    mocks.emitProviderEvent.mockResolvedValue({ matchedFlowNames: [] });
    // Operator's delivery target is a Telegram GROUP chat.
    mocks.readOperatorChannelConfig.mockReturnValue({
      channels: {
        telegram: [{ chat_id: GROUP_CHAT_ID, account: "tg-main" }],
      },
    });
    mocks.sendRuntimeChannelMessage.mockImplementation(async (_api: unknown, params: Record<string, unknown>) => ({
      ok: true,
      channel: params.channel,
      to: params.to,
      accountId: params.accountId ?? "tg-main",
      conversationId: params.to,
      messageId: "tg-msg-group-1",
      sessionKey: GROUP_SESSION_KEY,
    }));

    clearOperatorChannelAdapters();
    clearNotificationChannelsForTests();
    clearCoreInteractiveHandlersForTests();
    clearPluginInteractiveHandlers();
    setOperatorConfigReader(null);
    setOperatorOutboundSender(null);
    stopOperatorTimeoutSweep();
    registerMessagingNotificationChannels({
      getConfig: () => OWNER_CFG,
      listPlugins: () => [],
      send: async (params) => ({
        ok: true,
        accountId: params.accountId ?? "tg-main",
        conversationId: params.to,
        messageId: "tg-msg-group-1",
      }),
    });
    installOperatorChannel(OWNER_CFG);
  });

  afterEach(() => {
    stopOperatorTimeoutSweep();
    stopOperatorDeadlineTimer();
    clearNotificationChannelsForTests();
    clearCoreInteractiveHandlersForTests();
    clearPluginInteractiveHandlers();
    closeOrchestrationDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("refuses operator_answer from non-owner group members, group-id spoofers, and unstamped callers", async () => {
    const { requestId } = await askOperator({
      question: "Approve production deploy?",
      options: ["Approve", "Reject"],
      source: { kind: "agent", agentId: "ops" },
      channels: ["telegram"],
    });
    recordOperatorRequestDelivery({
      requestId,
      channel: "telegram",
      accountId: "tg-main",
      conversationId: GROUP_CHAT_ID,
      messageId: "tg-msg-group-1",
      sessionKey: GROUP_SESSION_KEY,
    });

    // 1. Another member of the group cannot answer via operator_answer.
    const memberTool = createOperatorAnswerTool(GROUP_SESSION_KEY, {
      cfg: OWNER_CFG,
      messageChannel: "telegram",
      accountId: "tg-main",
      senderId: GROUP_MEMBER_ID,
      senderIsOwner: false,
      groupId: GROUP_CHAT_ID,
    });
    const memberRes = await memberTool.execute("c-member", { requestId, answer: "Approve" });
    expect(JSON.parse(memberRes.content[0].text)).toMatchObject({
      status: "error",
      error: "owner_only",
    });
    expect((memberRes as { details?: { refusal?: boolean } }).details?.refusal).toBe(true);
    expect(getOperatorRequest(requestId)?.status).toBe("pending");

    // 2. A sender masquerading with the group's own configured chat_id cannot answer.
    const groupIdSpoofTool = createOperatorAnswerTool(GROUP_SESSION_KEY, {
      cfg: OWNER_CFG,
      messageChannel: "telegram",
      accountId: "tg-main",
      senderId: GROUP_CHAT_ID,
      senderIsOwner: false,
      groupId: GROUP_CHAT_ID,
    });
    const spoofRes = await groupIdSpoofTool.execute("c-spoof", { requestId, answer: "Approve" });
    expect(JSON.parse(spoofRes.content[0].text)).toMatchObject({ status: "error", error: "owner_only" });
    expect(getOperatorRequest(requestId)?.status).toBe("pending");

    // 3. Tool built without caller context fails closed.
    const noCallerTool = createOperatorAnswerTool(GROUP_SESSION_KEY);
    const noCallerRes = await noCallerTool.execute("c-none", { requestId, answer: "Approve" });
    expect(JSON.parse(noCallerRes.content[0].text)).toMatchObject({ status: "error", error: "owner_only" });
    expect(getOperatorRequest(requestId)?.status).toBe("pending");

    // 4. Direct registry call on a group session without operatorVerified fails closed.
    const directRes = await answerOperatorRequestFromConversation({
      requestId,
      answer: "Approve",
      sessionKey: GROUP_SESSION_KEY,
    });
    expect(directRes).toEqual({ ok: false, sourceHandled: false, error: "owner_only" });
    expect(getOperatorRequest(requestId)?.status).toBe("pending");

    // 5. Email ingress is always refused even when senderIsOwner is true (D-1211).
    const emailTool = createOperatorAnswerTool(GROUP_SESSION_KEY, {
      cfg: OWNER_CFG,
      messageChannel: "email",
      senderId: "owner@example.com",
      senderIsOwner: true,
    });
    const emailRes = await emailTool.execute("c-email", { requestId, answer: "Approve" });
    expect(JSON.parse(emailRes.content[0].text)).toMatchObject({ status: "error", error: "owner_only" });
    expect(getOperatorRequest(requestId)?.status).toBe("pending");
  });

  it("allows the operator by owner identity to answer via operator_answer in a group session", async () => {
    const { requestId } = await askOperator({
      question: "Approve production deploy?",
      options: ["Approve", "Reject"],
      source: { kind: "agent", agentId: "ops" },
      channels: ["telegram"],
    });
    recordOperatorRequestDelivery({
      requestId,
      channel: "telegram",
      accountId: "tg-main",
      conversationId: GROUP_CHAT_ID,
      messageId: "tg-msg-group-1",
      sessionKey: GROUP_SESSION_KEY,
    });

    // Owner recognized via commands.ownerAllowFrom even if senderIsOwner wasn't pre-set on ctx.
    const ownerTool = createOperatorAnswerTool(GROUP_SESSION_KEY, {
      cfg: OWNER_CFG,
      messageChannel: "telegram",
      accountId: "tg-main",
      senderId: OWNER_USER_ID,
      senderIsOwner: false,
      groupId: GROUP_CHAT_ID,
    });
    const res = await ownerTool.execute("c-owner", { requestId, answer: "Approve" });
    expect(JSON.parse(res.content[0].text)).toMatchObject({
      ok: true,
      requestId,
      answer: "Approve",
    });
    expect(getOperatorRequest(requestId)).toMatchObject({ status: "answered", answer: "Approve" });
  });

  it("refuses non-owner in a DM session and allows owner in a DM session via operator_answer", async () => {
    const { requestId } = await askOperator({
      question: "Rotate keys?",
      options: ["Yes", "No"],
      source: { kind: "agent", agentId: "ops" },
      channels: ["telegram"],
    });
    recordOperatorRequestDelivery({
      requestId,
      channel: "telegram",
      accountId: "tg-main",
      conversationId: OWNER_USER_ID,
      messageId: "tg-dm-1",
      sessionKey: DM_SESSION_KEY,
    });

    const strangerTool = createOperatorAnswerTool(DM_SESSION_KEY, {
      cfg: OWNER_CFG,
      messageChannel: "telegram",
      accountId: "tg-main",
      senderId: GROUP_MEMBER_ID,
      senderIsOwner: false,
    });
    const strangerRes = await strangerTool.execute("c-stranger", { requestId, answer: "Yes" });
    expect(JSON.parse(strangerRes.content[0].text)).toMatchObject({ status: "error", error: "owner_only" });
    expect(getOperatorRequest(requestId)?.status).toBe("pending");

    const ownerTool = createOperatorAnswerTool(DM_SESSION_KEY, {
      cfg: OWNER_CFG,
      messageChannel: "telegram",
      accountId: "tg-main",
      senderId: OWNER_USER_ID,
      senderIsOwner: true,
    });
    const ownerRes = await ownerTool.execute("c-owner", { requestId, answer: "Yes" });
    expect(JSON.parse(ownerRes.content[0].text)).toMatchObject({ ok: true, answer: "Yes" });
    expect(getOperatorRequest(requestId)).toMatchObject({ status: "answered", answer: "Yes" });
  });

  it("ignores group-member button presses, native replies, and plain replies in a configured group, while allowing the operator", async () => {
    const { requestId } = await askOperator({
      question: "Ship hotfix?",
      options: ["Ship", "Hold"],
      source: { kind: "agent", agentId: "ops", sessionKey: "agent:ops:aa:deploy" },
      channels: ["telegram"],
    });
    recordOperatorRequestDelivery({
      requestId,
      channel: "telegram",
      accountId: "tg-main",
      conversationId: GROUP_CHAT_ID,
      messageId: "tg-msg-group-1",
      sessionKey: GROUP_SESSION_KEY,
    });

    // 1. Non-owner presses choice button in the configured group -> ignored.
    await dispatchPluginInteractiveHandler({
      channel: "telegram",
      data: `${OPERATOR_CHOICE_PREFIX}:${requestId}:0`,
      callbackId: "cb-group-member",
      ctx: {
        accountId: "tg-main",
        callbackId: "cb-group-member",
        conversationId: GROUP_CHAT_ID,
        senderId: GROUP_MEMBER_ID,
        isGroup: true,
        isForum: false,
        auth: { isAuthorizedSender: true },
        callbackMessage: { messageId: 11, chatId: GROUP_CHAT_ID },
      },
      respond: makeTelegramRespond(),
    });
    expect(getOperatorRequest(requestId)?.status).toBe("pending");

    // 2. Non-owner presses Explain more button in the configured group -> ignored (no explainRequestedAt).
    const explainRespond = makeTelegramRespond();
    await dispatchPluginInteractiveHandler({
      channel: "telegram",
      data: `${OPERATOR_EXPLAIN_PREFIX}:${requestId}`,
      callbackId: "cb-group-explain-member",
      ctx: {
        accountId: "tg-main",
        callbackId: "cb-group-explain-member",
        conversationId: GROUP_CHAT_ID,
        senderId: GROUP_MEMBER_ID,
        isGroup: true,
        isForum: false,
        auth: { isAuthorizedSender: true },
        callbackMessage: { messageId: 12, chatId: GROUP_CHAT_ID },
      },
      respond: explainRespond,
    });
    expect(explainRespond.acknowledge).not.toHaveBeenCalled();
    expect(getOperatorRequest(requestId)?.explainRequestedAt).toBeUndefined();

    // 2b. Non-owner sends Explain more via inbound_claim in the configured group -> also ignored.
    await claimHandler(
      {
        channel: "telegram",
        accountId: "tg-main",
        conversationId: GROUP_CHAT_ID,
        senderId: GROUP_MEMBER_ID,
        isGroup: true,
        content: `${OPERATOR_EXPLAIN_PREFIX}:${requestId}`,
      },
      { sessionKey: GROUP_SESSION_KEY },
    );
    expect(getOperatorRequest(requestId)?.explainRequestedAt).toBeUndefined();

    // 2c. Real operator presses Explain more in the configured group -> allowed and recorded.
    await dispatchPluginInteractiveHandler({
      channel: "telegram",
      data: `${OPERATOR_EXPLAIN_PREFIX}:${requestId}`,
      callbackId: "cb-group-explain-owner",
      ctx: {
        accountId: "tg-main",
        callbackId: "cb-group-explain-owner",
        conversationId: GROUP_CHAT_ID,
        senderId: OWNER_USER_ID,
        isGroup: true,
        isForum: false,
        auth: { isAuthorizedSender: true },
        callbackMessage: { messageId: 13, chatId: GROUP_CHAT_ID },
      },
      respond: makeTelegramRespond(),
    });
    expect(getOperatorRequest(requestId)?.explainRequestedAt).toEqual(expect.any(String));
    expect(getOperatorRequest(requestId)?.status).toBe("pending");

    // 3. Non-owner sends a native Reply to the delivered question in the group -> ignored.
    await claimHandler(
      {
        channel: "telegram",
        accountId: "tg-main",
        conversationId: GROUP_CHAT_ID,
        senderId: GROUP_MEMBER_ID,
        isGroup: true,
        content: "Ship",
        metadata: { replyToMessageId: "tg-msg-group-1" },
      },
      { sessionKey: GROUP_SESSION_KEY },
    );
    expect(getOperatorRequest(requestId)?.status).toBe("pending");

    // 4. Non-owner sends a sole-pending plain message in the group -> ignored.
    await claimHandler(
      {
        channel: "telegram",
        accountId: "tg-main",
        conversationId: GROUP_CHAT_ID,
        senderId: GROUP_MEMBER_ID,
        isGroup: true,
        content: "Ship",
      },
      { sessionKey: GROUP_SESSION_KEY },
    );
    expect(getOperatorRequest(requestId)?.status).toBe("pending");

    // 5. Spoofed senderId equal to the group chat id -> ignored.
    await claimHandler(
      {
        channel: "telegram",
        accountId: "tg-main",
        conversationId: GROUP_CHAT_ID,
        senderId: GROUP_CHAT_ID,
        isGroup: true,
        content: "Ship",
        metadata: { replyToMessageId: "tg-msg-group-1" },
      },
      { sessionKey: GROUP_SESSION_KEY },
    );
    expect(getOperatorRequest(requestId)?.status).toBe("pending");

    // 5b. Non-owner in a Telegram group even if isGroup flag is omitted -> still ignored.
    await claimHandler(
      {
        channel: "telegram",
        accountId: "tg-main",
        conversationId: GROUP_CHAT_ID,
        senderId: GROUP_MEMBER_ID,
        content: "Ship",
        metadata: { replyToMessageId: "tg-msg-group-1" },
      },
      { sessionKey: GROUP_SESSION_KEY },
    );
    expect(getOperatorRequest(requestId)?.status).toBe("pending");

    // 6. Real operator sends native Reply in that same group -> answers the question.
    await claimHandler(
      {
        channel: "telegram",
        accountId: "tg-main",
        conversationId: GROUP_CHAT_ID,
        senderId: OWNER_USER_ID,
        isGroup: true,
        content: "Ship",
        metadata: { replyToMessageId: "tg-msg-group-1" },
      },
      { sessionKey: GROUP_SESSION_KEY },
    );
    expect(getOperatorRequest(requestId)).toMatchObject({ status: "answered", answer: "Ship" });
  });

  it("allows the real operator to press a choice button in a configured group", async () => {
    const { requestId } = await askOperator({
      question: "Continue rollout?",
      options: ["Continue", "Pause"],
      source: { kind: "agent", agentId: "ops" },
      channels: ["telegram"],
    });

    await dispatchPluginInteractiveHandler({
      channel: "telegram",
      data: `${OPERATOR_CHOICE_PREFIX}:${requestId}:0`,
      callbackId: "cb-group-owner",
      ctx: {
        accountId: "tg-main",
        callbackId: "cb-group-owner",
        conversationId: GROUP_CHAT_ID,
        senderId: OWNER_USER_ID,
        isGroup: true,
        isForum: false,
        auth: { isAuthorizedSender: true },
        callbackMessage: { messageId: 13, chatId: GROUP_CHAT_ID },
      },
      respond: makeTelegramRespond(),
    });
    expect(getOperatorRequest(requestId)).toMatchObject({ status: "answered", answer: "Continue" });
  });

  it("refuses answering a no-reply notice such as a share join-request bell via operator_answer", async () => {
    const { requestId } = await askOperator({
      question: "Jake asks to join Agreement.",
      source: { kind: "agent", agentId: "main" },
      channels: ["telegram"],
      expectReply: false,
    });
    recordOperatorRequestDelivery({
      requestId,
      channel: "telegram",
      accountId: "tg-main",
      conversationId: GROUP_CHAT_ID,
      messageId: "tg-msg-join-1",
      sessionKey: GROUP_SESSION_KEY,
    });

    const ownerTool = createOperatorAnswerTool(GROUP_SESSION_KEY, {
      cfg: OWNER_CFG,
      messageChannel: "telegram",
      accountId: "tg-main",
      senderId: OWNER_USER_ID,
      senderIsOwner: true,
      groupId: GROUP_CHAT_ID,
    });
    const res = await ownerTool.execute("c-join", { requestId, answer: "Approve" });
    expect(JSON.parse(res.content[0].text)).toMatchObject({ ok: false, error: "not_a_question" });
    expect(getOperatorRequest(requestId)?.status).toBe("pending");
  });

  it("refuses non-owner group/space members on Google Chat, Twitch, and Zalo even without GroupSubject/GroupChannel", async () => {
    const cases = [
      {
        channel: "googlechat",
        chatType: "channel" as const,
        conversationId: "spaces/AAAA1234",
        sessionKey: "agent:main:googlechat:channel:spaces/AAAA1234",
        ownerSenderId: "users/owner-gchat",
        memberSenderId: "users/member-gchat",
      },
      {
        channel: "twitch",
        chatType: "group" as const,
        conversationId: "twitch-room-42",
        sessionKey: "agent:main:twitch:group:twitch-room-42",
        ownerSenderId: "twitch-owner-1",
        memberSenderId: "twitch-member-2",
      },
      {
        channel: "zalo",
        chatType: "group" as const,
        conversationId: "zalo-group-99",
        sessionKey: "agent:main:zalo:group:zalo-group-99",
        ownerSenderId: "zalo-owner-1",
        memberSenderId: "zalo-member-2",
      },
    ];

    for (const c of cases) {
      const cfg = {
        commands: {
          ownerAllowFrom: [`${c.channel}:${c.ownerSenderId}`],
        },
      } as unknown as PlayerOneConfig;
      // Configure the group/space as a delivery target alongside the operator's own
      // user id on the operator card (extension plugins aren't loaded in this unit test,
      // and this also exercises the group-id spoofing guard against `{ to: conversationId }`).
      mocks.readOperatorChannelConfig.mockReturnValue({
        channels: {
          [c.channel]: [{ to: c.conversationId }, { user_id: c.ownerSenderId }],
        },
      });
      clearOperatorChannelAdapters();
      clearCoreInteractiveHandlersForTests();
      clearPluginInteractiveHandlers();
      installOperatorChannel(cfg);

      const { requestId } = await askOperator({
        question: `Approve ${c.channel} deploy?`,
        options: ["Ship", "Hold"],
        source: { kind: "agent", agentId: "ops", sessionKey: "agent:ops:aa:deploy" },
        channels: [c.channel],
      });
      recordOperatorRequestDelivery({
        requestId,
        channel: c.channel,
        conversationId: c.conversationId,
        messageId: `${c.channel}-msg-1`,
        sessionKey: c.sessionKey,
      });

      // 1. Mapped inbound without GroupSubject/GroupChannel must carry isGroup: true and refuse a member reply.
      const memberCanonical = deriveInboundMessageHookContext({
        Provider: c.channel,
        Surface: c.channel,
        OriginatingChannel: c.channel,
        OriginatingTo: c.conversationId,
        To: c.conversationId,
        From: c.memberSenderId,
        SenderId: c.memberSenderId,
        ChatType: c.chatType,
        Body: "Ship",
        RawBody: "Ship",
        BodyForCommands: "Ship",
        MessageSid: `${c.channel}-in-1`,
        ReplyToId: `${c.channel}-msg-1`,
      } as FinalizedMsgContext);
      expect(memberCanonical.isGroup).toBe(true);
      await claimHandler(toPluginInboundClaimEvent(memberCanonical), { sessionKey: c.sessionKey });
      expect(getOperatorRequest(requestId)?.status).toBe("pending");

      // 2. Even if a caller omits isGroup (isGroup: false), identity-everywhere + sessionKey still refuse a member.
      await claimHandler(
        {
          channel: c.channel,
          conversationId: c.conversationId,
          senderId: c.memberSenderId,
          isGroup: false,
          content: "Ship",
          metadata: { replyToMessageId: `${c.channel}-msg-1` },
        },
        { sessionKey: c.sessionKey },
      );
      expect(getOperatorRequest(requestId)?.status).toBe("pending");

      // 3. Even if a sender spoofs conversationId as senderId with isGroup: false, sessionKey group detection blocks it.
      await claimHandler(
        {
          channel: c.channel,
          conversationId: c.conversationId,
          senderId: c.conversationId,
          isGroup: false,
          content: "Ship",
          metadata: { replyToMessageId: `${c.channel}-msg-1` },
        },
        { sessionKey: c.sessionKey },
      );
      expect(getOperatorRequest(requestId)?.status).toBe("pending");

      // 4. Member choice and explain button values via inbound_claim are also ignored.
      await claimHandler(
        {
          channel: c.channel,
          conversationId: c.conversationId,
          senderId: c.memberSenderId,
          isGroup: false,
          content: `${OPERATOR_EXPLAIN_PREFIX}:${requestId}`,
        },
        { sessionKey: c.sessionKey },
      );
      expect(getOperatorRequest(requestId)?.explainRequestedAt).toBeUndefined();
      await claimHandler(
        {
          channel: c.channel,
          conversationId: c.conversationId,
          senderId: c.memberSenderId,
          isGroup: false,
          content: `${OPERATOR_CHOICE_PREFIX}:${requestId}:0`,
        },
        { sessionKey: c.sessionKey },
      );
      expect(getOperatorRequest(requestId)?.status).toBe("pending");

      // 5. Real owner identity in the same group/space settles the question.
      const ownerCanonical = deriveInboundMessageHookContext({
        Provider: c.channel,
        Surface: c.channel,
        OriginatingChannel: c.channel,
        OriginatingTo: c.conversationId,
        To: c.conversationId,
        From: c.ownerSenderId,
        SenderId: c.ownerSenderId,
        ChatType: c.chatType,
        Body: "Ship",
        RawBody: "Ship",
        BodyForCommands: "Ship",
        MessageSid: `${c.channel}-in-owner`,
        ReplyToId: `${c.channel}-msg-1`,
      } as FinalizedMsgContext);
      await claimHandler(toPluginInboundClaimEvent(ownerCanonical), { sessionKey: c.sessionKey });
      expect(getOperatorRequest(requestId)).toMatchObject({ status: "answered", answer: "Ship" });
    }
  });

  it("still allows the operator to answer from a DM whose configured target is a room or space id", async () => {
    const dmCases = [
      {
        channel: "matrix",
        conversationId: "!dmroom:example.org",
        senderId: "@op:example.org",
        sessionKey: "agent:main:matrix:direct:!dmroom:example.org",
      },
      {
        channel: "googlechat",
        conversationId: "spaces/DMoperator",
        senderId: "users/1001",
        sessionKey: "agent:main:googlechat:direct:spaces/DMoperator",
      },
    ];

    for (const c of dmCases) {
      mocks.readOperatorChannelConfig.mockReturnValue({
        channels: {
          [c.channel]: [{ to: c.conversationId }],
        },
      });
      clearOperatorChannelAdapters();
      clearCoreInteractiveHandlersForTests();
      clearPluginInteractiveHandlers();
      installOperatorChannel({} as PlayerOneConfig);

      const { requestId } = await askOperator({
        question: `Approve ${c.channel} DM action?`,
        options: ["Approve", "Reject"],
        source: { kind: "agent", agentId: "ops", sessionKey: "agent:ops:aa:dm" },
        channels: [c.channel],
      });
      recordOperatorRequestDelivery({
        requestId,
        channel: c.channel,
        conversationId: c.conversationId,
        messageId: `${c.channel}-dm-msg-1`,
        sessionKey: c.sessionKey,
      });

      const canonical = deriveInboundMessageHookContext({
        Provider: c.channel,
        Surface: c.channel,
        OriginatingChannel: c.channel,
        OriginatingTo: c.conversationId,
        To: c.conversationId,
        From: c.senderId,
        SenderId: c.senderId,
        ChatType: "direct",
        Body: "Approve",
        RawBody: "Approve",
        BodyForCommands: "Approve",
        MessageSid: `${c.channel}-dm-in-1`,
        ReplyToId: `${c.channel}-dm-msg-1`,
      } as FinalizedMsgContext);
      expect(canonical.isGroup).toBe(false);
      await claimHandler(toPluginInboundClaimEvent(canonical), { sessionKey: c.sessionKey });
      expect(getOperatorRequest(requestId)).toMatchObject({ status: "answered", answer: "Approve" });
    }
  });
});
