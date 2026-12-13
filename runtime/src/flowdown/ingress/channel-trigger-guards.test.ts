import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { dispatchChannelEvent } from "../../gateway/player-one-registrations/flowTriggerRuntime.js";
import type { PlayerOnePluginApi } from "../../plugins/types.js";
import type { FlowTriggerSubscription } from "../store/trigger-registry.js";
import {
  clearProvisionalFlowChannelOutboundText,
  recordFlowChannelOutbound,
  resetChannelTriggerGuardsForTests,
} from "./channel-trigger-guards.js";
import { channelEventMatches, normaliseMessageReceivedEvent } from "./trigger-matching.js";

function makeSubscription(overrides: Partial<FlowTriggerSubscription> = {}): FlowTriggerSubscription {
  return {
    id: "sub_chan_1",
    subscriptionId: "sub_chan_1",
    workspaceId: "ws-1",
    flowName: "support-reply",
    flowPath: "/ws/flows/support/FLOW.md",
    type: "event",
    state: "active",
    declaration: {
      type: "event",
      eventType: "channel.message",
      filter: {
        source: "channel",
        channel: "telegram",
        accountId: "main",
        from: ["*"],
      },
    },
    registeredAt: 1,
    fireCount: 0,
    ...overrides,
  };
}

function makeApi(cfg: Partial<PlayerOneConfig> = {}): PlayerOnePluginApi {
  return {
    config: cfg as PlayerOneConfig,
    logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
  } as unknown as PlayerOnePluginApi;
}

describe("channel.message flow trigger echo, bot, and fire-rate guards", () => {
  beforeEach(() => {
    resetChannelTriggerGuardsForTests();
  });

  it("suppresses self-echoes by outbound messageId, fromMe flag, and un-ID'd outbound text without blocking distinct human replies", () => {
    const sub = makeSubscription();

    // 1. Exact messageId echo recorded from flow channel_send.
    recordFlowChannelOutbound({
      channel: "telegram",
      accountId: "main",
      chatId: "telegram:12345",
      text: "Hello from flow",
      messageId: "msg-out-1",
    });
    expect(
      channelEventMatches(sub, {
        channel: "telegram",
        accountId: "main",
        chatId: "telegram:12345",
        senderId: "user-1",
        messageId: "msg-out-1",
        messageType: "text",
        text: "Hello from flow",
      }),
    ).toBe(false);

    // A distinct human message with a different messageId passes normally.
    expect(
      channelEventMatches(sub, {
        channel: "telegram",
        accountId: "main",
        chatId: "telegram:12345",
        senderId: "user-1",
        messageId: "msg-human-2",
        messageType: "text",
        text: "Hello from flow",
      }),
    ).toBe(true);

    // 2. Self-originating fromMe flag (either top-level or via normalised metadata).
    const normalisedFromMe = normaliseMessageReceivedEvent(
      { channel: "telegram", content: "echo", metadata: { fromMe: true, accountId: "main", chatId: "12345" } },
      {},
    );
    expect(normalisedFromMe?.fromMe).toBe(true);
    expect(channelEventMatches(sub, normalisedFromMe!)).toBe(false);

    // 3. Un-ID'd outbound send suppresses an immediate text echo, then clears once a real messageId arrives.
    recordFlowChannelOutbound({
      channel: "telegram",
      accountId: "main",
      chatId: "12345",
      text: "Status updated",
    });
    expect(
      channelEventMatches(sub, {
        channel: "telegram",
        accountId: "main",
        chatId: "telegram:12345",
        senderId: "user-1",
        messageType: "text",
        text: "Status updated",
      }),
    ).toBe(false);

    clearProvisionalFlowChannelOutboundText({
      channel: "telegram",
      accountId: "main",
      chatId: "12345",
      text: "Status updated",
    });
    expect(
      channelEventMatches(sub, {
        channel: "telegram",
        accountId: "main",
        chatId: "telegram:12345",
        senderId: "user-1",
        messageId: "msg-human-3",
        messageType: "text",
        text: "Status updated",
      }),
    ).toBe(true);
  });

  it("filters bot-authored messages by default and honours explicit allowBots opt-in", () => {
    const defaultSub = makeSubscription();
    const optInSub = makeSubscription({
      id: "sub_chan_bots",
      declaration: {
        type: "event",
        eventType: "channel.message",
        filter: { source: "channel", channel: "telegram", accountId: "main", from: ["*"], allowBots: true },
      },
    });

    const botMsg = normaliseMessageReceivedEvent(
      {
        channel: "telegram",
        content: "automated ping",
        isFromBot: true,
        metadata: { accountId: "main", chatId: "12345", senderId: "bot-9" },
      },
      {},
    );
    expect(botMsg?.isFromBot).toBe(true);
    expect(channelEventMatches(defaultSub, botMsg!)).toBe(false);
    expect(channelEventMatches(optInSub, botMsg!)).toBe(true);
  });

  it("enforces operator-configurable per-conversation and per-subscription fire-rate caps and resumes after the window", async () => {
    let now = 500_000;
    const sub = makeSubscription();
    const fireTrigger = vi.fn(async () => ({ ok: true, runId: "run-ok" }));
    const api = makeApi({
      channels: {
        defaults: {
          triggerRateLimit: { maxPerConversation: 2, maxPerSubscription: 3, windowMs: 60_000 },
        },
      },
    });

    const dispatch = (chatId: string, env: NodeJS.ProcessEnv = {}) =>
      dispatchChannelEvent(
        api,
        {
          channel: "telegram",
          accountId: "main",
          chatId,
          senderId: "user-1",
          messageType: "text",
          text: "hi",
        },
        "message_received",
        {
          getSubscriptions: async () => [sub],
          fireTrigger,
          now: () => now,
          env,
        },
      );

    // Two fires in chat A succeed; third hits per-conversation cap.
    expect((await dispatch("telegram:chat-a")).report.fired).toBe(1);
    expect((await dispatch("telegram:chat-a")).report.fired).toBe(1);
    const convBlocked = await dispatch("telegram:chat-a");
    expect(convBlocked.report.fired).toBe(0);
    expect((convBlocked.report.outcomes as Array<{ error?: string }>)[0]?.error).toBe("conversation_rate_limited");

    // Chat B still gets one fire (total 3 across subscription), then hits per-subscription cap.
    expect((await dispatch("telegram:chat-b")).report.fired).toBe(1);
    const subBlocked = await dispatch("telegram:chat-b");
    expect(subBlocked.report.fired).toBe(0);
    expect((subBlocked.report.outcomes as Array<{ error?: string }>)[0]?.error).toBe("subscription_rate_limited");
    expect(fireTrigger).toHaveBeenCalledTimes(3);

    // Env override raises the cap immediately without changing the flow.
    const envRaised = await dispatch("telegram:chat-a", {
      PLAYER_ONE_CHANNEL_TRIGGER_MAX_PER_CONVERSATION: "20",
      PLAYER_ONE_CHANNEL_TRIGGER_MAX_PER_SUBSCRIPTION: "50",
    });
    expect(envRaised.report.fired).toBe(1);

    // After the original window passes, chat A resumes automatically.
    now += 60_001;
    expect((await dispatch("telegram:chat-a")).report.fired).toBe(1);
  });
});
