import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import * as flowProviderRuntime from "../../gateway/player-one-registrations/flowProviderRuntime.js";
import * as flowTriggerRuntime from "../../gateway/player-one-registrations/flowTriggerRuntime.js";
import type { PlayerOnePluginApi } from "../../plugins/types.js";
import * as flowList from "../list.js";
import { emitProviderEvent } from "../runtime/provider-events.js";
import * as triggerFire from "../runtime/trigger-fire.js";
import * as providerRegistry from "../store/provider-registry.js";
import type { FlowProvider } from "../store/provider-registry.js";
import type { FlowTriggerSubscription } from "../store/trigger-registry.js";
import * as channelProviderReconciler from "./channel-provider-reconciler.js";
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
    nextFireAt: null,
    ...overrides,
  };
}

type MethodHandler = (args: {
  params?: Record<string, unknown>;
  respond: (ok: boolean, payload?: unknown) => void;
}) => Promise<void> | void;

function mountDispatchChannelMethod(cfg: Partial<PlayerOneConfig> = {}): MethodHandler {
  let handler: MethodHandler | undefined;
  const api = {
    config: cfg as PlayerOneConfig,
    logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
    on: vi.fn(),
    registerGatewayMethod(name: string, fn: MethodHandler) {
      if (name === "flowdown.dispatch_channel_event") {
        handler = fn;
      }
    },
  } as unknown as PlayerOnePluginApi;
  flowTriggerRuntime.registerFlowTriggerGateway(api);
  if (!handler) {
    throw new Error("flowdown.dispatch_channel_event was not registered");
  }
  return handler;
}

describe("channel.message flow trigger echo, bot, and fire-rate guards", () => {
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "PLAYER_ONE_CHANNEL_TRIGGER_MAX_PER_CONVERSATION",
    "PLAYER_ONE_CHANNEL_TRIGGER_MAX_PER_SUBSCRIPTION",
    "PLAYER_ONE_CHANNEL_TRIGGER_WINDOW_MS",
  ];

  beforeEach(() => {
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    resetChannelTriggerGuardsForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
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
    expect(channelEventMatches(defaultSub, botMsg!)).toBe(false);
    expect(channelEventMatches(optInSub, botMsg!)).toBe(true);
  });

  it("enforces operator-configurable per-conversation and per-subscription fire-rate caps and resumes after the window", async () => {
    let now = 500_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const sub = makeSubscription();
    vi.spyOn(flowList, "getAllFlowTriggerSubscriptions").mockResolvedValue([sub]);
    const fireSpy = vi.spyOn(triggerFire, "fireCompiledTrigger").mockResolvedValue({ ok: true, runId: "run-ok" });

    const handler = mountDispatchChannelMethod({
      channels: {
        defaults: {
          triggerRateLimit: { maxPerConversation: 2, maxPerSubscription: 3, windowMs: 60_000 },
        },
      },
    });

    const dispatch = async (chatId: string) => {
      let payload: Record<string, unknown> | undefined;
      await handler({
        params: {
          message: {
            channel: "telegram",
            accountId: "main",
            chatId,
            senderId: "user-1",
            messageType: "text",
            text: "hi",
          },
        },
        respond: (_ok, data) => {
          payload = data as Record<string, unknown>;
        },
      });
      return payload as { report: { fired: number; outcomes: Array<{ error?: string }> } };
    };

    // Two fires in chat A succeed; third hits per-conversation cap.
    expect((await dispatch("telegram:chat-a")).report.fired).toBe(1);
    expect((await dispatch("telegram:chat-a")).report.fired).toBe(1);
    const convBlocked = await dispatch("telegram:chat-a");
    expect(convBlocked.report.fired).toBe(0);
    expect(convBlocked.report.outcomes[0]?.error).toBe("conversation_rate_limited");

    // Chat B gets one fire (total 3 across subscription), then hits per-subscription cap.
    expect((await dispatch("telegram:chat-b")).report.fired).toBe(1);
    const subBlocked = await dispatch("telegram:chat-b");
    expect(subBlocked.report.fired).toBe(0);
    expect(subBlocked.report.outcomes[0]?.error).toBe("subscription_rate_limited");
    expect(fireSpy).toHaveBeenCalledTimes(3);

    // Env override raises the cap immediately without changing the flow.
    process.env.PLAYER_ONE_CHANNEL_TRIGGER_MAX_PER_CONVERSATION = "20";
    process.env.PLAYER_ONE_CHANNEL_TRIGGER_MAX_PER_SUBSCRIPTION = "50";
    expect((await dispatch("telegram:chat-a")).report.fired).toBe(1);
    delete process.env.PLAYER_ONE_CHANNEL_TRIGGER_MAX_PER_CONVERSATION;
    delete process.env.PLAYER_ONE_CHANNEL_TRIGGER_MAX_PER_SUBSCRIPTION;

    // After the original window passes, chat A resumes automatically.
    now += 60_001;
    expect((await dispatch("telegram:chat-a")).report.fired).toBe(1);
  });

  it("applies channels.defaults.triggerRateLimit on the provider-events path and through flow.events.emit", async () => {
    const provider: FlowProvider = {
      id: "channel-message-telegram-main",
      name: "channel-message-telegram-main",
      workspaceId: "ws-1",
      providerPath: "/ws/providers/telegram/PROVIDER.md",
      state: "active",
      manifest: {
        name: "channel-message-telegram-main",
        eventTypes: ["channel.message"],
      },
      registeredAt: 1,
      updatedAt: 1,
      lastError: null,
      disabledReason: null,
    } as unknown as FlowProvider;

    const sub = makeSubscription({
      id: "sub_provider_cfg_1",
      subscriptionId: "sub_provider_cfg_1",
      declaration: {
        type: "event",
        eventType: "channel.message",
        providerId: provider.id,
        filter: { source: "channel", channel: "telegram", accountId: "main", from: ["*"] },
      },
    });

    vi.spyOn(channelProviderReconciler, "startChannelProviderReconciler").mockImplementation(() => {});
    vi.spyOn(providerRegistry, "discoverFlowProviders").mockResolvedValue([provider]);
    vi.spyOn(providerRegistry, "getFlowProvider").mockReturnValue(provider);
    let eventSeq = 0;
    vi.spyOn(providerRegistry, "recordFlowProviderEvent").mockImplementation(
      (input) =>
        ({
          id: `evt_${++eventSeq}`,
          providerId: input.providerId,
          type: input.type,
          payload: input.payload,
          state: input.state,
          droppedReason: input.droppedReason ?? null,
          matchedFlowNames: [],
          startedRunIds: [],
          createdAt: 1,
        }) as unknown as ReturnType<typeof providerRegistry.recordFlowProviderEvent>,
    );
    vi.spyOn(providerRegistry, "updateFlowProviderEventDispatch").mockImplementation(
      (input) =>
        ({
          id: input.eventId,
          matchedFlowNames: input.matchedFlowNames,
          startedRunIds: input.startedRunIds,
          droppedReason: input.droppedReason ?? null,
        }) as unknown as ReturnType<typeof providerRegistry.updateFlowProviderEventDispatch>,
    );
    vi.spyOn(flowList, "getAllFlowTriggerSubscriptions").mockResolvedValue([sub]);
    const fireSpy = vi.spyOn(triggerFire, "fireCompiledTrigger").mockResolvedValue({ ok: true, runId: "run-prov-1" });

    const cfg: PlayerOneConfig = {
      channels: {
        defaults: {
          triggerRateLimit: { maxPerConversation: 1, maxPerSubscription: 2, windowMs: 60_000 },
        },
      },
    };

    const emitMsg = (chatId: string) =>
      emitProviderEvent({
        providerId: provider.id,
        type: "channel.message",
        payload: {
          message: {
            channel: "telegram",
            accountId: "main",
            chatId,
            senderId: "user-1",
            messageType: "text",
            text: "hello",
          },
        },
        cfg,
      });

    // 1st message in chat-1 fires; 2nd hits config maxPerConversation=1.
    const first = await emitMsg("telegram:chat-1");
    expect(first.startedRunIds).toEqual(["run-prov-1"]);
    expect(first.droppedReason).toBeNull();

    const second = await emitMsg("telegram:chat-1");
    expect(second.startedRunIds).toEqual([]);
    expect(second.droppedReason).toBe("conversation_rate_limited");

    // 1st message in chat-2 fires (total 2 for subscription); via flow.events.emit RPC, api.config is forwarded so chat-3 hits maxPerSubscription=2.
    const third = await emitMsg("telegram:chat-2");
    expect(third.startedRunIds).toEqual(["run-prov-1"]);

    let emitRpcHandler: MethodHandler | undefined;
    const providerApi = {
      config: cfg,
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
      registerGatewayMethod(name: string, fn: MethodHandler) {
        if (name === "flow.events.emit") {
          emitRpcHandler = fn;
        }
      },
    } as unknown as PlayerOnePluginApi;
    flowProviderRuntime.registerFlowProviderGateway(providerApi);
    expect(emitRpcHandler).toBeDefined();

    let rpcPayload: { event?: { startedRunIds?: string[]; droppedReason?: string | null } } | undefined;
    await emitRpcHandler!({
      params: {
        providerId: provider.id,
        type: "channel.message",
        payload: {
          message: {
            channel: "telegram",
            accountId: "main",
            chatId: "telegram:chat-3",
            senderId: "user-1",
            messageType: "text",
            text: "hello",
          },
        },
      },
      respond: (_ok, data) => {
        rpcPayload = data as typeof rpcPayload;
      },
    });

    expect(rpcPayload?.event?.startedRunIds).toEqual([]);
    expect(rpcPayload?.event?.droppedReason).toBe("subscription_rate_limited");
    expect(fireSpy).toHaveBeenCalledTimes(2);
  });
});
