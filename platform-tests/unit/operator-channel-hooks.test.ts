/**
 * Characterisation pins for the two hooks the operator channel installs
 * (plugin-migration chunk 16, sections C1 and C2 of the chunk's TESTS.md).
 *
 * `inbound_claim` is the load-bearing one and it is deliberately an OBSERVER:
 * it records the operator's reply against the waiting request and then returns
 * `handled: false` so the channel agent sees the same message and carries on
 * the conversation. Only an active flow's conversation lock claims the turn.
 * Getting that backwards is silent in both directions -- claim everything and
 * the agent goes mute on every reply; claim nothing and the flow's partner
 * gets two answers.
 *
 * `message_received` exists only as the flow-bridge safety net, and the
 * messageId dedupe between the two hooks is what stops one inbound firing every
 * matched flow twice.
 *
 * Written against the plugin implementation, and repointed when the registrar
 * became `runtime/src/channels/operator/setup.ts` in chunk 16's closing
 * series. `plugin/index.ts` still calls it through the seam.
 */

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  emitProviderEvent: vi.fn(),
  readOperatorChannelConfig: vi.fn(),
  writeOperatorChannelConfig: vi.fn(),
  sendRuntimeChannelMessage: vi.fn(),
  isConversationLocked: vi.fn(),
  projectIdForOperatorRequest: vi.fn(),
}));

// The doubles name the modules the code under test actually imports. The
// eleven handlers are runtime modules now and reach the store, the project
// lookup, the outbound send and the conversation locks DIRECTLY; a `vi.mock`
// of `player-one/plugin-sdk/player-one-operator-channel` would be inert against them and
// the real store would read this machine's operator.json. Mocking the runtime
// modules covers the plugin registrar too, because the seam re-exports them.
vi.mock("../../runtime/src/flowdown/runtime/provider-events.js", () => ({
  emitProviderEvent: mocks.emitProviderEvent,
}));

vi.mock("../../runtime/src/channels/operator/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readOperatorChannelConfig: mocks.readOperatorChannelConfig,
  writeOperatorChannelConfig: mocks.writeOperatorChannelConfig,
  resolveOperatorChannelConfigPaths: () => ({ canonical: "", legacy: "" }),
}));

vi.mock("../../runtime/src/projects/notification-projects.js", () => ({
  isInstallationWideSource: () => false,
  projectIdForOperatorRequest: mocks.projectIdForOperatorRequest,
  projectIdForJobNotification: vi.fn(),
  projectIdsForJobNotifications: vi.fn(),
}));

// importOriginal: these two modules carry more than the one function each case
// replaces, and the seam re-exports the rest of them.
vi.mock("../../runtime/src/channels/runtime-channel-send.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendRuntimeChannelMessage: mocks.sendRuntimeChannelMessage,
}));

vi.mock("../../runtime/src/channels/flow-conversation-locks.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isConversationLocked: mocks.isConversationLocked,
}));

import type { OperatorChannelReturnAdapter } from "../../runtime/src/channels/operator/adapters/contract.js";
import {
  askOperator,
  cancelOperatorRequest,
  clearOperatorChannelAdapters,
  getOperatorRequest,
  notifyOperator,
  OPERATOR_REPLY_MARK,
  registerOperatorChannelAdapter,
  respondToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  timeoutPastDeadline,
} from "../../runtime/src/channels/operator/registry.js";
import {
  installOperatorChatBridge,
  type OperatorChatBridge,
} from "../../runtime/src/channels/operator/request-entries.js";
import { setupOperatorChannel } from "../../runtime/src/channels/operator/setup.js";
import {
  __testing as execApprovalChatTesting,
  configureExecApprovalChat,
  presentExecApprovalInChat,
} from "../../runtime/src/infra/exec-approval-chat.js";
import {
  clearNotificationChannelsForTests,
  registerMessagingNotificationChannels,
} from "../../runtime/src/notifications/index.js";
import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  clearCoreInteractiveHandlersForTests,
  dispatchPluginInteractiveHandler,
  hasPluginInteractiveHandler,
} from "../../runtime/src/plugins/interactive.js";
import { type CardChannelPress, installCardPressAnswerer } from "../../runtime/src/ui-cards/channels/press-entry.js";

type HookEntry = { handler: (event: unknown, ctx?: unknown) => unknown; opts?: { priority?: number } };

let tmpDb: string;
let hooks: Record<string, HookEntry>;
let logger: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };

/**
 * Unique per call: `recentBridgedMessageIds` is module state with a five
 * minute TTL, so a shared id would make one case's dedupe another's failure.
 */
let messageIdSeq = 0;
function freshMessageId(): string {
  messageIdSeq += 1;
  return `msg-${process.pid}-${Date.now()}-${messageIdSeq}`;
}

function install(): Record<string, HookEntry> {
  const registered: Record<string, HookEntry> = {};
  logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  setupOperatorChannel({
    id: "team-orchestration",
    name: "Job Orchestration",
    source: "/plugins/team-orchestration",
    rootDir: "/plugins/team-orchestration",
    registerGatewayMethod: vi.fn(),
    on: (name: string, handler: HookEntry["handler"], opts?: HookEntry["opts"]) => {
      registered[name] = { handler, opts };
    },
    logger,
  } as never);
  return registered;
}

async function inbound(event: Record<string, unknown>): Promise<{ handled: boolean }> {
  return (await hooks.inbound_claim.handler(event)) as { handled: boolean };
}

function matchingAdapter(
  channel: string,
  result: { matched: true; requestId: string; answer: string; senderRef?: string } | { matched: false },
  opts: { enabled?: boolean } = {},
): OperatorChannelReturnAdapter & { onInbound: ReturnType<typeof vi.fn> } {
  const onInbound = vi.fn().mockResolvedValue(result);
  return { id: channel, enabled: () => opts.enabled !== false, onInbound } as never;
}

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "operator-hooks-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.readOperatorChannelConfig.mockReturnValue({});
  // Echo the caller's channel and address rather than a fixed pair, and always
  // report a messageId: the delivery row that native-Reply and sole-pending
  // correlation both join against is written from THIS result, so a fixed
  // conversationId would make the ad-hoc adapter case below pass or fail for a
  // reason that has nothing to do with the adapter.
  mocks.sendRuntimeChannelMessage.mockImplementation(
    async (_api: unknown, params: { channel: string; to: string }) => ({
      ok: true,
      channel: params.channel,
      to: params.to,
      accountId: null,
      conversationId: params.to,
      messageId: `m-${params.channel}-${params.to}`,
    }),
  );
  mocks.isConversationLocked.mockReturnValue(null);
  mocks.projectIdForOperatorRequest.mockReturnValue(undefined);
  mocks.emitProviderEvent.mockResolvedValue({ matchedFlowNames: [] });
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
  registerMessagingNotificationChannels({
    getConfig: () => ({}) as never,
    listPlugins: () => [
      {
        id: "discord",
        meta: { id: "discord", label: "Discord" },
        capabilities: { chatTypes: ["direct", "channel"], reply: true },
        config: { listAccountIds: () => ["default"], resolveAccount: () => ({}) },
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
    send: async (params) =>
      (await mocks.sendRuntimeChannelMessage(null, params)) as {
        ok: true;
        messageId?: string;
        accountId?: string;
        conversationId?: string;
        sessionKey?: string;
      },
  });
  hooks = install();
});

afterEach(() => {
  clearNotificationChannelsForTests();
  closeDb();
  setDbPathForTests(null);
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  clearOperatorChannelAdapters();
  clearCoreInteractiveHandlersForTests();
  try {
    nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

describe("a card's button pressed on a channel whose presses arrive as an inbound (ui-cards slice 6)", () => {
  it("hands the press to the cards runtime and claims it; anything else goes on", async () => {
    const presses: CardChannelPress[] = [];
    const uninstall = installCardPressAnswerer(async (press) => {
      presses.push(press);
      return { kind: "answered", uiId: press.choice.uiId, label: "Confirm" };
    });
    try {
      const pressed = await inbound({
        channel: "msteams",
        content: "crd:ui_abcdefghijklmnopqrst:3:1",
        accountId: "default",
        conversationId: "19:chat",
        senderId: "aad-operator",
        messageId: "m-press-1",
        isGroup: false,
      });
      expect(pressed).toEqual({ handled: true });
      expect(presses).toEqual([
        {
          channel: "msteams",
          accountId: "default",
          conversationId: "19:chat",
          senderId: "aad-operator",
          isGroup: false,
          pressId: "m-press-1",
          choice: { uiId: "ui_abcdefghijklmnopqrst", revision: 3, index: 1 },
        },
      ]);
      // A sender the channel could not verify answers no card.
      const unverified = await inbound({
        channel: "email",
        content: "crd:ui_abcdefghijklmnopqrst:3:1",
        conversationId: "ops@example.com",
        senderId: "ops@example.com",
        messageId: "m-press-2",
        senderIdentityUnverified: true,
      });
      expect(unverified).toEqual({ handled: false });
      // Control: ordinary words are not a card press and go on to the conversation.
      expect(
        await inbound({
          channel: "msteams",
          content: "yes please",
          conversationId: "19:chat",
          senderId: "aad-operator",
          messageId: "m-3",
        }),
      ).toEqual({ handled: false });
      expect(presses).toHaveLength(1);
    } finally {
      uninstall();
    }
  });
});

describe("the hooks the operator channel installs (C1, C2)", () => {
  it("registers exactly three hooks: inbound_claim and message_received at priority 100, and session_end", () => {
    expect(Object.keys(hooks)).toEqual(["inbound_claim", "message_received", "session_end"]);
    expect(hooks.inbound_claim.opts).toEqual({ priority: 100 });
    expect(hooks.message_received.opts).toEqual({ priority: 100 });
    expect(hooks.session_end.opts).toBeUndefined();
  });

  it("takes the question and approval buttons' presses on Telegram, Slack and Discord, and only those", () => {
    for (const channel of ["telegram", "slack", "discord"]) {
      expect(hasPluginInteractiveHandler(channel, "opr:op_abc_123:0")).toBe(true);
      expect(hasPluginInteractiveHandler(channel, "exa:allow-once:3f9c2a1e")).toBe(true);
      expect(hasPluginInteractiveHandler(channel, "triage_yes")).toBe(false);
    }
    // A card's buttons (private-repo/1p/plans/ui-cards/ slice 6): Telegram first.
    expect(hasPluginInteractiveHandler("telegram", "crd:ui_abcdefghijklmnopqrst:1:0")).toBe(true);
    expect(hasPluginInteractiveHandler("slack", "crd:ui_abcdefghijklmnopqrst:1:0")).toBe(false);
    expect(hasPluginInteractiveHandler("whatsapp", "opr:op_abc_123:0")).toBe(false);
  });
});

describe("inbound_claim: the operator-reply observer (C1)", () => {
  it("declines an event with no channel, without asking any adapter", async () => {
    const adapter = matchingAdapter("telegram", { matched: false });
    registerOperatorChannelAdapter(adapter);

    expect(await inbound({ content: "hi" })).toEqual({ handled: false });
    expect(adapter.onInbound).not.toHaveBeenCalled();
    expect(mocks.emitProviderEvent).not.toHaveBeenCalled();
  });

  it("records a matched reply against the request and STILL leaves the turn unclaimed", async () => {
    const { requestId } = await askOperator({
      question: "ship it?",
      source: { kind: "agent", agentId: "a" },
    });
    registerOperatorChannelAdapter(
      matchingAdapter("telegram", { matched: true, requestId, answer: "yes", senderRef: "op-1" }),
    );

    const result = await inbound({
      channel: "telegram",
      content: "yes",
      conversationId: "c-1",
      senderId: "s-1",
      messageId: freshMessageId(),
    });

    expect(result).toEqual({ handled: false });
    expect(getOperatorRequest(requestId)).toMatchObject({
      status: "answered",
      answer: "yes",
      answeredVia: "telegram",
      // senderRef wins over the event's own senderId.
      answeredFrom: { conversationId: "c-1", senderId: "op-1" },
    });
    expect(logger.info).toHaveBeenCalledWith(
      `[operator-channel] observed reply for request=${requestId}; continuing normal telegram conversation`,
    );
  });

  it("falls back to the event's senderId when the adapter names none", async () => {
    const { requestId } = await askOperator({
      question: "ship it?",
      source: { kind: "agent", agentId: "a" },
    });
    registerOperatorChannelAdapter(matchingAdapter("telegram", { matched: true, requestId, answer: "yes" }));

    await inbound({
      channel: "telegram",
      content: "yes",
      conversationId: "c-1",
      senderId: "s-1",
      messageId: freshMessageId(),
    });
    expect(getOperatorRequest(requestId)?.answeredFrom).toEqual({
      conversationId: "c-1",
      senderId: "s-1",
    });
  });

  it("hands the adapter the normalised event including the quoted message id", async () => {
    const adapter = matchingAdapter("telegram", { matched: false });
    registerOperatorChannelAdapter(adapter);
    const messageId = freshMessageId();

    await inbound({
      channel: "telegram",
      content: "hello",
      accountId: "acct-1",
      conversationId: "c-1",
      senderId: "s-1",
      messageId,
      isGroup: true,
      metadata: { replyToMessageId: "quoted-1" },
    });

    expect(adapter.onInbound).toHaveBeenCalledTimes(1);
    expect(adapter.onInbound.mock.calls[0][0]).toMatchObject({
      channel: "telegram",
      content: "hello",
      accountId: "acct-1",
      conversationId: "c-1",
      senderId: "s-1",
      messageId,
      replyToMessageId: "quoted-1",
      isGroup: true,
    });
  });

  it("drops non-string event fields rather than passing them through", async () => {
    const adapter = matchingAdapter("telegram", { matched: false });
    registerOperatorChannelAdapter(adapter);

    await inbound({
      channel: "telegram",
      content: 42,
      accountId: 7,
      conversationId: null,
      senderId: undefined,
      messageId: freshMessageId(),
      metadata: { replyToMessageId: 9 },
    });

    expect(adapter.onInbound.mock.calls[0][0]).toMatchObject({
      content: "",
      accountId: undefined,
      conversationId: undefined,
      senderId: undefined,
      replyToMessageId: undefined,
      isGroup: false,
    });
  });

  it("does not ask a disabled adapter", async () => {
    const adapter = matchingAdapter("telegram", { matched: false }, { enabled: false });
    registerOperatorChannelAdapter(adapter);

    await inbound({ channel: "telegram", content: "hi", messageId: freshMessageId() });
    expect(adapter.onInbound).not.toHaveBeenCalled();

    // Control: the identical adapter, enabled, IS asked -- so the zero above is
    // the `enabled()` gate and not a fixture that never wires the adapter.
    clearOperatorChannelAdapters();
    const live = matchingAdapter("telegram", { matched: false });
    registerOperatorChannelAdapter(live);
    await inbound({ channel: "telegram", content: "hi", messageId: freshMessageId() });
    expect(live.onInbound).toHaveBeenCalledTimes(1);
  });

  it("builds an ad-hoc conversation adapter for a channel with none registered", async () => {
    // No adapter for whatsapp: the ad-hoc one consults the operator config, and
    // an unconfigured conversation is left as ordinary chat.
    mocks.readOperatorChannelConfig.mockReturnValue({
      channels: { whatsapp: [{ jid: "441234@c.us" }] },
    });
    const fresh = install();
    const { requestId } = await askOperator({
      question: "ship it?",
      source: { kind: "agent", agentId: "a" },
      channels: ["whatsapp"],
    });

    const result = (await fresh.inbound_claim.handler({
      channel: "whatsapp",
      content: "yes",
      conversationId: "441234@c.us",
      messageId: freshMessageId(),
    })) as { handled: boolean };

    expect(result).toEqual({ handled: false });
    expect(getOperatorRequest(requestId)).toMatchObject({ status: "answered", answer: "yes" });

    // Control: an UNCONFIGURED conversation on the same channel is left alone,
    // so the match above is the ad-hoc adapter consulting the config and not an
    // adapter that says yes to everything.
    const other = await askOperator({
      question: "and this?",
      source: { kind: "agent", agentId: "a" },
      channels: ["whatsapp"],
    });
    await fresh.inbound_claim.handler({
      channel: "whatsapp",
      content: "yes",
      conversationId: "449999@c.us",
      messageId: freshMessageId(),
    });
    expect(getOperatorRequest(other.requestId)).toMatchObject({ status: "pending" });
  });

  it("claims the turn only while a flow holds the conversation lock", async () => {
    registerOperatorChannelAdapter(matchingAdapter("telegram", { matched: false }));
    mocks.isConversationLocked.mockReturnValue({
      channel: "telegram",
      accountId: "",
      conversationId: "c-1",
      flowName: "greeter",
      runId: "run-1",
      acquiredAt: 0,
      expiresAt: 0,
      reason: null,
      bindingId: null,
    });

    const result = await inbound({
      channel: "telegram",
      content: "yes",
      accountId: "acct-1",
      conversationId: "c-1",
      messageId: freshMessageId(),
    });

    expect(result).toEqual({ handled: true });
    expect(mocks.isConversationLocked).toHaveBeenCalledWith({
      channel: "telegram",
      accountId: "acct-1",
      conversationId: "c-1",
    });
    expect(logger.info).toHaveBeenCalledWith(
      "[flow-conversation-lock] inbound_claim swallowing inbound on telegram/acct-1/c-1 — owned by flow greeter (run run-1)",
    );
  });

  it("never consults the lock when the event carries no conversation id", async () => {
    registerOperatorChannelAdapter(matchingAdapter("telegram", { matched: false }));
    expect(await inbound({ channel: "telegram", content: "x", messageId: freshMessageId() })).toEqual({
      handled: false,
    });
    expect(mocks.isConversationLocked).not.toHaveBeenCalled();
  });

  it("swallows an adapter that throws and leaves the turn unclaimed", async () => {
    registerOperatorChannelAdapter({
      id: "telegram",
      enabled: () => true,
      onInbound: vi.fn().mockRejectedValue(new Error("adapter exploded")),
    } as never);

    expect(await inbound({ channel: "telegram", content: "x", messageId: freshMessageId() })).toEqual({
      handled: false,
    });
    expect(logger.warn).toHaveBeenCalledWith("[operator-channel] inbound_claim error: adapter exploded");
  });
});

// The operator decided on 2026-09-27: an exec approval raised by their own
// Telegram turn is asked in that chat with Once, Always and No. A press comes
// back as an inbound whose text is the button's value, and is claimed here: it
// is not something to say to the chat's agent.
describe("inbound_claim: an exec approval button", () => {
  const approvalId = "3f9c2a1e-0b7d-4c55-9a1f-2d6e8b4c7a10";
  let resolve: ReturnType<typeof vi.fn>;
  let deliver: ReturnType<typeof vi.fn>;

  /** A press on Telegram, as its callback handler dispatches it, with the press's own answer recorded. */
  async function telegramApprovalPress(value: string, senderId = "5550001") {
    const acknowledge = vi.fn(async (_params?: { text?: string }) => {});
    const result = await dispatchPluginInteractiveHandler({
      channel: "telegram",
      data: value,
      callbackId: freshMessageId(),
      ctx: {
        accountId: "default",
        callbackId: "cbq",
        conversationId: "5550001",
        senderId,
        isGroup: false,
        isForum: false,
        auth: { isAuthorizedSender: true },
        callbackMessage: { messageId: 701, chatId: "5550001" },
      },
      respond: {
        reply: vi.fn(async () => {}),
        editMessage: vi.fn(async () => {}),
        editButtons: vi.fn(async () => {}),
        clearButtons: vi.fn(async () => {}),
        deleteMessage: vi.fn(async () => {}),
        acknowledge,
      },
    });
    const notices = acknowledge.mock.calls.map(([params]) => params?.text).filter(Boolean);
    return { result, notices };
  }

  beforeEach(async () => {
    resolve = vi.fn(async () => undefined);
    deliver = vi.fn(async () => [{ conversationId: "5550001", messageId: "701" }]);
    configureExecApprovalChat({
      getConfig: () => ({}) as never,
      channelHasButtons: () => true,
      deliver: deliver as never,
      editMessage: async () => true,
      resolve,
      isOperatorSender: ({ senderId }) => senderId === "5550001",
      warn: vi.fn(),
    });
    presentExecApprovalInChat({
      id: approvalId,
      createdAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
      request: {
        command: "rsync -a src/ backup/",
        turnSourceChannel: "telegram",
        turnSourceTo: "5550001",
        turnSourceOwner: true,
      },
    });
    await new Promise((done) => setImmediate(done));
  });

  afterEach(() => {
    execApprovalChatTesting.reset();
  });

  it("answers it for the operator and claims the press", async () => {
    const result = await inbound({
      channel: "telegram",
      content: `exa:allow-once:${approvalId}`,
      senderId: "5550001",
      conversationId: "5550001",
    });
    expect(result.handled).toBe(true);
    expect(resolve).toHaveBeenCalledWith({ approvalId, decision: "allow-once", resolvedBy: "telegram" });
    expect(mocks.emitProviderEvent).not.toHaveBeenCalled();
  });

  it("claims a press from anyone else without answering", async () => {
    const result = await inbound({
      channel: "telegram",
      content: `exa:allow-once:${approvalId}`,
      senderId: "5550999",
      conversationId: "-100200300",
      isGroup: true,
    });
    expect(result.handled).toBe(true);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("on Telegram, answers a live one through the press, with no notice", async () => {
    const { result, notices } = await telegramApprovalPress(`exa:allow-once:${approvalId}`);

    expect(result).toMatchObject({ matched: true, handled: true });
    expect(resolve).toHaveBeenCalledWith({ approvalId, decision: "allow-once", resolvedBy: "telegram" });
    expect(notices).toEqual([]);
  });

  it("on Telegram, tells a press on one no longer waiting over the chat, not in it", async () => {
    deliver.mockClear();

    const { notices } = await telegramApprovalPress("exa:deny:0b7d3f9c-2a1e-4c55-9a1f-2d6e8b4c7a10");
    await new Promise((done) => setImmediate(done));

    expect(notices).toEqual(["⌛"]);
    expect(resolve).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });
});

/**
 * A press on Slack, as its block-action handler dispatches it (Slack makes an
 * unhandled press a system event, never an inbound): the press's ephemeral
 * replies and message edits recorded. `D0OPER` is the operator's direct
 * message with the app, `U0OPER` the operator.
 */
async function slackPress(value: string, opts: { channelId?: string; userId?: string } = {}) {
  const reply = vi.fn(async (_params: { text: string; responseType?: "ephemeral" | "in_channel" }) => {});
  const editMessage = vi.fn(async (_params: { text?: string; blocks?: unknown[] }) => {});
  const result = await dispatchPluginInteractiveHandler({
    channel: "slack",
    data: value,
    interactionId: freshMessageId(),
    ctx: {
      accountId: "default",
      interactionId: "slack-press",
      conversationId: opts.channelId ?? "D0OPER",
      senderId: opts.userId ?? "U0OPER",
      auth: { isAuthorizedSender: true },
      interaction: { kind: "button", actionId: "player-one:reply_button", messageTs: "1727800000.000100", value },
    },
    respond: { acknowledge: vi.fn(async () => {}), reply, followUp: vi.fn(async () => {}), editMessage },
  });
  return {
    result,
    notices: reply.mock.calls.map(([params]) => params),
    edits: editMessage.mock.calls.map(([params]) => params),
  };
}

// #904: with Slack interactive replies on, Once, Always and No went out as
// Slack buttons, and a press only became a system event: the approval waited
// on regardless.
describe("Slack: an exec approval button (#904)", () => {
  const approvalId = "7c1e9a2b-4d3f-4e65-8b0a-1f2e3d4c5b6a";
  let resolve: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    resolve = vi.fn(async () => undefined);
    configureExecApprovalChat({
      getConfig: () => ({}) as never,
      channelHasButtons: () => true,
      deliver: vi.fn(async () => [{ conversationId: "D0OPER", messageId: "1727800000.000100" }]) as never,
      editMessage: async () => true,
      resolve,
      isOperatorSender: ({ channel, senderId }) => channel === "slack" && senderId === "U0OPER",
      warn: vi.fn(),
    });
    presentExecApprovalInChat({
      id: approvalId,
      createdAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
      request: {
        command: "rsync -a src/ backup/",
        turnSourceChannel: "slack",
        turnSourceTo: "user:U0OPER",
        turnSourceOwner: true,
      },
    });
    await new Promise((done) => setImmediate(done));
  });

  afterEach(() => {
    execApprovalChatTesting.reset();
  });

  for (const [decision, mark] of [
    ["allow-once", "✅"],
    ["allow-always", "✅ ∞"],
    ["deny", "⛔"],
  ] as const) {
    it(`${decision} answers that approval, and the pressed message loses its buttons`, async () => {
      const { result, notices, edits } = await slackPress(`exa:${decision}:${approvalId}`);

      expect(result).toMatchObject({ matched: true, handled: true });
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(resolve).toHaveBeenCalledWith({ approvalId, decision, resolvedBy: "slack" });
      expect(notices).toEqual([]);
      expect(edits).toHaveLength(1);
      expect(edits[0].blocks).toEqual([]);
      expect(edits[0].text).toContain("rsync -a src/ backup/");
      expect(edits[0].text?.endsWith(`\n\n${mark}`)).toBe(true);
    });
  }

  it("a press on one no longer waiting gets its notice, to the presser alone", async () => {
    const { notices, edits } = await slackPress("exa:allow-once:0b7d3f9c-2a1e-4c55-9a1f-2d6e8b4c7a10");

    expect(notices).toEqual([{ text: "⌛", responseType: "ephemeral" }]);
    expect(edits).toEqual([]);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("a press from another Slack user answers nothing", async () => {
    const { result, notices, edits } = await slackPress(`exa:allow-once:${approvalId}`, {
      channelId: "C0SHARED",
      userId: "U0OTHER",
    });

    expect(result).toMatchObject({ matched: true, handled: true });
    expect(resolve).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
    expect(edits).toEqual([]);
  });
});

/**
 * A press on Discord, as its component handler dispatches it: acknowledged
 * before the handler runs, so the press's ephemeral follow-ups and the redraws
 * of its message are recorded. `user:1100000000000000001` is the operator's
 * direct message with the bot, named as Discord's inbound names it.
 */
const DISCORD_OPERATOR = "1100000000000000001";
async function discordPress(value: string, opts: { conversationId?: string; userId?: string; guildId?: string } = {}) {
  const followUp = vi.fn(async (_params: { text: string; ephemeral?: boolean }) => {});
  const clearComponents = vi.fn(async (_params?: { text?: string }) => {});
  const result = await dispatchPluginInteractiveHandler({
    channel: "discord",
    data: value,
    interactionId: freshMessageId(),
    ctx: {
      accountId: "default",
      interactionId: "discord-press",
      conversationId: opts.conversationId ?? `user:${DISCORD_OPERATOR}`,
      ...(opts.guildId ? { guildId: opts.guildId } : {}),
      senderId: opts.userId ?? DISCORD_OPERATOR,
      auth: { isAuthorizedSender: true },
      interaction: { kind: "button", messageId: "1287654321098765432" },
    },
    respond: {
      acknowledge: vi.fn(async () => {}),
      reply: vi.fn(async () => {}),
      followUp,
      editMessage: vi.fn(async () => {}),
      clearComponents,
    },
  });
  return {
    result,
    notices: followUp.mock.calls.map(([params]) => params),
    edits: clearComponents.mock.calls.map(([params]) => params),
  };
}

// Discord's plugin sent no buttons at all until its outbound gained a payload
// sender; with them, a press reached no handler of the runtime's, and came in
// as an inbound whose answer the operator never saw settle.
describe("Discord: an exec approval button", () => {
  const approvalId = "5d2c8e1f-3a4b-4c6d-9e0f-1a2b3c4d5e6f";
  let resolve: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    resolve = vi.fn(async () => undefined);
    configureExecApprovalChat({
      getConfig: () => ({}) as never,
      channelHasButtons: () => true,
      deliver: vi.fn(async () => [{ conversationId: "dm-channel-1", messageId: "1287654321098765432" }]) as never,
      editMessage: async () => true,
      resolve,
      isOperatorSender: ({ channel, senderId }) => channel === "discord" && senderId === DISCORD_OPERATOR,
      warn: vi.fn(),
    });
    presentExecApprovalInChat({
      id: approvalId,
      createdAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
      request: {
        command: "rsync -a src/ backup/",
        turnSourceChannel: "discord",
        turnSourceTo: "channel:dm-channel-1",
        turnSourceOwner: true,
      },
    });
    await new Promise((done) => setImmediate(done));
  });

  afterEach(() => {
    execApprovalChatTesting.reset();
  });

  for (const [decision, mark] of [
    ["allow-once", "✅"],
    ["allow-always", "✅ ∞"],
    ["deny", "⛔"],
  ] as const) {
    it(`${decision} answers that approval, and the pressed message is redrawn without its buttons`, async () => {
      const { result, notices, edits } = await discordPress(`exa:${decision}:${approvalId}`);

      expect(result).toMatchObject({ matched: true, handled: true });
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(resolve).toHaveBeenCalledWith({ approvalId, decision, resolvedBy: "discord" });
      expect(notices).toEqual([]);
      expect(edits).toHaveLength(1);
      expect(edits[0]?.text).toContain("rsync -a src/ backup/");
      expect(edits[0]?.text?.endsWith(`\n\n${mark}`)).toBe(true);
    });
  }

  it("a press on one no longer waiting gets its notice, to the presser alone", async () => {
    const { notices, edits } = await discordPress("exa:allow-once:0b7d3f9c-2a1e-4c55-9a1f-2d6e8b4c7a10");

    expect(notices).toEqual([{ text: "⌛", ephemeral: true }]);
    expect(edits).toEqual([]);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("a press from another Discord user answers nothing", async () => {
    const { result, notices, edits } = await discordPress(`exa:allow-once:${approvalId}`, {
      conversationId: "channel:222",
      guildId: "333",
      userId: "1100000000000000999",
    });

    expect(result).toMatchObject({ matched: true, handled: true });
    expect(resolve).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
    expect(edits).toEqual([]);
  });
});

describe("inbound_claim: the flow bridge (C1, C2)", () => {
  it("emits channel.message against the per-(channel, account) provider", async () => {
    registerOperatorChannelAdapter(matchingAdapter("telegram", { matched: false }));
    const messageId = freshMessageId();

    await inbound({
      channel: "telegram",
      content: "hello",
      accountId: " acct-1 ",
      conversationId: "12345",
      senderId: "s-1",
      messageId,
      isGroup: true,
      isFromBot: false,
      metadata: { replyToMessageId: "quoted-1" },
    });

    expect(mocks.emitProviderEvent).toHaveBeenCalledTimes(1);
    const [event] = mocks.emitProviderEvent.mock.calls[0] as [Record<string, any>];
    expect(event).toMatchObject({
      providerId: "channel-message-telegram-acct-1",
      type: "channel.message",
      dedupeKey: messageId,
    });
    expect(event.payload.message).toMatchObject({
      channel: "telegram",
      accountId: "acct-1",
      chatId: "telegram:12345",
      chatIdBare: "12345",
      senderId: "s-1",
      text: "hello",
      messageId,
      messageType: "text",
      isFromBot: false,
      isGroup: true,
      replyToMessageId: "quoted-1",
    });
  });

  it("defaults the account to `default` and leaves an already-prefixed chat id alone", async () => {
    registerOperatorChannelAdapter(matchingAdapter("telegram", { matched: false }));
    await inbound({
      channel: "telegram",
      content: "hello",
      conversationId: "telegram:12345",
      messageId: freshMessageId(),
    });

    const [event] = mocks.emitProviderEvent.mock.calls[0] as [Record<string, any>];
    expect(event.providerId).toBe("channel-message-telegram-default");
    expect(event.payload.message).toMatchObject({
      accountId: "default",
      chatId: "telegram:12345",
      chatIdBare: "telegram:12345",
    });
  });

  it("logs the flows that matched", async () => {
    registerOperatorChannelAdapter(matchingAdapter("telegram", { matched: false }));
    mocks.emitProviderEvent.mockResolvedValue({ matchedFlowNames: ["greeter", "triage"] });

    await inbound({ channel: "telegram", content: "x", messageId: freshMessageId() });
    expect(logger.info).toHaveBeenCalledWith("[operator-channel] channel.message claimed by flow(s): greeter, triage");
  });

  it("a matched flow alone does NOT claim the turn -- only the lock does", async () => {
    registerOperatorChannelAdapter(matchingAdapter("telegram", { matched: false }));
    mocks.emitProviderEvent.mockResolvedValue({ matchedFlowNames: ["greeter"] });

    expect(
      await inbound({
        channel: "telegram",
        content: "x",
        conversationId: "c-1",
        messageId: freshMessageId(),
      }),
    ).toEqual({ handled: false });
  });

  it("bridges an inbound ONCE across the two hooks, keyed on the message id", async () => {
    registerOperatorChannelAdapter(matchingAdapter("telegram", { matched: false }));
    const event = {
      channel: "telegram",
      content: "hello",
      conversationId: "c-1",
      messageId: freshMessageId(),
    };

    await inbound(event);
    await hooks.message_received.handler(event);

    expect(mocks.emitProviderEvent).toHaveBeenCalledTimes(1);

    // Control: a DIFFERENT message id does emit, so the single call above is
    // the dedupe and not a bridge that stopped working.
    await hooks.message_received.handler({ ...event, messageId: freshMessageId() });
    expect(mocks.emitProviderEvent).toHaveBeenCalledTimes(2);
  });

  it("bridges an inbound with no message id every time, since there is nothing to dedupe on", async () => {
    registerOperatorChannelAdapter(matchingAdapter("telegram", { matched: false }));
    const event = { channel: "telegram", content: "hello", conversationId: "c-1" };

    await inbound(event);
    await hooks.message_received.handler(event);
    expect(mocks.emitProviderEvent).toHaveBeenCalledTimes(2);
  });

  it("swallows a failing bridge and still answers the hook", async () => {
    registerOperatorChannelAdapter(matchingAdapter("telegram", { matched: false }));
    mocks.emitProviderEvent.mockRejectedValue(new Error("dispatcher down"));

    expect(await inbound({ channel: "telegram", content: "x", messageId: freshMessageId() })).toEqual({
      handled: false,
    });
    expect(logger.warn).toHaveBeenCalledWith("[operator-channel] channel.message dispatch failed: dispatcher down");
  });
});

describe("message_received: the flow-bridge safety net (C2)", () => {
  it("bridges and returns nothing -- it never claims", async () => {
    const messageId = freshMessageId();
    await expect(
      hooks.message_received.handler({ channel: "telegram", content: "x", messageId }),
    ).resolves.toBeUndefined();
    expect(mocks.emitProviderEvent).toHaveBeenCalledTimes(1);
  });

  it("ignores an event with no channel", async () => {
    await hooks.message_received.handler({ content: "x", messageId: freshMessageId() });
    expect(mocks.emitProviderEvent).not.toHaveBeenCalled();
  });

  it("never observes an operator reply -- that is inbound_claim's job alone", async () => {
    const { requestId } = await askOperator({
      question: "ship it?",
      source: { kind: "agent", agentId: "a" },
    });
    const adapter = matchingAdapter("telegram", {
      matched: true,
      requestId,
      answer: "yes",
    });
    registerOperatorChannelAdapter(adapter);

    await hooks.message_received.handler({
      channel: "telegram",
      content: "yes",
      conversationId: "c-1",
      messageId: freshMessageId(),
    });

    expect(adapter.onInbound).not.toHaveBeenCalled();
    expect(getOperatorRequest(requestId)).toMatchObject({ status: "pending" });
  });
});

/**
 * mai, 2026-09-26: the operator answered on Telegram a question an agent had
 * sent from another chat. The reply ran in Telegram's own conversation, which
 * had no idea what it answered, and the asking chat never heard back.
 *
 * Driven through the real hook, the real reply matching (the Telegram adapter
 * and the ad-hoc one every other channel gets) and the real registry, with the
 * outbound send and the session writers recorded. The same cases run on
 * Telegram and on a channel with no adapter of its own, because the routing
 * must not depend on which channel carried the reply.
 */
describe("inbound_claim: a reply to another chat's question goes back to that chat", () => {
  const ASKING_CHAT = "agent:main:aa:chat-1";
  type Delivered = Parameters<OperatorChatBridge["deliverTurn"]>[0];
  type Appended = Parameters<OperatorChatBridge["appendPassive"]>[0];
  let delivered: Delivered[];
  let appended: Appended[];
  let uninstall: () => void;
  /** Each send gets its own provider message id, as a real channel's do. */
  let sends: number;
  let lastMessageId: string;

  function conversationOf(channel: string): string {
    return `agent:main:${channel}:direct:c-1`;
  }

  function installBridge(): () => void {
    return installOperatorChatBridge({
      appendPassive: async (params) => {
        appended.push(params);
      },
      deliverTurn: async (params) => {
        delivered.push(params);
      },
      chatTitle: (sessionKey) => (sessionKey === ASKING_CHAT ? "Release checklist" : undefined),
    });
  }

  beforeEach(() => {
    delivered = [];
    appended = [];
    sends = 0;
    lastMessageId = "";
    uninstall = installBridge();
    mocks.readOperatorChannelConfig.mockReturnValue({
      channels: { telegram: [{ chat_id: "c-1" }], fakechan: [{ to: "c-1" }] },
    });
    // The session-aware outbound copies each send into the channel's own
    // conversation and says which one.
    mocks.sendRuntimeChannelMessage.mockImplementation(
      async (_api: unknown, params: { channel: string; to: string }) => {
        sends += 1;
        lastMessageId = `m-${params.channel}-${sends}`;
        return {
          ok: true,
          channel: params.channel,
          to: params.to,
          accountId: null,
          conversationId: params.to,
          messageId: lastMessageId,
          sessionKey: conversationOf(params.channel),
        };
      },
    );
  });

  afterEach(() => {
    uninstall();
  });

  async function reply(
    channel: string,
    params: { content: string; replyTo?: string; sessionKey: string },
  ): Promise<{ handled: boolean }> {
    return (await hooks.inbound_claim.handler(
      {
        channel,
        content: params.content,
        conversationId: "c-1",
        senderId: "op-1",
        messageId: freshMessageId(),
        ...(params.replyTo ? { metadata: { replyToMessageId: params.replyTo } } : {}),
      },
      { channelId: channel, conversationId: "c-1", sessionKey: params.sessionKey },
    )) as { handled: boolean };
  }

  for (const channel of ["telegram", "fakechan"]) {
    it(`${channel}: a native reply is answered in the asking chat, and the channel conversation is told`, async () => {
      const { requestId } = await askOperator({
        question: "ship the release?",
        source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
        channels: [channel],
      });
      // The copy in the channel conversation names the chat and the request.
      expect(appended.map((entry) => [entry.sessionKey, entry.data.event])).toEqual([
        [conversationOf(channel), "sent"],
      ]);

      const result = await reply(channel, {
        content: "yes, ship it",
        replyTo: lastMessageId,
        sessionKey: conversationOf(channel),
      });

      // Still an ordinary turn in the channel conversation: observed, never swallowed.
      expect(result).toEqual({ handled: false });
      expect(getOperatorRequest(requestId)).toMatchObject({
        status: "answered",
        answer: "yes, ship it",
        answeredVia: channel,
        answeredFrom: { conversationId: "c-1", senderId: "op-1", sessionKey: conversationOf(channel) },
      });
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({ sessionKey: ASKING_CHAT, input: { type: "operator-request" } });
      expect(delivered[0].input.text).toContain(`on ${channel}.`);
      expect(delivered[0].input.text).toContain("Answer: yes, ship it");

      const routed = appended.filter((entry) => entry.data.event === "routed");
      expect(routed).toHaveLength(1);
      expect(routed[0]).toMatchObject({
        sessionKey: conversationOf(channel),
        type: "operator-request",
        rollupKey: `operator-request:${requestId}`,
        // One line per reply, keyed on the inbound message.
        idempotencyKey: expect.stringMatching(
          new RegExp(`^operator-request:${requestId}:routed:${conversationOf(channel)}:msg-`),
        ),
        data: { event: "routed", requestId, uiMessage: "Reply passed to “Release checklist”" },
      });
      expect(routed[0].text).toContain(`was passed to agent main's chat "Release checklist"`);
      expect(routed[0].text).toContain("Do not redo that work in this conversation.");
    });

    it(`${channel}: a plain reply with one question pending is routed the same way`, async () => {
      const { requestId } = await askOperator({
        question: "ship the release?",
        source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
        channels: [channel],
      });

      await reply(channel, { content: "yes", sessionKey: conversationOf(channel) });

      expect(getOperatorRequest(requestId)?.status).toBe("answered");
      expect(delivered.map((turn) => turn.sessionKey)).toEqual([ASKING_CHAT]);
      expect(appended.filter((entry) => entry.data.event === "routed")).toHaveLength(1);
    });
  }

  it("a reply made in the chat that asked is neither handed back nor marked", async () => {
    const own = conversationOf("telegram");
    const { requestId } = await askOperator({
      question: "ship the release?",
      source: { kind: "agent", agentId: "main", sessionKey: own },
      channels: ["telegram"],
    });

    await reply("telegram", { content: "yes", replyTo: lastMessageId, sessionKey: own });

    expect(getOperatorRequest(requestId)?.status).toBe("answered");
    expect(delivered).toEqual([]);
    expect(appended.filter((entry) => entry.data.event === "routed")).toEqual([]);
  });

  it("a native reply picks its question out of several; a plain one does not guess", async () => {
    const first = await askOperator({
      question: "one?",
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
      channels: ["telegram"],
    });
    const firstMessageId = lastMessageId;
    const second = await askOperator({
      question: "two?",
      source: { kind: "agent", agentId: "main", sessionKey: "agent:main:aa:chat-2" },
      channels: ["telegram"],
    });

    // Two pending and a plain reply: ambiguous, so it stays ordinary chat.
    await reply("telegram", { content: "yes", sessionKey: conversationOf("telegram") });
    expect(delivered).toEqual([]);
    expect(appended.filter((entry) => entry.data.event === "routed")).toEqual([]);

    // A native reply to the first goes to the first chat only.
    await reply("telegram", { content: "yes to one", replyTo: firstMessageId, sessionKey: conversationOf("telegram") });
    expect(getOperatorRequest(first.requestId)?.status).toBe("answered");
    expect(getOperatorRequest(second.requestId)?.status).toBe("pending");
    expect(delivered.map((turn) => turn.sessionKey)).toEqual([ASKING_CHAT]);
  });

  for (const channel of ["telegram", "fakechan"]) {
    it(`${channel}: a native reply to a notice reaches the chat that sent it, as the operator's words`, async () => {
      const { requestId } = await notifyOperator({
        message: "the build is green",
        source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
        channels: [channel],
      });
      const noticeMessageId = lastMessageId;

      const result = await reply(channel, {
        content: "great, now deploy it",
        replyTo: noticeMessageId,
        sessionKey: conversationOf(channel),
      });

      expect(result).toEqual({ handled: false });
      // Nothing was answered: a notice is closed the moment it is sent.
      expect(getOperatorRequest(requestId)).toMatchObject({ status: "cancelled", cancelReason: "notify_only" });
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({
        sessionKey: ASKING_CHAT,
        steerMode: "interrupt",
        input: {
          type: "operator-request",
          data: { event: "reply", requestId, kind: "notice", via: channel },
        },
      });
      expect(delivered[0].input.text).toContain(`The operator replied on ${channel} to operator request ${requestId}`);
      expect(delivered[0].input.text).toContain("Their reply: great, now deploy it");
      const routed = appended.filter((entry) => entry.data.event === "routed");
      expect(routed.map((entry) => entry.sessionKey)).toEqual([conversationOf(channel)]);
      expect(routed[0].text).toContain(
        `Tell the operator in one short line that their reply went to agent main's chat "Release checklist".`,
      );
    });
  }

  it("passes a second native reply to an answered question on, without answering it again", async () => {
    const { requestId } = await askOperator({
      question: "ship the release?",
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
      channels: ["telegram"],
    });
    const askMessageId = lastMessageId;
    await reply("telegram", { content: "yes", replyTo: askMessageId, sessionKey: conversationOf("telegram") });
    await reply("telegram", {
      content: "and tag it too",
      replyTo: askMessageId,
      sessionKey: conversationOf("telegram"),
    });

    expect(getOperatorRequest(requestId)).toMatchObject({ status: "answered", answer: "yes" });
    expect(delivered.map((turn) => turn.input.data.event)).toEqual(["answered", "reply"]);
    expect(delivered[1].input.text).toContain("Their reply: and tag it too");
  });

  it("leaves a plain message after a notice in the channel conversation", async () => {
    await notifyOperator({
      message: "the build is green",
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
      channels: ["telegram"],
    });

    await reply("telegram", { content: "thanks", sessionKey: conversationOf("telegram") });

    expect(delivered).toEqual([]);
    expect(appended.filter((entry) => entry.data.event === "routed")).toEqual([]);
  });

  it("respondToOperatorRequest on a no-reply row answers not_a_question, the row stays pending and no turn is delivered", async () => {
    // Sharing security review, finding 12: the join-request bell is a pending
    // row with `expectReply: false`. Answering it over the RPC or MCP's
    // `decision_answer` used to mark it answered and wake the owner's agent
    // with a turn saying the join was approved, though only
    // `shares.requests.answer` decides a join.
    const bell = await askOperator({
      question: "Someone asks to join a share.",
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
      channels: ["telegram"],
      expectReply: false,
      dedupeKey: "share-request:share-1",
    });

    const refused = await respondToOperatorRequest({ requestId: bell.requestId, answer: "approve", via: "mcp" });

    expect(refused).toEqual({ ok: false, sourceHandled: false, error: "not_a_question" });
    expect(getOperatorRequest(bell.requestId)).toMatchObject({ status: "pending" });
    expect(getOperatorRequest(bell.requestId)?.answeredAt).toBeFalsy();
    expect(delivered).toEqual([]);

    // The control: a question answered the same way is answered and delivered.
    const question = await askOperator({
      question: "Ship the release?",
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
      channels: ["telegram"],
    });
    const answered = await respondToOperatorRequest({ requestId: question.requestId, answer: "yes", via: "in-app" });
    expect(answered).toMatchObject({ ok: true });
    expect(getOperatorRequest(question.requestId)).toMatchObject({ status: "answered", answer: "yes" });
    expect(delivered.map((turn) => turn.sessionKey)).toEqual([ASKING_CHAT]);
  });

  it("a pressed choice button answers with that choice, is claimed, and the chat hears the choice", async () => {
    const { requestId } = await askOperator({
      question: "Ship the release?",
      options: ["Ship it", "Hold"],
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
      channels: ["fakechan"],
    });

    // The press comes back through the ordinary inbound path, carrying the button's value.
    const result = await reply("fakechan", { content: `opr:${requestId}:1`, sessionKey: conversationOf("fakechan") });

    expect(result).toEqual({ handled: true });
    expect(getOperatorRequest(requestId)).toMatchObject({
      status: "answered",
      answer: "Hold",
      answeredVia: "fakechan",
    });
    expect(delivered).toHaveLength(1);
    expect(delivered[0].input.text).toContain("Answer: Hold");
    // A press is not conversation: no line for the channel's agent either.
    expect(appended.filter((entry) => entry.data.event === "routed")).toEqual([]);
  });

  it("a press from a conversation that is not the operator's answers nothing", async () => {
    const { requestId } = await askOperator({
      question: "Ship the release?",
      options: ["Ship it", "Hold"],
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
      channels: ["fakechan"],
    });

    const result = (await hooks.inbound_claim.handler(
      {
        channel: "fakechan",
        content: `opr:${requestId}:0`,
        conversationId: "someone-else",
        messageId: freshMessageId(),
      },
      { channelId: "fakechan", conversationId: "someone-else", sessionKey: "agent:main:fakechan:direct:someone-else" },
    )) as { handled: boolean };

    expect(result).toEqual({ handled: true });
    expect(getOperatorRequest(requestId)?.status).toBe("pending");
    expect(delivered).toEqual([]);
  });

  it("a second press, after the question was answered elsewhere, changes nothing", async () => {
    const { requestId } = await askOperator({
      question: "Ship the release?",
      options: ["Ship it", "Hold"],
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
      channels: ["telegram", "fakechan"],
    });
    await reply("telegram", { content: `opr:${requestId}:0`, sessionKey: conversationOf("telegram") });
    await reply("fakechan", { content: `opr:${requestId}:1`, sessionKey: conversationOf("fakechan") });

    expect(getOperatorRequest(requestId)).toMatchObject({
      status: "answered",
      answer: "Ship it",
      answeredVia: "telegram",
    });
    expect(delivered).toHaveLength(1);
  });

  it("a plain reply of a number picks that choice", async () => {
    const { requestId } = await askOperator({
      question: "Ship the release?",
      options: ["Ship it", "Hold"],
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
      channels: ["fakechan"],
    });

    await reply("fakechan", { content: "2", sessionKey: conversationOf("fakechan") });

    expect(getOperatorRequest(requestId)).toMatchObject({ status: "answered", answer: "Hold" });
  });

  /** A button press, as the channel hands it on: the button's value, marked as a press. */
  async function press(channel: string, value: string, pressedMessageId: string): Promise<{ handled: boolean }> {
    return (await hooks.inbound_claim.handler(
      {
        channel,
        content: value,
        conversationId: "c-1",
        senderId: "op-1",
        messageId: freshMessageId(),
        metadata: { pressedMessageId },
      },
      { channelId: channel, conversationId: "c-1", sessionKey: conversationOf(channel) },
    )) as { handled: boolean };
  }

  /** A press on Telegram, as its callback handler dispatches it, with the press's own answer recorded. */
  async function telegramPress(value: string) {
    const acknowledge = vi.fn(async (_params?: { text?: string }) => {});
    const result = await dispatchPluginInteractiveHandler({
      channel: "telegram",
      data: value,
      callbackId: freshMessageId(),
      ctx: {
        accountId: "default",
        callbackId: "cbq",
        conversationId: "c-1",
        senderId: "op-1",
        isGroup: false,
        isForum: false,
        auth: { isAuthorizedSender: true },
        callbackMessage: { messageId: 501, chatId: "c-1" },
      },
      respond: {
        reply: vi.fn(async () => {}),
        editMessage: vi.fn(async () => {}),
        editButtons: vi.fn(async () => {}),
        clearButtons: vi.fn(async () => {}),
        deleteMessage: vi.fn(async () => {}),
        acknowledge,
      },
    });
    const notices = acknowledge.mock.calls.map(([params]) => params?.text).filter(Boolean);
    return { result, notices };
  }

  // mai, 2026-09-30: an agent's email-triage message carried its own buttons
  // ("Mark read" = `triage_yes`), and one free-text question was open. The
  // press came in as an inbound whose text was `triage_yes`, the sole-pending
  // rule took it for the typed answer to the open question, and the question
  // was answered "triage_yes".
  describe("a button press answers only the question it names (mai, 2026-09-30)", () => {
    it("a press on another message's own button answers no open question", async () => {
      const open = await askOperator({
        question: "Publish the release now?",
        source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
        channels: ["telegram"],
      });

      const result = await press("telegram", "triage_yes", "501");

      // Still reaches the conversation, as a press always did; it answers nothing.
      expect(result).toEqual({ handled: false });
      expect(getOperatorRequest(open.requestId)).toMatchObject({ status: "pending" });
      expect(delivered).toEqual([]);
      expect(appended.filter((entry) => entry.data.event === "routed")).toEqual([]);
    });

    it("with two questions open, a button on the older one answers the older one only", async () => {
      const older = await askOperator({
        question: "Mark the email read?",
        options: ["Mark read", "Leave unread"],
        source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
        channels: ["telegram"],
      });
      const newer = await askOperator({
        question: "Publish the release now?",
        source: { kind: "agent", agentId: "main", sessionKey: "agent:main:aa:chat-2" },
        channels: ["telegram"],
      });

      const { result, notices } = await telegramPress(`opr:${older.requestId}:0`);

      expect(result).toMatchObject({ matched: true, handled: true });
      expect(getOperatorRequest(older.requestId)).toMatchObject({
        status: "answered",
        answer: "Mark read",
        answeredVia: "telegram",
      });
      expect(getOperatorRequest(newer.requestId)?.status).toBe("pending");
      expect(delivered.map((turn) => turn.sessionKey)).toEqual([ASKING_CHAT]);
      expect(notices).toEqual([]);
    });

    it("a press on a question already answered is refused with a notice, and answers nothing else", async () => {
      const older = await askOperator({
        question: "Mark the email read?",
        options: ["Mark read", "Leave unread"],
        source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
        channels: ["telegram"],
      });
      const newer = await askOperator({
        question: "Publish the release now?",
        source: { kind: "agent", agentId: "main", sessionKey: "agent:main:aa:chat-2" },
        channels: ["telegram"],
      });
      await respondToOperatorRequest({ requestId: older.requestId, answer: "Leave unread", via: "in-app" });
      delivered.length = 0;

      const { result, notices } = await telegramPress(`opr:${older.requestId}:0`);

      expect(result).toMatchObject({ matched: true, handled: true });
      expect(notices).toEqual(["✅ Leave unread"]);
      expect(getOperatorRequest(older.requestId)).toMatchObject({ answer: "Leave unread", answeredVia: "in-app" });
      expect(getOperatorRequest(newer.requestId)?.status).toBe("pending");
      expect(delivered).toEqual([]);
    });

    it("a press on a question that closed, or that is gone, says it closed", async () => {
      const closed = await askOperator({
        question: "Mark the email read?",
        options: ["Mark read", "Leave unread"],
        source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
        channels: ["telegram"],
      });
      await cancelOperatorRequest({ requestId: closed.requestId, reason: "withdrawn" });
      expect(delivered.map((t) => t.input.data.event)).toEqual(["withdrawn"]);
      delivered.length = 0;

      expect((await telegramPress(`opr:${closed.requestId}:0`)).notices).toEqual(["⌛"]);
      expect((await telegramPress("opr:op_gone_0000:0")).notices).toEqual(["⌛"]);
      expect(getOperatorRequest(closed.requestId)?.status).toBe("cancelled");
      expect(delivered).toEqual([]);
    });

    // The press's chat is the asking chat when the channel conversation's own
    // agent asked. After a restart nothing waits inline any more, so the answer
    // has to be handed back to it; a press is not a turn there.
    for (const via of ["telegram", "fakechan"] as const) {
      it(`${via}: a restart between asking and pressing loses neither the question nor the answer`, async () => {
        const own = conversationOf(via);
        const asked = await askOperator({
          question: "Mark the email read?",
          options: ["Mark read", "Leave unread"],
          source: { kind: "agent", agentId: "main", sessionKey: own },
          channels: [via],
        });

        // The gateway restarts: every in-memory registration goes with the
        // process, the store stays, and boot registers everything afresh.
        uninstall();
        closeDb();
        clearOperatorChannelAdapters();
        clearCoreInteractiveHandlersForTests();
        setOperatorOutboundSender(null);
        setOperatorConfigReader(null);
        setDbPathForTests(tmpDb);
        hooks = install();
        uninstall = installBridge();

        if (via === "telegram") {
          expect((await telegramPress(`opr:${asked.requestId}:1`)).notices).toEqual([]);
        } else {
          expect(await press(via, `opr:${asked.requestId}:1`, "m-1")).toEqual({ handled: true });
        }

        expect(getOperatorRequest(asked.requestId)).toMatchObject({ status: "answered", answer: "Leave unread" });
        expect(delivered.map((turn) => turn.sessionKey)).toEqual([own]);
        expect(delivered[0].input.text).toContain("Answer: Leave unread");
      });
    }

    it("free text answers the question it replies to, and a reply to anything else answers nothing", async () => {
      const older = await askOperator({
        question: "Mark the email read?",
        source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
        channels: ["telegram"],
      });
      const olderMessageId = lastMessageId;
      const newer = await askOperator({
        question: "Publish the release now?",
        source: { kind: "agent", agentId: "main", sessionKey: "agent:main:aa:chat-2" },
        channels: ["telegram"],
      });

      await reply("telegram", { content: "yes", replyTo: olderMessageId, sessionKey: conversationOf("telegram") });
      expect(getOperatorRequest(older.requestId)).toMatchObject({ status: "answered", answer: "yes" });
      expect(getOperatorRequest(newer.requestId)?.status).toBe("pending");

      // One question open now, and a reply to some other message: it is about
      // that message, so it stays ordinary chat rather than answering this one.
      await reply("telegram", { content: "no", replyTo: "501", sessionKey: conversationOf("telegram") });
      expect(getOperatorRequest(newer.requestId)?.status).toBe("pending");
      expect(delivered.map((turn) => turn.sessionKey)).toEqual([ASKING_CHAT]);
    });
  });

  // #904: with Slack interactive replies on, a question's choices went out as
  // Slack buttons, and a press only became a system event: the question
  // waited on regardless. The operator's Slack address is their user id, and
  // a press arrives from their direct message with the app.
  describe("Slack: a press answers only the question it names (#904)", () => {
    beforeEach(() => {
      mocks.readOperatorChannelConfig.mockReturnValue({
        channels: { telegram: [{ chat_id: "c-1" }], slack: [{ user_id: "U0OPER" }] },
      });
    });

    async function twoQuestions() {
      const older = await askOperator({
        question: "Mark the email read?",
        options: ["Mark read", "Leave unread"],
        source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
        channels: ["slack"],
      });
      const newer = await askOperator({
        question: "Publish the release now?",
        options: ["Publish", "Wait"],
        source: { kind: "agent", agentId: "main", sessionKey: "agent:main:aa:chat-2" },
        channels: ["slack"],
      });
      return { older, newer };
    }

    it("answers the question it names and no other, and settles the pressed message", async () => {
      const { older, newer } = await twoQuestions();

      const { result, notices, edits } = await slackPress(`opr:${older.requestId}:1`);

      expect(result).toMatchObject({ matched: true, handled: true });
      expect(getOperatorRequest(older.requestId)).toMatchObject({
        status: "answered",
        answer: "Leave unread",
        answeredVia: "slack",
      });
      expect(getOperatorRequest(newer.requestId)?.status).toBe("pending");
      expect(delivered.map((turn) => turn.sessionKey)).toEqual([ASKING_CHAT]);
      expect(delivered[0].input.text).toContain("Answer: Leave unread");
      expect(notices).toEqual([]);
      // Slack keeps a message's blocks through a text-only edit: the press
      // drops them itself, leaving the question and how it ended.
      expect(edits).toEqual([{ text: "Mark the email read?\n\n✅ Leave unread\n↪ “Release checklist”", blocks: [] }]);
    });

    it("a press on a question already answered gets a notice, to the presser alone, and answers nothing else", async () => {
      const { older, newer } = await twoQuestions();
      await respondToOperatorRequest({ requestId: older.requestId, answer: "Mark read", via: "in-app" });
      delivered.length = 0;

      const { notices, edits } = await slackPress(`opr:${older.requestId}:1`);

      expect(notices).toEqual([{ text: "✅ Mark read", responseType: "ephemeral" }]);
      expect(edits).toEqual([{ text: "Mark the email read?\n\n✅ Mark read\n↪ “Release checklist”", blocks: [] }]);
      expect(getOperatorRequest(older.requestId)).toMatchObject({ answer: "Mark read", answeredVia: "in-app" });
      expect(getOperatorRequest(newer.requestId)?.status).toBe("pending");
      expect(delivered).toEqual([]);
    });

    it("a press on a question that closed, or that is gone, says it closed", async () => {
      const { older } = await twoQuestions();
      await cancelOperatorRequest({ requestId: older.requestId, reason: "withdrawn" });
      expect(delivered.map((t) => t.input.data.event)).toEqual(["withdrawn"]);
      delivered.length = 0;

      expect((await slackPress(`opr:${older.requestId}:0`)).notices).toEqual([
        { text: "⌛", responseType: "ephemeral" },
      ]);
      const gone = await slackPress("opr:op_gone_0000:0");
      expect(gone.notices).toEqual([{ text: "⌛", responseType: "ephemeral" }]);
      expect(gone.edits).toEqual([]);
      expect(getOperatorRequest(older.requestId)?.status).toBe("cancelled");
      expect(delivered).toEqual([]);
    });

    it("a press from a conversation that is not the operator's is refused", async () => {
      const { older } = await twoQuestions();

      // Another user in a shared channel, another user in their own direct
      // message, and the operator's own id from a channel rather than their DM.
      for (const from of [
        { channelId: "C0SHARED", userId: "U0OTHER" },
        { channelId: "D0OTHER", userId: "U0OTHER" },
        { channelId: "C0SHARED", userId: "U0OPER" },
      ]) {
        const { result, notices, edits } = await slackPress(`opr:${older.requestId}:0`, from);
        expect(result).toMatchObject({ matched: true, handled: true });
        expect(notices).toEqual([]);
        expect(edits).toEqual([]);
      }
      expect(getOperatorRequest(older.requestId)?.status).toBe("pending");
      expect(delivered).toEqual([]);
    });
  });

  // A question's choices on Discord went out as plain text (the plugin sent no
  // buttons), and the operator's bare user id was sent to as a channel, so
  // nothing reached them at all. Their presses now come from their own direct
  // message, named `user:<id>` as Discord's inbound names it.
  describe("Discord: a press answers only the question it names", () => {
    beforeEach(() => {
      mocks.readOperatorChannelConfig.mockReturnValue({
        channels: { telegram: [{ chat_id: "c-1" }], discord: [{ user_id: DISCORD_OPERATOR }] },
      });
    });

    async function twoQuestions() {
      const older = await askOperator({
        question: "Mark the email read?",
        options: ["Mark read", "Leave unread"],
        source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
        channels: ["discord"],
      });
      const newer = await askOperator({
        question: "Publish the release now?",
        options: ["Publish", "Wait"],
        source: { kind: "agent", agentId: "main", sessionKey: "agent:main:aa:chat-2" },
        channels: ["discord"],
      });
      return { older, newer };
    }

    it("is asked in the operator's direct message, as Discord names it", async () => {
      await twoQuestions();

      const sentTo = mocks.sendRuntimeChannelMessage.mock.calls.map(([, params]) => (params as { to: string }).to);
      expect(sentTo).toEqual([`user:${DISCORD_OPERATOR}`, `user:${DISCORD_OPERATOR}`]);
    });

    it("answers the question it names and no other, and settles the pressed message", async () => {
      const { older, newer } = await twoQuestions();

      const { result, notices, edits } = await discordPress(`opr:${older.requestId}:1`);

      expect(result).toMatchObject({ matched: true, handled: true });
      expect(getOperatorRequest(older.requestId)).toMatchObject({
        status: "answered",
        answer: "Leave unread",
        answeredVia: "discord",
      });
      expect(getOperatorRequest(newer.requestId)?.status).toBe("pending");
      expect(delivered.map((turn) => turn.sessionKey)).toEqual([ASKING_CHAT]);
      expect(delivered[0].input.text).toContain("Answer: Leave unread");
      expect(notices).toEqual([]);
      expect(edits).toEqual([{ text: "Mark the email read?\n\n✅ Leave unread\n↪ “Release checklist”" }]);
    });

    it("a press on a question already answered gets a notice, to the presser alone, and answers nothing else", async () => {
      const { older, newer } = await twoQuestions();
      await respondToOperatorRequest({ requestId: older.requestId, answer: "Mark read", via: "in-app" });
      delivered.length = 0;

      const { notices, edits } = await discordPress(`opr:${older.requestId}:1`);

      expect(notices).toEqual([{ text: "✅ Mark read", ephemeral: true }]);
      expect(edits).toEqual([{ text: "Mark the email read?\n\n✅ Mark read\n↪ “Release checklist”" }]);
      expect(getOperatorRequest(older.requestId)).toMatchObject({ answer: "Mark read", answeredVia: "in-app" });
      expect(getOperatorRequest(newer.requestId)?.status).toBe("pending");
      expect(delivered).toEqual([]);
    });

    it("a press on a question that is gone says it closed", async () => {
      await twoQuestions();

      const gone = await discordPress("opr:op_gone_0000:0");

      expect(gone.notices).toEqual([{ text: "⌛", ephemeral: true }]);
      expect(gone.edits).toEqual([]);
      expect(delivered).toEqual([]);
    });

    it("a press from a conversation that is not the operator's is refused", async () => {
      const { older } = await twoQuestions();

      // Another user in a guild channel, another user in their own direct
      // message, and the operator's own id from a guild channel rather than
      // their DM.
      for (const from of [
        { conversationId: "channel:222", guildId: "333", userId: "1100000000000000999" },
        { conversationId: "user:1100000000000000999", userId: "1100000000000000999" },
        { conversationId: "channel:222", guildId: "333", userId: DISCORD_OPERATOR },
      ]) {
        const { result, notices, edits } = await discordPress(`opr:${older.requestId}:0`, from);
        expect(result).toMatchObject({ matched: true, handled: true });
        expect(notices).toEqual([]);
        expect(edits).toEqual([]);
      }
      expect(getOperatorRequest(older.requestId)?.status).toBe("pending");
      expect(delivered).toEqual([]);
    });

    it("a plain reply in the operator's direct message answers the one open question", async () => {
      const { requestId } = await askOperator({
        question: "Ship the release?",
        source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
        channels: ["discord"],
      });

      await hooks.inbound_claim.handler(
        {
          channel: "discord",
          content: "yes",
          conversationId: `user:${DISCORD_OPERATOR}`,
          senderId: DISCORD_OPERATOR,
          messageId: freshMessageId(),
        },
        { channelId: "discord", conversationId: `user:${DISCORD_OPERATOR}`, sessionKey: conversationOf("discord") },
      );

      expect(getOperatorRequest(requestId)).toMatchObject({
        status: "answered",
        answer: "yes",
        answeredVia: "discord",
      });
    });
  });

  it("hands the choices to the channel send as buttons, Explain more last", async () => {
    uninstall();
    uninstall = installOperatorChatBridge({
      appendPassive: async () => {},
      deliverTurn: async () => {},
      chatTitle: () => undefined,
      channelHasButtons: () => true,
    });
    const { requestId } = await askOperator({
      question: "Ship the release?",
      options: ["Ship it", "Hold"],
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
      channels: ["telegram"],
    });

    expect(mocks.sendRuntimeChannelMessage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        channel: "telegram",
        interactive: {
          blocks: [
            {
              type: "buttons",
              buttons: [
                { label: "Ship it", value: `opr:${requestId}:0` },
                { label: "Hold", value: `opr:${requestId}:1` },
                { label: "Explain more", value: `opx:${requestId}` },
              ],
            },
          ],
        },
      }),
    );
  });

  // Frank, 26 Nov 2026: the asker's recommendation shows first and pressing it answers with it.
  it("draws the recommended choice first, and a press on it answers with the recommendation's text", async () => {
    uninstall();
    uninstall = installOperatorChatBridge({
      appendPassive: async () => {},
      deliverTurn: async () => {},
      chatTitle: () => undefined,
      channelHasButtons: () => true,
    });
    // One among the options, named in another case; one of the asker's own.
    for (const [recommendation, answer] of [
      ["hold", "Hold"],
      ["Wait until Monday", "Wait until Monday"],
    ]) {
      mocks.sendRuntimeChannelMessage.mockClear();
      const { requestId } = await askOperator({
        question: "Ship the release?",
        options: ["Ship it", "Hold"],
        recommendation,
        source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
        channels: ["telegram"],
      });
      const sent = mocks.sendRuntimeChannelMessage.mock.calls.at(-1)?.[1] as {
        interactive: { blocks: Array<{ buttons: Array<{ label: string; value: string }> }> };
      };
      const [first] = sent.interactive.blocks[0].buttons;
      expect(first.label).toBe(`✓ ${answer}`);

      const { result } = await telegramPress(first.value);

      expect(result).toMatchObject({ matched: true, handled: true });
      expect(getOperatorRequest(requestId)).toMatchObject({ status: "answered", answer, answeredVia: "telegram" });
    }
  });

  // Frank, 26 Nov 2026: every question card gets "Explain more", added by the platform. A press is not an answer: the
  // chat that asked is asked to explain, and the question stays open.
  describe("Explain more", () => {
    type Button = { label: string; value: string };

    beforeEach(() => {
      uninstall();
      uninstall = installOperatorChatBridge({
        appendPassive: async (params) => {
          appended.push(params);
        },
        deliverTurn: async (params) => {
          delivered.push(params);
        },
        chatTitle: () => undefined,
        // Telegram draws buttons and has a native reply; fakechan has neither.
        channelHasButtons: (channel) => channel === "telegram",
        channelFormatting: (channel) =>
          channel === "telegram" ? { markdown: false, nativeReply: true } : { markdown: false, nativeReply: false },
      });
    });

    /** The last send on a channel: its text and its buttons, if it had any. */
    function lastSend(channel: string): { text: string; buttons?: Button[] } {
      const call = mocks.sendRuntimeChannelMessage.mock.calls.filter(([, params]) => params.channel === channel).at(-1);
      const params = call?.[1] as { text: string; interactive?: { blocks: Array<{ buttons: Button[] }> } };
      return { text: params.text, ...(params.interactive ? { buttons: params.interactive.blocks[0].buttons } : {}) };
    }

    async function shipQuestion(channels = ["telegram"]): Promise<string> {
      const { requestId } = await askOperator({
        question: "Ship the release?",
        options: ["Ship it", "Hold"],
        recommendation: "Hold",
        source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
        channels,
      });
      return requestId;
    }

    it("comes last, after the choices as drawn, with a value of its own inside 64 bytes", async () => {
      const requestId = await shipQuestion();

      const { text, buttons } = lastSend("telegram");
      expect(buttons?.map((button) => button.label)).toEqual(["✓ Hold", "Ship it", "Explain more"]);
      const explain = buttons?.at(-1);
      expect(explain?.value).toBe(`opx:${requestId}`);
      expect(Buffer.byteLength(explain?.value ?? "")).toBeLessThanOrEqual(64);
      // Never a choice: no press on it can answer.
      expect(buttons?.slice(0, -1).every((button) => button.value.startsWith(`opr:${requestId}:`))).toBe(true);
      expect(hasPluginInteractiveHandler("telegram", explain?.value ?? "")).toBe(true);
      expect(text).not.toContain(OPERATOR_REPLY_MARK);
    });

    it("is on a question with no options too, which keeps its reply mark: the answer is still written", async () => {
      const { requestId } = await askOperator({
        question: "What should the release be called?",
        source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
        channels: ["telegram"],
      });

      expect(lastSend("telegram")).toEqual({
        text: `What should the release be called?\n\n${OPERATOR_REPLY_MARK}`,
        buttons: [{ label: "Explain more", value: `opx:${requestId}` }],
      });
    });

    it("pressed, asks the asking chat to explain and answers nothing; again within the minute, nothing", async () => {
      const requestId = await shipQuestion();
      const explain = lastSend("telegram").buttons?.at(-1)?.value ?? "";

      const first = await telegramPress(explain);
      const second = await telegramPress(explain);

      for (const { result, notices } of [first, second]) {
        expect(result).toMatchObject({ matched: true, handled: true });
        expect(notices).toEqual([]);
      }
      expect(getOperatorRequest(requestId)).toMatchObject({
        status: "pending",
        explainRequestedAt: expect.any(String),
      });
      expect(getOperatorRequest(requestId)?.answer).toBeUndefined();
      expect(delivered.map((turn) => [turn.sessionKey, turn.input.data.event, turn.input.data.via])).toEqual([
        [ASKING_CHAT, "explain", "telegram"],
      ]);
      expect(delivered[0].input.text).toContain('pressed "Explain more"');
      expect(delivered[0].input.text).toContain("on telegram.");
    });

    it("pressed on a question that has closed, says how it ended and asks nothing", async () => {
      const requestId = await shipQuestion();
      const explain = lastSend("telegram").buttons?.at(-1)?.value ?? "";
      await respondToOperatorRequest({ requestId, answer: "Ship it", via: "in-app" });
      delivered.length = 0;

      expect((await telegramPress(explain)).notices).toEqual(["✅ Ship it"]);
      expect((await telegramPress("opx:op_gone_0000")).notices).toEqual(["⌛"]);
      expect(delivered).toEqual([]);
      expect(getOperatorRequest(requestId)).toMatchObject({ status: "answered", answer: "Ship it" });
    });

    it("pressed where a press arrives as an inbound, is claimed and explains, never answering", async () => {
      const requestId = await shipQuestion();

      expect(await press("fakechan", `opx:${requestId}`, "m-1")).toEqual({ handled: true });

      expect(getOperatorRequest(requestId)?.status).toBe("pending");
      expect(delivered.map((turn) => [turn.input.data.event, turn.input.data.via])).toEqual([["explain", "fakechan"]]);
    });

    it("is left off a channel without buttons, a notice, and a question no chat asked", async () => {
      await shipQuestion(["fakechan"]);
      expect(lastSend("fakechan").buttons).toBeUndefined();
      expect(lastSend("fakechan").text).toBe("Ship the release?\n\n1. ✓ Hold\n2. Ship it");

      await notifyOperator({
        message: "The build is green.",
        source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
        channels: ["telegram"],
      });
      expect(lastSend("telegram")).toEqual({ text: "The build is green." });

      await askOperator({
        question: "What should it be called?",
        source: { kind: "agent", agentId: "main" },
        channels: ["telegram"],
      });
      expect(lastSend("telegram")).toEqual({ text: `What should it be called?\n\n${OPERATOR_REPLY_MARK}` });
    });
  });

  it("lists the recommended choice first where there are no buttons, and a reply of 1 picks it", async () => {
    const { requestId } = await askOperator({
      question: "Ship the release?",
      options: ["Ship it", "Hold"],
      recommendation: "Hold",
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
      channels: ["fakechan"],
    });
    expect((mocks.sendRuntimeChannelMessage.mock.calls.at(-1)?.[1] as { text: string }).text).toContain(
      "1. ✓ Hold\n2. Ship it",
    );

    await reply("fakechan", { content: "1", sessionKey: conversationOf("fakechan") });

    expect(getOperatorRequest(requestId)).toMatchObject({ status: "answered", answer: "Hold" });
  });

  // Each non-email channel's own reply construct, as its inbound mapping reports it in
  // `ReplyToId` (pinned in each extension: Telegram's reply_to_message, Slack's
  // thread_ts in threading.ts, WhatsApp's quoted stanza id, Discord's message
  // reference), against the id its send reported. Email is excluded under D-1211:
  // inbound mail never carries operator authority and cannot answer operator asks.
  const constructs = [
    { channel: "telegram", target: { chat_id: "5551212" }, conversationId: "5551212", sent: "10976", replyTo: "10976" },
    {
      channel: "slack",
      target: { user_id: "U0OPERATOR" },
      conversationId: "U0OPERATOR",
      sent: "1790427078.000100",
      replyTo: "1790427078.000100",
    },
    {
      channel: "whatsapp",
      target: { jid: "447700900123@s.whatsapp.net" },
      conversationId: "447700900123@s.whatsapp.net",
      sent: "3EB0C431D5E5A2B4F1",
      replyTo: "3EB0C431D5E5A2B4F1",
    },
    {
      channel: "discord",
      target: { user_id: "1100000000000000001" },
      conversationId: "user:1100000000000000001",
      sent: "1287654321098765432",
      replyTo: "1287654321098765432",
    },
  ];
  for (const construct of constructs) {
    it(`${construct.channel}: a native reply by the channel's own construct reaches the asking chat`, async () => {
      mocks.readOperatorChannelConfig.mockReturnValue({ channels: { [construct.channel]: [construct.target] } });
      mocks.sendRuntimeChannelMessage.mockImplementation(
        async (_api: unknown, params: { channel: string; to: string }) => ({
          ok: true,
          channel: params.channel,
          to: params.to,
          accountId: null,
          conversationId: params.to,
          messageId: construct.sent,
          sessionKey: conversationOf(params.channel),
        }),
      );
      const { requestId } = await askOperator({
        question: "ship the release?",
        source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
        channels: [construct.channel],
      });
      // A decoy question in the same conversation makes a plain reply ambiguous,
      // so only the native construct can pick the right one.
      mocks.sendRuntimeChannelMessage.mockImplementation(
        async (_api: unknown, params: { channel: string; to: string }) => ({
          ok: true,
          channel: params.channel,
          to: params.to,
          accountId: null,
          conversationId: params.to,
          messageId: "decoy-message",
          sessionKey: conversationOf(params.channel),
        }),
      );
      const decoy = await askOperator({
        question: "a different question",
        source: { kind: "agent", agentId: "main", sessionKey: "agent:main:aa:decoy" },
        channels: [construct.channel],
      });

      await hooks.inbound_claim.handler(
        {
          channel: construct.channel,
          content: "yes",
          conversationId: construct.conversationId,
          senderId: "op-1",
          messageId: freshMessageId(),
          metadata: { replyToMessageId: construct.replyTo },
        },
        {
          channelId: construct.channel,
          conversationId: construct.conversationId,
          sessionKey: conversationOf(construct.channel),
        },
      );

      expect(getOperatorRequest(requestId)).toMatchObject({
        status: "answered",
        answer: "yes",
        answeredVia: construct.channel,
      });
      expect(getOperatorRequest(decoy.requestId)?.status).toBe("pending");
      expect(delivered.map((turn) => turn.sessionKey)).toEqual([ASKING_CHAT]);
    });
  }

  it("email: a native In-Reply-To reply never answers an operator question (D-1211)", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({
      channels: { email: [{ address: "operator@example.com" }] },
    });
    mocks.sendRuntimeChannelMessage.mockImplementation(
      async (_api: unknown, params: { channel: string; to: string }) => ({
        ok: true,
        channel: params.channel,
        to: params.to,
        accountId: null,
        conversationId: params.to,
        messageId: "<a1b2.c3@example.com>",
        sessionKey: conversationOf(params.channel),
      }),
    );
    const { requestId } = await askOperator({
      question: "ship the release?",
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
      channels: ["email"],
    });

    const outcome = await hooks.inbound_claim.handler(
      {
        channel: "email",
        content: "yes",
        conversationId: "operator@example.com",
        senderId: "operator@example.com",
        messageId: freshMessageId(),
        metadata: { replyToMessageId: "a1b2.c3@example.com" },
      },
      {
        channelId: "email",
        conversationId: "operator@example.com",
        sessionKey: conversationOf("email"),
      },
    );

    expect(outcome).toEqual({ handled: false });
    expect(getOperatorRequest(requestId)?.status).toBe("pending");
    expect(delivered).toEqual([]);
  });

  it("treats a native reply after the notice window as ordinary chat", async () => {
    await notifyOperator({
      message: "the build is green",
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
      channels: ["telegram"],
    });
    const noticeMessageId = lastMessageId;
    // The window has passed and the sweep has run.
    const { getOrchestrationDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");
    getOrchestrationDb()
      .prepare("UPDATE operator_request_deliveries SET expiresAt = ?")
      .run(new Date(Date.now() - 1_000).toISOString());
    await timeoutPastDeadline();

    await reply("telegram", {
      content: "late thought",
      replyTo: noticeMessageId,
      sessionKey: conversationOf("telegram"),
    });

    expect(delivered).toEqual([]);
  });
});
