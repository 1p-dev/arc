import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The flow bridge the operator hooks also feed is not under test here, and
// with no flow subscribed it only answers "provider not found".
vi.mock("../../../src/flowdown/runtime/provider-events.js", () => ({
  emitProviderEvent: vi.fn(async () => ({ matchedFlowNames: [] })),
}));

import type { FinalizedMsgContext } from "../../../src/auto-reply/templating.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  getOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
} from "../../../src/channels/operator/registry.js";
import { installOperatorChatBridge } from "../../../src/channels/operator/request-entries.js";
import { setupOperatorChannel } from "../../../src/channels/operator/setup.js";
import {
  listChannelMessageCapabilitiesForChannel,
  resolveMessageActionDiscoveryForPlugin,
} from "../../../src/channels/plugins/message-action-discovery.js";
import { dispatchChannelMessageAction } from "../../../src/channels/plugins/message-action-dispatch.js";
import {
  closeOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../../src/player-one-db/orchestration-store.js";
import { initializeGlobalHookRunner, resetGlobalHookRunner } from "../../../src/plugins/hook-runner-global.js";
import { createEmptyPluginRegistry } from "../../../src/plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../../src/plugins/runtime.js";
import { createRuntimeChannel } from "../../../src/plugins/runtime/runtime-channel.js";
import { createRuntimeConfig } from "../../../src/plugins/runtime/runtime-config.js";
import { devFakeChannelPlugin } from "./channel.js";
import { injectDevFakeInbound, parseDevFakeInboundParams, type DevFakeInboundRuntime } from "./inbound.js";
import { createDevFakeOutbox, getDevFakeOutbox } from "./outbox.js";

/**
 * The fake operator speaks on the path a real channel's message takes.
 *
 * The end-to-end cases run the real pieces with no operator-specific seam: the
 * operator channel's registrar and its hooks (`channels/operator/setup.ts`),
 * the gateway's session-aware outbound send (`sendConversationMessage`, through
 * the plugin runtime every channel gets), the channel reply dispatcher with
 * `dispatchReplyFromConfig` firing the `inbound_claim` hook, and the fake
 * channel registered in the active plugin registry like any channel. The
 * operator chat bridge carries the gateway's own button and edit wiring
 * (`gateway/server.impl.ts`: the channel's message-tool discovery and its `edit`
 * action); its two session writers only record where they would write. Only
 * the agent's model call is replaced, by the dispatcher's own `replyResolver`.
 */

describe("the fake operator's message kinds", () => {
  it("takes plain text, a native reply and a button press, and refuses a malformed one", () => {
    const outbox = createDevFakeOutbox("abc123");
    const asked = outbox.record({
      conversationId: "operator",
      text: "Deploy?",
      buttons: [{ id: "opr:op_1:0", label: "Ship" }],
      via: "outbound",
    });

    expect(parseDevFakeInboundParams({ kind: "text", text: "hello" }, outbox)).toMatchObject({
      ok: true,
      request: { kind: "text", text: "hello", conversationId: "operator", senderId: "operator", accountId: "default" },
    });
    expect(
      parseDevFakeInboundParams({ kind: "reply", text: "yes", replyToMessageId: asked.messageId }, outbox),
    ).toMatchObject({ ok: true, request: { kind: "reply", replyToMessageId: asked.messageId } });

    // As on Telegram, a press is an ordinary message whose text is the
    // button's value; nothing marks it as a reply.
    const press = parseDevFakeInboundParams(
      { kind: "button", messageId: asked.messageId, buttonId: "opr:op_1:0" },
      outbox,
    );
    expect(press).toMatchObject({
      ok: true,
      request: { kind: "button", text: "opr:op_1:0", buttonId: "opr:op_1:0", pressedMessageId: asked.messageId },
    });
    expect(press.ok && press.request.replyToMessageId).toBeFalsy();

    expect(parseDevFakeInboundParams({ kind: "shout", text: "x" }, outbox)).toMatchObject({ ok: false });
    expect(parseDevFakeInboundParams({ kind: "text" }, outbox)).toMatchObject({ ok: false });
    expect(parseDevFakeInboundParams({ kind: "reply", text: "x" }, outbox)).toMatchObject({ ok: false });
    expect(
      parseDevFakeInboundParams({ kind: "button", messageId: asked.messageId, buttonId: "opr:op_1:9" }, outbox),
    ).toMatchObject({ ok: false, error: expect.stringContaining("buttons: opr:op_1:0") });
    expect(parseDevFakeInboundParams({ kind: "button", messageId: "dfc-x-1", buttonId: "yes" }, outbox)).toMatchObject({
      ok: false,
      error: expect.stringContaining("no message"),
    });
  });
});

type HookEntry = { handler: (event: unknown, ctx?: unknown) => unknown; priority?: number };

const ASKING_CHAT = "agent:main:release-chat";
const source = { kind: "agent" as const, agentId: "main", sessionKey: ASKING_CHAT };

describe("the normal channel path, end to end", () => {
  let tmpDir: string;
  let seen: FinalizedMsgContext[];
  let runtime: DevFakeInboundRuntime;
  let deliveredToChats: string[];
  let uninstallBridge: () => void;
  const log = { info: vi.fn(), warn: vi.fn() };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dev-fake-channel-"));
    setOrchestrationDbPathForTests(path.join(tmpDir, "orchestration.db"));
    getDevFakeOutbox().reset();
    seen = [];
    deliveredToChats = [];

    const channel = createRuntimeChannel();
    const config = createRuntimeConfig();

    // The operator channel's registrar, exactly as the gateway installs it.
    const hooks: Record<string, HookEntry> = {};
    clearOperatorChannelAdapters();
    setupOperatorChannel({
      id: "team-orchestration",
      name: "Job Orchestration",
      source: "core",
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      runtime: { channel, config },
      on: (name: string, handler: HookEntry["handler"], opts?: { priority?: number }) => {
        hooks[name] = { handler, priority: opts?.priority };
      },
    } as never);
    setOperatorConfigReader(() => ({
      channels: { "dev-fake-channel": [{ to: "operator", label: "fake operator" }] },
      routing: { default: ["dev-fake-channel"] },
    }));

    // The fake channel in the active registry, and the operator hooks on the
    // global runner, as the plugin loader leaves them on a development box.
    const registry = createEmptyPluginRegistry();
    registry.channels.push({ pluginId: "dev-fake-channel", plugin: devFakeChannelPlugin as never, source: "test" });
    for (const [hookName, entry] of Object.entries(hooks)) {
      registry.typedHooks.push({
        pluginId: "team-orchestration",
        hookName: hookName as never,
        handler: entry.handler as never,
        priority: entry.priority,
        source: "test",
      });
    }
    setActivePluginRegistry(registry);
    initializeGlobalHookRunner(registry);

    uninstallBridge = installOperatorChatBridge({
      appendPassive: async (params) => {
        deliveredToChats.push(params.sessionKey);
      },
      deliverTurn: async (params) => {
        deliveredToChats.push(params.sessionKey);
      },
      chatTitle: () => undefined,
      channelHasButtons: (channelId, accountId) => {
        const capabilities = listChannelMessageCapabilitiesForChannel({
          cfg: {},
          channel: channelId,
          accountId: accountId ?? null,
        });
        return capabilities.includes("buttons") || capabilities.includes("interactive");
      },
      editMessage: async ({ channel: channelId, accountId, conversationId, messageId, text }) => {
        const offersEdit = resolveMessageActionDiscoveryForPlugin({
          pluginId: devFakeChannelPlugin.id,
          actions: devFakeChannelPlugin.actions,
          context: { cfg: {}, accountId: accountId ?? null },
          includeActions: true,
        }).actions.includes("edit");
        if (channelId !== devFakeChannelPlugin.id || !offersEdit) {
          return false;
        }
        const result = await dispatchChannelMessageAction({
          channel: channelId,
          action: "edit",
          cfg: {},
          accountId: accountId ?? null,
          params: { to: conversationId, messageId, message: text },
        });
        return result !== null;
      },
      warn: vi.fn(),
    });

    runtime = {
      config,
      channel: {
        routing: channel.routing,
        session: channel.session,
        reply: {
          resolveEnvelopeFormatOptions: channel.reply.resolveEnvelopeFormatOptions,
          formatAgentEnvelope: channel.reply.formatAgentEnvelope,
          finalizeInboundContext: channel.reply.finalizeInboundContext,
          dispatchReplyWithBufferedBlockDispatcher: (params) =>
            channel.reply.dispatchReplyWithBufferedBlockDispatcher({
              ...params,
              replyResolver: async (ctx) => {
                seen.push(ctx as FinalizedMsgContext);
                return { text: "Noted." };
              },
            }),
        },
      },
    };
  });

  afterEach(() => {
    uninstallBridge();
    resetGlobalHookRunner();
    resetPluginRuntimeStateForTest();
    setOperatorConfigReader(null);
    setOperatorOutboundSender(null);
    clearOperatorChannelAdapters();
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function speak(params: Record<string, unknown>) {
    const parsed = parseDevFakeInboundParams(params);
    if (!parsed.ok) {
      throw new Error(parsed.error);
    }
    const { accepted, done } = await injectDevFakeInbound({ request: parsed.request, runtime, log });
    await done;
    return accepted;
  }

  it("delivers an operator ask into the outbox through the gateway's session-aware send", async () => {
    const { requestId, notifiedChannels } = await askOperator({ question: "Ship the release?", source });

    expect(notifiedChannels).toContain("dev-fake-channel");
    const [sent] = getDevFakeOutbox().list().messages;
    // No choices, and still "Explain more": the platform adds it to every question a chat asked.
    expect(sent).toMatchObject({
      conversationId: "operator",
      via: "outbound",
      buttons: [{ id: `opx:${requestId}`, label: "Explain more" }],
    });
    expect(sent.text).toContain("Ship the release?");
    expect(getOperatorRequest(requestId)?.status).toBe("pending");
  });

  it("answers the ask it natively replies to, sends the answer to the chat that asked, and marks the message settled", async () => {
    const first = await askOperator({ question: "Ship the release?", source });
    const second = await askOperator({ question: "Rotate the keys?", source });
    const [firstMessage] = getDevFakeOutbox().list().messages;

    const accepted = await speak({ kind: "reply", text: "yes, ship it", replyToMessageId: firstMessage.messageId });

    // Two asks are pending, so only the native reply can pick the first.
    expect(getOperatorRequest(first.requestId)).toMatchObject({
      status: "answered",
      answer: "yes, ship it",
      answeredVia: "dev-fake-channel",
    });
    expect(getOperatorRequest(second.requestId)?.status).toBe("pending");
    expect(deliveredToChats).toContain(ASKING_CHAT);
    await vi.waitFor(() => expect(getDevFakeOutbox().get(firstMessage.messageId)?.text).toContain("✅ yes, ship it"));

    // The same message still ran as an ordinary turn in the channel's own chat.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      Provider: "dev-fake-channel",
      Surface: "dev-fake-channel",
      OriginatingChannel: "dev-fake-channel",
      OriginatingTo: "dev-fake-channel:operator",
      ReplyToId: firstMessage.messageId,
      MessageSid: accepted.messageId,
      SessionKey: accepted.sessionKey,
    });
    expect(accepted.sessionKey).toBe("agent:main:dev-fake-channel:default:direct:operator");
    expect(accepted.replyTargetKnown).toBe(true);

    // Its reply came back out through the channel.
    const replies = getDevFakeOutbox()
      .list()
      .messages.filter((message) => message.via === "reply");
    expect(replies.map((message) => [message.conversationId, message.text])).toEqual([["operator", "Noted."]]);
  });

  it("offers a question's choices as buttons, answers with the pressed choice, and takes the buttons away once settled", async () => {
    const other = await askOperator({ question: "Rotate the keys?", source });
    const { requestId } = await askOperator({ question: "Deploy?", options: ["Ship", "Hold"], source });
    const deployMessage = getDevFakeOutbox()
      .list()
      .messages.find((message) => message.text.includes("Deploy?"))!;
    expect(deployMessage.buttons).toEqual([
      { id: `opr:${requestId}:0`, label: "Ship" },
      { id: `opr:${requestId}:1`, label: "Hold" },
      { id: `opx:${requestId}`, label: "Explain more" },
    ]);

    await speak({ kind: "button", messageId: deployMessage.messageId, buttonId: `opr:${requestId}:1` });

    expect(getOperatorRequest(requestId)).toMatchObject({ status: "answered", answer: "Hold" });
    expect(getOperatorRequest(other.requestId)?.status).toBe("pending");
    expect(deliveredToChats).toContain(ASKING_CHAT);
    // A press answers; it is not something to say to the channel's agent.
    expect(seen).toHaveLength(0);
    await vi.waitFor(() =>
      expect(getDevFakeOutbox().get(deployMessage.messageId)).toMatchObject({
        text: expect.stringContaining("✅ Hold"),
        buttons: [],
      }),
    );
    // Once settled, the press can no longer be made.
    expect(
      parseDevFakeInboundParams({ kind: "button", messageId: deployMessage.messageId, buttonId: `opr:${requestId}:0` }),
    ).toMatchObject({ ok: false });
  });

  // Frank, 26 Nov 2026: "Explain more" is not an answer.
  it("asks the chat that asked to explain when Explain more is pressed, and leaves the question open", async () => {
    const { requestId } = await askOperator({ question: "Deploy?", options: ["Ship", "Hold"], source });
    const [message] = getDevFakeOutbox().list().messages;

    await speak({ kind: "button", messageId: message.messageId, buttonId: `opx:${requestId}` });

    expect(getOperatorRequest(requestId)).toMatchObject({ status: "pending", explainRequestedAt: expect.any(String) });
    expect(deliveredToChats).toContain(ASKING_CHAT);
    // A press is not something to say to the channel's agent, and the question keeps its buttons.
    expect(seen).toHaveLength(0);
    expect(getDevFakeOutbox().get(message.messageId)?.buttons).toHaveLength(3);
  });

  it("answers the sole pending ask with a plain message", async () => {
    const { requestId } = await askOperator({ question: "Ship it?", source });

    await speak({ kind: "text", text: "go ahead" });

    expect(getOperatorRequest(requestId)).toMatchObject({ status: "answered", answer: "go ahead" });
    expect(seen[0]).not.toHaveProperty("ReplyToId");
  });

  it("leaves every ask pending when a plain message cannot say which of two it answers", async () => {
    const first = await askOperator({ question: "Ship it?", source });
    const second = await askOperator({ question: "Rotate?", source });

    await speak({ kind: "text", text: "yes" });

    expect(getOperatorRequest(first.requestId)?.status).toBe("pending");
    expect(getOperatorRequest(second.requestId)?.status).toBe("pending");
    // It is still an ordinary message to the channel's agent.
    expect(seen).toHaveLength(1);
  });
});
