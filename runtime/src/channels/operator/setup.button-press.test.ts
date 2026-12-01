/**
 * End-to-end guard tests for the unified core button press seam (`opr`, `opx`,
 * `exa`) registered once in `setupOperatorChannel` and dispatched across
 * Telegram, Slack, and Discord via `dispatchPluginInteractiveHandler`.
 */
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readOperatorChannelConfig: vi.fn(),
  sendRuntimeChannelMessage: vi.fn(),
  emitProviderEvent: vi.fn(),
  answerExecApprovalChoice: vi.fn(async () => true),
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

vi.mock("../../infra/exec-approval-chat.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../infra/exec-approval-chat.js")>();
  return {
    ...actual,
    answerExecApprovalChoice: mocks.answerExecApprovalChoice,
  };
});

import { EXEC_APPROVAL_CHOICE_PREFIX } from "../../infra/exec-approval-chat.js";
import { clearNotificationChannelsForTests, registerMessagingNotificationChannels } from "../../notifications/index.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import {
  clearCoreInteractiveHandlersForTests,
  clearPluginInteractiveHandlers,
  dispatchPluginInteractiveHandler,
  hasCoreInteractiveHandler,
  hasPluginInteractiveHandler,
} from "../../plugins/interactive.js";
import { OPERATOR_CHOICE_PREFIX, OPERATOR_EXPLAIN_PREFIX } from "./choices.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  getOperatorRequest,
  respondToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "./registry.js";
import { setupOperatorChannel, stopOperatorTimeoutSweep } from "./setup.js";

let tmpDir: string;
let logger: {
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  debug: ReturnType<typeof vi.fn>;
};

function installOperatorChannel(): void {
  setupOperatorChannel({
    id: "operator-channel",
    name: "operator-channel",
    source: "test",
    logger,
    on: vi.fn(),
  } as never);
}

function makeTelegramRespond(acknowledge = vi.fn(async (_params?: { text?: string }) => {})) {
  return {
    reply: vi.fn(async () => {}),
    editMessage: vi.fn(async () => {}),
    editButtons: vi.fn(async () => {}),
    clearButtons: vi.fn(async () => {}),
    deleteMessage: vi.fn(async () => {}),
    acknowledge,
  };
}

function makeSlackRespond(overrides?: {
  reply?: (params: { text: string; responseType?: "ephemeral" | "in_channel" }) => Promise<void>;
  editMessage?: (params: { text?: string; blocks?: unknown[] }) => Promise<void>;
}) {
  return {
    acknowledge: vi.fn(async () => {}),
    reply: overrides?.reply ?? vi.fn(async () => {}),
    followUp: vi.fn(async () => {}),
    editMessage: overrides?.editMessage ?? vi.fn(async () => {}),
  };
}

function makeDiscordRespond(overrides?: {
  followUp?: (params: { text: string; ephemeral?: boolean }) => Promise<void>;
  clearComponents?: (params?: { text?: string }) => Promise<void>;
}) {
  return {
    acknowledge: vi.fn(async () => {}),
    reply: vi.fn(async () => {}),
    followUp: overrides?.followUp ?? vi.fn(async () => {}),
    editMessage: vi.fn(async () => {}),
    clearComponents: overrides?.clearComponents ?? vi.fn(async () => {}),
  };
}

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "operator-press-"));
  setOrchestrationDbPathForTests(nodePath.join(tmpDir, "test.db"));
  for (const fn of Object.values(mocks)) {
    fn.mockReset();
  }
  mocks.answerExecApprovalChoice.mockResolvedValue(true);
  mocks.emitProviderEvent.mockResolvedValue({ matchedFlowNames: [] });
  mocks.readOperatorChannelConfig.mockReturnValue({
    channels: {
      telegram: [{ chat_id: "1001", account: "tg-main" }],
      slack: [{ user_id: "U_OP", account: "sl-main" }],
      discord: [{ user_id: "9001", account: "dc-main" }],
    },
  });
  mocks.sendRuntimeChannelMessage.mockImplementation(async (_api: unknown, params: Record<string, unknown>) => ({
    ok: true,
    channel: params.channel,
    to: params.to,
    accountId: params.accountId ?? null,
    conversationId: params.to,
    messageId: `msg-${String(params.channel)}`,
  }));
  logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
  clearCoreInteractiveHandlersForTests();
  clearPluginInteractiveHandlers();
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  stopOperatorTimeoutSweep();
  registerMessagingNotificationChannels({
    getConfig: () => ({}) as never,
    listPlugins: () => [
      {
        id: "discord",
        meta: { id: "discord", label: "Discord" },
        capabilities: { chatTypes: ["direct", "channel"], reply: true },
        config: { listAccountIds: () => ["dc-main"], resolveAccount: () => ({}) },
        outbound: { deliveryMode: "direct", sendText: async () => ({ channel: "discord", messageId: "m" }) },
        messaging: {
          resolveNotificationTarget: (target: Record<string, string>) => {
            if (target.chat_id) {
              return target.chat_id;
            }
            const userId = target.user_id?.trim();
            if (userId) {
              return /^\d+$/.test(userId) ? `user:${userId}` : userId;
            }
            return undefined;
          },
        },
      } as never,
    ],
    send: async (params) => ({
      ok: true,
      accountId: params.accountId,
      conversationId: params.to,
      messageId: `msg-${params.channel}`,
    }),
  });
  installOperatorChannel();
});

afterEach(() => {
  stopOperatorTimeoutSweep();
  stopOperatorDeadlineTimer();
  clearNotificationChannelsForTests();
  clearCoreInteractiveHandlersForTests();
  clearPluginInteractiveHandlers();
  closeOrchestrationDb();
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("operator channel unified button press seam", () => {
  it("registers opr, opx, and exa once for interactive-dispatch channels and not non-dispatch channels", () => {
    for (const channel of ["telegram", "slack", "discord"]) {
      expect(hasCoreInteractiveHandler(channel, `${OPERATOR_CHOICE_PREFIX}:req-1:0`)).toBe(true);
      expect(hasCoreInteractiveHandler(channel, `${OPERATOR_EXPLAIN_PREFIX}:req-1`)).toBe(true);
      expect(hasCoreInteractiveHandler(channel, `${EXEC_APPROVAL_CHOICE_PREFIX}:app-1:allow-once`)).toBe(true);
      expect(hasPluginInteractiveHandler(channel, `${OPERATOR_CHOICE_PREFIX}:req-1:0`)).toBe(true);
    }
    for (const channel of ["whatsapp", "signal", "email"]) {
      expect(hasCoreInteractiveHandler(channel, `${OPERATOR_CHOICE_PREFIX}:req-1:0`)).toBe(false);
      expect(hasPluginInteractiveHandler(channel, `${OPERATOR_CHOICE_PREFIX}:req-1:0`)).toBe(false);
    }
  });

  it("answers a pending question from configured Telegram, Slack DM, and Discord DM presses", async () => {
    // Telegram
    const tgReq = await askOperator({
      question: "Deploy to staging?",
      options: ["Ship", "Hold"],
      source: { kind: "agent", agentId: "ops" },
      channels: ["telegram"],
    });
    const tgAck = vi.fn(async () => {});
    await expect(
      dispatchPluginInteractiveHandler({
        channel: "telegram",
        data: `${OPERATOR_CHOICE_PREFIX}:${tgReq.requestId}:0`,
        callbackId: "cb-tg-1",
        ctx: {
          accountId: "tg-main",
          callbackId: "cb-tg-1",
          conversationId: "1001",
          senderId: "1001",
          isGroup: false,
          isForum: false,
          auth: { isAuthorizedSender: true },
          callbackMessage: { messageId: 11, chatId: "1001" },
        },
        respond: makeTelegramRespond(tgAck),
      }),
    ).resolves.toEqual({ matched: true, handled: true, duplicate: false });
    expect(getOperatorRequest(tgReq.requestId)).toMatchObject({ status: "answered", answer: "Ship" });
    expect(tgAck).not.toHaveBeenCalled();

    // Slack DM (`D...` maps to `senderId` = `U_OP`, settles message with `blocks: []`)
    const slReq = await askOperator({
      question: "Rotate key?",
      options: ["Yes", "No"],
      source: { kind: "agent", agentId: "ops" },
      channels: ["slack"],
    });
    const slRespond = makeSlackRespond();
    await expect(
      dispatchPluginInteractiveHandler({
        channel: "slack",
        data: `${OPERATOR_CHOICE_PREFIX}:${slReq.requestId}:1`,
        interactionId: "ix-sl-1",
        ctx: {
          accountId: "sl-main",
          interactionId: "ix-sl-1",
          conversationId: "D_DM_1",
          senderId: "U_OP",
          auth: { isAuthorizedSender: true },
          interaction: { kind: "button", actionId: OPERATOR_CHOICE_PREFIX },
        },
        respond: slRespond,
      }),
    ).resolves.toEqual({ matched: true, handled: true, duplicate: false });
    expect(getOperatorRequest(slReq.requestId)).toMatchObject({ status: "answered", answer: "No" });
    expect(slRespond.reply).not.toHaveBeenCalled();
    expect(slRespond.editMessage).toHaveBeenCalledWith(expect.objectContaining({ blocks: [] }));

    // Discord DM (`user:9001` settles via `clearComponents`)
    const dcReq = await askOperator({
      question: "Run migration?",
      options: ["Now", "Later"],
      source: { kind: "agent", agentId: "ops" },
      channels: ["discord"],
    });
    const dcRespond = makeDiscordRespond();
    await expect(
      dispatchPluginInteractiveHandler({
        channel: "discord",
        data: `${OPERATOR_CHOICE_PREFIX}:${dcReq.requestId}:0`,
        interactionId: "ix-dc-1",
        ctx: {
          accountId: "dc-main",
          interactionId: "ix-dc-1",
          conversationId: "user:9001",
          senderId: "9001",
          auth: { isAuthorizedSender: true },
          interaction: { kind: "button", messageId: "dm-1" },
        },
        respond: dcRespond,
      }),
    ).resolves.toEqual({ matched: true, handled: true, duplicate: false });
    expect(getOperatorRequest(dcReq.requestId)).toMatchObject({ status: "answered", answer: "Now" });
    expect(dcRespond.followUp).not.toHaveBeenCalled();
    expect(dcRespond.clearComponents).toHaveBeenCalledWith(expect.objectContaining({ text: expect.any(String) }));
  });

  it("ignores presses from unconfigured conversations, public Slack channels, and Discord guild channels", async () => {
    const { requestId } = await askOperator({
      question: "Approve transfer?",
      options: ["Approve", "Reject"],
      source: { kind: "agent", agentId: "ops" },
      channels: ["telegram", "slack", "discord"],
    });

    // Wrong Telegram chat
    const tgAck = vi.fn(async () => {});
    await dispatchPluginInteractiveHandler({
      channel: "telegram",
      data: `${OPERATOR_CHOICE_PREFIX}:${requestId}:0`,
      callbackId: "cb-stranger",
      ctx: {
        accountId: "tg-main",
        callbackId: "cb-stranger",
        conversationId: "9999",
        senderId: "9999",
        isGroup: false,
        isForum: false,
        auth: { isAuthorizedSender: true },
        callbackMessage: { messageId: 1, chatId: "9999" },
      },
      respond: makeTelegramRespond(tgAck),
    });

    // Slack public channel `C...` EVEN WHEN pressed by the operator `U_OP`
    const slRespond = makeSlackRespond();
    await dispatchPluginInteractiveHandler({
      channel: "slack",
      data: `${OPERATOR_CHOICE_PREFIX}:${requestId}:0`,
      interactionId: "ix-sl-pub",
      ctx: {
        accountId: "sl-main",
        interactionId: "ix-sl-pub",
        conversationId: "C_PUBLIC",
        senderId: "U_OP",
        auth: { isAuthorizedSender: true },
        interaction: { kind: "button", actionId: OPERATOR_CHOICE_PREFIX },
      },
      respond: slRespond,
    });

    // Discord guild channel `channel:...` EVEN WHEN pressed by operator `9001`
    const dcRespond = makeDiscordRespond();
    await dispatchPluginInteractiveHandler({
      channel: "discord",
      data: `${OPERATOR_CHOICE_PREFIX}:${requestId}:0`,
      interactionId: "ix-dc-guild",
      ctx: {
        accountId: "dc-main",
        interactionId: "ix-dc-guild",
        conversationId: "channel:5555",
        senderId: "9001",
        auth: { isAuthorizedSender: true },
        interaction: { kind: "button", messageId: "m-guild" },
      },
      respond: dcRespond,
    });

    // Wrong account on configured conversation
    await dispatchPluginInteractiveHandler({
      channel: "telegram",
      data: `${OPERATOR_CHOICE_PREFIX}:${requestId}:0`,
      callbackId: "cb-wrong-acct",
      ctx: {
        accountId: "tg-other",
        callbackId: "cb-wrong-acct",
        conversationId: "1001",
        senderId: "1001",
        isGroup: false,
        isForum: false,
        auth: { isAuthorizedSender: true },
        callbackMessage: { messageId: 2, chatId: "1001" },
      },
      respond: makeTelegramRespond(tgAck),
    });

    // Telegram group press EVEN WHEN pressed by the operator `1001`
    await dispatchPluginInteractiveHandler({
      channel: "telegram",
      data: `${OPERATOR_CHOICE_PREFIX}:${requestId}:0`,
      callbackId: "cb-tg-group",
      ctx: {
        accountId: "tg-main",
        callbackId: "cb-tg-group",
        conversationId: "-100999",
        senderId: "1001",
        isGroup: true,
        isForum: false,
        auth: { isAuthorizedSender: true },
        callbackMessage: { messageId: 3, chatId: "-100999" },
      },
      respond: makeTelegramRespond(tgAck),
    });

    expect(getOperatorRequest(requestId)?.status).toBe("pending");
    expect(tgAck).not.toHaveBeenCalled();
    expect(slRespond.reply).not.toHaveBeenCalled();
    expect(slRespond.editMessage).not.toHaveBeenCalled();
    expect(dcRespond.followUp).not.toHaveBeenCalled();
    expect(dcRespond.clearComponents).not.toHaveBeenCalled();
  });

  it("ignores out-of-range choice indices without answering or notifying", async () => {
    const { requestId } = await askOperator({
      question: "Pick one",
      options: ["A", "B"],
      source: { kind: "agent", agentId: "ops" },
      channels: ["slack"],
    });
    const slRespond = makeSlackRespond();
    await dispatchPluginInteractiveHandler({
      channel: "slack",
      data: `${OPERATOR_CHOICE_PREFIX}:${requestId}:9`,
      interactionId: "ix-oob",
      ctx: {
        accountId: "sl-main",
        interactionId: "ix-oob",
        conversationId: "D_DM_1",
        senderId: "U_OP",
        auth: { isAuthorizedSender: true },
        interaction: { kind: "button", actionId: OPERATOR_CHOICE_PREFIX },
      },
      respond: slRespond,
    });

    expect(getOperatorRequest(requestId)?.status).toBe("pending");
    expect(slRespond.reply).not.toHaveBeenCalled();
    expect(slRespond.editMessage).not.toHaveBeenCalled();
  });

  it("notifies the presser alone and settles stale buttons when pressing a closed question", async () => {
    const { requestId } = await askOperator({
      question: "Reboot host?",
      options: ["Yes", "No"],
      source: { kind: "agent", agentId: "ops" },
      channels: ["telegram", "slack", "discord"],
    });
    await respondToOperatorRequest({ requestId, answer: "Yes", via: "in-app" });

    // Telegram closed press -> callback acknowledge notice (bounded), original answer preserved
    const tgAck = vi.fn(async () => {});
    await dispatchPluginInteractiveHandler({
      channel: "telegram",
      data: `${OPERATOR_CHOICE_PREFIX}:${requestId}:1`,
      callbackId: "cb-closed-tg",
      ctx: {
        accountId: "tg-main",
        callbackId: "cb-closed-tg",
        conversationId: "1001",
        senderId: "1001",
        isGroup: false,
        isForum: false,
        auth: { isAuthorizedSender: true },
        callbackMessage: { messageId: 12, chatId: "1001" },
      },
      respond: makeTelegramRespond(tgAck),
    });
    expect(tgAck).toHaveBeenCalledWith({ text: expect.stringContaining("Yes") });

    // Slack closed press -> ephemeral reply + clears blocks
    const slRespond = makeSlackRespond();
    await dispatchPluginInteractiveHandler({
      channel: "slack",
      data: `${OPERATOR_CHOICE_PREFIX}:${requestId}:1`,
      interactionId: "ix-closed-sl",
      ctx: {
        accountId: "sl-main",
        interactionId: "ix-closed-sl",
        conversationId: "D_DM_1",
        senderId: "U_OP",
        auth: { isAuthorizedSender: true },
        interaction: { kind: "button", actionId: OPERATOR_CHOICE_PREFIX },
      },
      respond: slRespond,
    });
    expect(slRespond.reply).toHaveBeenCalledWith({
      text: expect.stringContaining("Yes"),
      responseType: "ephemeral",
    });
    expect(slRespond.editMessage).toHaveBeenCalledWith(expect.objectContaining({ blocks: [] }));

    // Discord closed explain press -> ephemeral follow-up + clears components
    const dcRespond = makeDiscordRespond();
    await dispatchPluginInteractiveHandler({
      channel: "discord",
      data: `${OPERATOR_EXPLAIN_PREFIX}:${requestId}`,
      interactionId: "ix-closed-dc-opx",
      ctx: {
        accountId: "dc-main",
        interactionId: "ix-closed-dc-opx",
        conversationId: "user:9001",
        senderId: "9001",
        auth: { isAuthorizedSender: true },
        interaction: { kind: "button", messageId: "m-dc-closed" },
      },
      respond: dcRespond,
    });
    expect(dcRespond.followUp).toHaveBeenCalledWith({
      text: expect.stringContaining("Yes"),
      ephemeral: true,
    });
    expect(dcRespond.clearComponents).toHaveBeenCalledWith(expect.objectContaining({ text: expect.any(String) }));

    // Original answer was never overwritten.
    expect(getOperatorRequest(requestId)).toMatchObject({ status: "answered", answer: "Yes" });
  });

  it("ignores explain presses from unconfigured conversations", async () => {
    const { requestId } = await askOperator({
      question: "Reboot host?",
      options: ["Yes", "No"],
      source: { kind: "agent", agentId: "ops" },
      channels: ["discord"],
    });
    await respondToOperatorRequest({ requestId, answer: "Yes", via: "in-app" });

    const dcRespond = makeDiscordRespond();
    await dispatchPluginInteractiveHandler({
      channel: "discord",
      data: `${OPERATOR_EXPLAIN_PREFIX}:${requestId}`,
      interactionId: "ix-opx-stranger",
      ctx: {
        accountId: "dc-main",
        interactionId: "ix-opx-stranger",
        conversationId: "channel:5555",
        senderId: "9001",
        auth: { isAuthorizedSender: true },
        interaction: { kind: "button", messageId: "m-stranger" },
      },
      respond: dcRespond,
    });
    expect(dcRespond.followUp).not.toHaveBeenCalled();
    expect(dcRespond.clearComponents).not.toHaveBeenCalled();
  });

  it("forwards normalized DM vs group metadata and press callbacks to exec approval handler", async () => {
    // Slack public channel -> isGroup: true, conversationId stays C_PUB
    await dispatchPluginInteractiveHandler({
      channel: "slack",
      data: `${EXEC_APPROVAL_CHOICE_PREFIX}:app-1:allow-once`,
      interactionId: "ix-exa-sl-pub",
      ctx: {
        accountId: "sl-main",
        interactionId: "ix-exa-sl-pub",
        conversationId: "C_PUB",
        senderId: "U_OP",
        auth: { isAuthorizedSender: true },
        interaction: { kind: "button", actionId: EXEC_APPROVAL_CHOICE_PREFIX },
      },
      respond: makeSlackRespond(),
    });
    expect(mocks.answerExecApprovalChoice).toHaveBeenLastCalledWith(
      expect.objectContaining({
        channel: "slack",
        conversationId: "C_PUB",
        senderId: "U_OP",
        isGroup: true,
        answerPress: expect.any(Function),
        settlePress: expect.any(Function),
      }),
    );

    // Discord DM -> isGroup: false, conversationId user:9001
    await dispatchPluginInteractiveHandler({
      channel: "discord",
      data: `${EXEC_APPROVAL_CHOICE_PREFIX}:app-2:deny`,
      interactionId: "ix-exa-dc-dm",
      ctx: {
        accountId: "dc-main",
        interactionId: "ix-exa-dc-dm",
        conversationId: "user:9001",
        senderId: "9001",
        auth: { isAuthorizedSender: true },
        interaction: { kind: "button", messageId: "m-exa" },
      },
      respond: makeDiscordRespond(),
    });
    expect(mocks.answerExecApprovalChoice).toHaveBeenLastCalledWith(
      expect.objectContaining({
        channel: "discord",
        conversationId: "user:9001",
        senderId: "9001",
        isGroup: false,
        answerPress: expect.any(Function),
        settlePress: expect.any(Function),
      }),
    );

    // Telegram group -> isGroup: true, conversationId stays group id `-100999`
    await dispatchPluginInteractiveHandler({
      channel: "telegram",
      data: `${EXEC_APPROVAL_CHOICE_PREFIX}:app-3:allow-once`,
      callbackId: "cb-exa-tg-group",
      ctx: {
        accountId: "tg-main",
        callbackId: "cb-exa-tg-group",
        conversationId: "-100999",
        senderId: "1001",
        isGroup: true,
        isForum: false,
        auth: { isAuthorizedSender: true },
        callbackMessage: { messageId: 9, chatId: "-100999" },
      },
      respond: makeTelegramRespond(),
    });
    expect(mocks.answerExecApprovalChoice).toHaveBeenLastCalledWith(
      expect.objectContaining({
        channel: "telegram",
        conversationId: "-100999",
        senderId: "1001",
        isGroup: true,
        answerPress: expect.any(Function),
      }),
    );
  });

  it("logs and still settles when channel feedback API rejects", async () => {
    const { requestId } = await askOperator({
      question: "Continue?",
      options: ["Yes", "No"],
      source: { kind: "agent", agentId: "ops" },
      channels: ["slack"],
    });
    await respondToOperatorRequest({ requestId, answer: "Yes", via: "in-app" });

    const reply = vi.fn(async () => {
      throw new Error("slack rate limited");
    });
    const editMessage = vi.fn(async () => {});
    await expect(
      dispatchPluginInteractiveHandler({
        channel: "slack",
        data: `${OPERATOR_CHOICE_PREFIX}:${requestId}:1`,
        interactionId: "ix-sl-err",
        ctx: {
          accountId: "sl-main",
          interactionId: "ix-sl-err",
          conversationId: "D_DM_1",
          senderId: "U_OP",
          auth: { isAuthorizedSender: true },
          interaction: { kind: "button", actionId: OPERATOR_CHOICE_PREFIX },
        },
        respond: makeSlackRespond({ reply, editMessage }),
      }),
    ).resolves.toEqual({ matched: true, handled: true, duplicate: false });

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("could not answer a slack press"));
    expect(editMessage).toHaveBeenCalledWith(expect.objectContaining({ blocks: [] }));
  });
});
