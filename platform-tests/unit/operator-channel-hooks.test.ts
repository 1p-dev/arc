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
// of `easy/plugin-sdk/easy-operator-channel` would be inert against them and
// the real store would read this machine's operator.json. Mocking the runtime
// modules covers the plugin registrar too, because the seam re-exports them.
vi.mock("../../runtime/src/flowdown/runtime/provider-events.js", () => ({
  emitProviderEvent: mocks.emitProviderEvent,
}));

vi.mock("../../runtime/src/channels/operator/store.js", () => ({
  readOperatorChannelConfig: mocks.readOperatorChannelConfig,
  writeOperatorChannelConfig: mocks.writeOperatorChannelConfig,
  resolveOperatorChannelConfigPaths: () => ({ canonical: "", legacy: "" }),
}));

vi.mock("../../runtime/src/projects/notification-projects.js", () => ({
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

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/easy-db/orchestration-store.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  getOperatorRequest,
  registerOperatorChannelAdapter,
  setOperatorConfigReader,
  setOperatorOutboundSender,
} from "../../runtime/src/channels/operator/registry.js";
import type { OperatorChannelReturnAdapter } from "../../runtime/src/channels/operator/adapters/contract.js";
import {
  installOperatorChatBridge,
  type OperatorChatBridge,
} from "../../runtime/src/channels/operator/request-entries.js";
import { setupOperatorChannel } from "../../runtime/src/channels/operator/setup.js";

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
  hooks = install();
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  clearOperatorChannelAdapters();
  try {
    nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

describe("the hooks the operator channel installs (C1, C2)", () => {
  it("registers exactly inbound_claim and message_received, both at priority 100", () => {
    expect(Object.keys(hooks).toSorted()).toEqual(["inbound_claim", "message_received"]);
    expect(hooks.inbound_claim.opts).toEqual({ priority: 100 });
    expect(hooks.message_received.opts).toEqual({ priority: 100 });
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
    registerOperatorChannelAdapter(
      matchingAdapter("telegram", { matched: true, requestId, answer: "yes" }),
    );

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
    expect(await inbound({ channel: "telegram", content: "x", messageId: freshMessageId() })).toEqual(
      { handled: false },
    );
    expect(mocks.isConversationLocked).not.toHaveBeenCalled();
  });

  it("swallows an adapter that throws and leaves the turn unclaimed", async () => {
    registerOperatorChannelAdapter({
      id: "telegram",
      enabled: () => true,
      onInbound: vi.fn().mockRejectedValue(new Error("adapter exploded")),
    } as never);

    expect(await inbound({ channel: "telegram", content: "x", messageId: freshMessageId() })).toEqual(
      { handled: false },
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "[operator-channel] inbound_claim error: adapter exploded",
    );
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
    expect(logger.info).toHaveBeenCalledWith(
      "[operator-channel] channel.message claimed by flow(s): greeter, triage",
    );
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

    expect(await inbound({ channel: "telegram", content: "x", messageId: freshMessageId() })).toEqual(
      { handled: false },
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "[operator-channel] channel.message dispatch failed: dispatcher down",
    );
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

  beforeEach(() => {
    delivered = [];
    appended = [];
    sends = 0;
    lastMessageId = "";
    uninstall = installOperatorChatBridge({
      appendPassive: async (params) => {
        appended.push(params);
      },
      deliverTurn: async (params) => {
        delivered.push(params);
      },
      chatTitle: (sessionKey) => (sessionKey === ASKING_CHAT ? "Release checklist" : undefined),
    });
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
        idempotencyKey: `operator-request:${requestId}:routed:${conversationOf(channel)}`,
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
});
