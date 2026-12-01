/**
 * Tests for the shared messaging-plugin notification channel adapter (D11, N-02):
 *   - derives all 7 D11 declarations strictly from ChannelPlugin metadata
 *   - gates "buttons" on outbound.sendPayload (prevents false positives like Mattermost)
 *   - derives canUpdate from describeMessageTool().actions.includes("edit")
 *   - marks setupless plugins as hidden (excluded from default pickers, still resolvable)
 *   - keeps canDeliverNow strictly synchronous even when config.isConfigured is async
 *   - supports per-account button discovery during multi-target delivery
 *   - integrates end-to-end with askOperator / deliverToChannels / respondToOperatorRequest
 *     including case-insensitive email address matching and Discord user_id resolution
 *   - verifies no messaging channel id literals appear in notification core code
 */
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  askOperator,
  clearOperatorChannelAdapters,
  findOperatorRequestForNativeReply,
  getOperatorRequest,
  isConfiguredOperatorChannelTarget,
  operatorTargetAddress,
  respondToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "../channels/operator/registry.js";
import type { ChannelPlugin } from "../channels/plugins/types.plugin.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { ChannelRuntimeSnapshot } from "../gateway/server-channels.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import {
  clearNotificationChannelsForTests,
  createMessagingNotificationChannel,
  getNotificationChannel,
  listNotificationChannelDeclarations,
  readNotificationChannelDeclaration,
  registerMessagingNotificationChannels,
  type MessagingNotificationHost,
  type MessagingNotificationSendParams,
} from "./index.js";

function makePlugin(overrides: Partial<ChannelPlugin> & { id: string }): ChannelPlugin {
  return {
    meta: {
      id: overrides.id,
      label: overrides.meta?.label ?? overrides.id,
      selectionLabel: overrides.meta?.label ?? overrides.id,
      docsPath: `/channels/${overrides.id}`,
      blurb: overrides.meta?.blurb ?? `${overrides.id} channel`,
      ...overrides.meta,
    },
    capabilities: {
      chatTypes: ["direct"],
      ...overrides.capabilities,
    },
    config: {
      listAccountIds: () => ["default"],
      resolveAccount: () => ({ accountId: "default" }),
      ...overrides.config,
    },
    outbound: {
      deliveryMode: "direct",
      sendText: async () => ({ channel: overrides.id, messageId: "m-1" }),
      ...overrides.outbound,
    },
    ...overrides,
  } as ChannelPlugin;
}

describe("messaging-plugin notification channel adapter", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "notif-msg-adapter-"));
    setOrchestrationDbPathForTests(nodePath.join(tmpDir, "test.db"));
    clearNotificationChannelsForTests();
    clearOperatorChannelAdapters();
    setOperatorConfigReader(null);
    setOperatorOutboundSender(null);
  });

  afterEach(() => {
    clearNotificationChannelsForTests();
    clearOperatorChannelAdapters();
    setOperatorConfigReader(null);
    setOperatorOutboundSender(null);
    stopOperatorDeadlineTimer();
    closeOrchestrationDb();
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("derives all 7 D11 declarations from plugin metadata, message-tool discovery, and outbound hooks", () => {
    const richPlugin = makePlugin({
      id: "chat-rich",
      meta: {
        id: "chat-rich",
        label: "Rich Chat",
        selectionLabel: "Rich Chat",
        docsPath: "/c",
        blurb: "Full featured",
      },
      capabilities: { chatTypes: ["direct"], reply: true, edit: false },
      outbound: {
        deliveryMode: "direct",
        chunkerMode: "markdown",
        sendText: async () => ({ channel: "chat-rich", messageId: "m" }),
        sendPayload: async () => ({ channel: "chat-rich", messageId: "m" }),
      },
      messaging: {
        notificationAddressFields: [{ key: "chat_id", label: "Chat ID", placeholder: "12345" }],
      },
      actions: {
        describeMessageTool: () => ({ actions: ["send", "edit"], capabilities: ["buttons"] }),
      },
    });

    const host: MessagingNotificationHost = {
      getConfig: () => ({}) as PlayerOneConfig,
      send: async () => ({ ok: true }),
    };

    const channel = createMessagingNotificationChannel(richPlugin, host);
    const decl = channel.declare();
    expect(decl).toEqual({
      id: "chat-rich",
      label: "Rich Chat",
      description: "Full featured",
      addressing: {
        kind: "configured",
        fields: [{ key: "chat_id", label: "Chat ID", placeholder: "12345" }],
        multiple: true,
      },
      payload: { content: "full", markdown: true },
      answering: { modes: ["buttons", "native-reply", "text-reply"] },
      // Derived from describeMessageTool().actions ("edit"), not capabilities.edit (false).
      canUpdate: true,
      navigation: { openItem: false, openChat: false, openFreshChat: false },
      testable: true,
    });
    expect(channel.canDeliverNow()).toEqual({ ok: true });
  });

  it("gates buttons on outbound.sendPayload so plugins without sendPayload never claim buttons", () => {
    const noPayloadPlugin = makePlugin({
      id: "no-payload",
      capabilities: { chatTypes: ["direct"], reply: true },
      outbound: {
        deliveryMode: "direct",
        sendText: async () => ({ channel: "no-payload", messageId: "m" }),
      },
      actions: {
        describeMessageTool: () => ({ actions: ["send"], capabilities: ["buttons", "interactive"] }),
      },
    });

    const channel = createMessagingNotificationChannel(noPayloadPlugin, {
      getConfig: () => ({}) as PlayerOneConfig,
      send: async () => ({ ok: true }),
    });
    expect(channel.declare().answering.modes).toEqual(["native-reply", "text-reply"]);
    expect(channel.declare().answering.modes).not.toContain("buttons");
  });

  it("marks setupless plugins as hidden: omitted from default lists, still resolvable by id", () => {
    const visible = makePlugin({
      id: "visible-chat",
      meta: { id: "visible-chat", label: "Visible", selectionLabel: "Visible", docsPath: "/v", blurb: "v" },
    });
    const internal = makePlugin({
      id: "internal-tool",
      meta: {
        id: "internal-tool",
        label: "Internal",
        selectionLabel: "Internal",
        docsPath: "/i",
        blurb: "i",
        setupless: true,
      },
    });
    const plugins: ChannelPlugin[] = [visible, internal];

    registerMessagingNotificationChannels({
      getConfig: () => ({}) as PlayerOneConfig,
      listPlugins: () => plugins,
      send: async () => ({ ok: true }),
    });

    expect(listNotificationChannelDeclarations().map((d) => d.id)).toEqual(["visible-chat"]);
    expect(listNotificationChannelDeclarations({ includeHidden: true }).map((d) => d.id)).toEqual([
      "visible-chat",
      "internal-tool",
    ]);
    expect(readNotificationChannelDeclaration("internal-tool")?.hidden).toBe(true);
    expect(getNotificationChannel("internal-tool")).not.toBeNull();

    // Dynamic provider picks up newly loaded plugins without re-registering.
    plugins.push(makePlugin({ id: "added-later" }));
    expect(listNotificationChannelDeclarations().map((d) => d.id)).toEqual(["visible-chat", "added-later"]);
  });

  it("keeps canDeliverNow strictly synchronous even when config.isConfigured returns a Promise", () => {
    const asyncConfiguredPlugin = makePlugin({
      id: "async-cfg",
      config: {
        listAccountIds: () => ["default"],
        resolveAccount: () => ({ accountId: "default" }),
        // Returns a Promise (as WhatsApp does) — must never be treated as truthy boolean.
        isConfigured: () => Promise.resolve(false),
        describeAccount: () => ({ accountId: "default", configured: false, enabled: true }),
      },
    });

    const snapshotState: { current: ChannelRuntimeSnapshot | null } = { current: null };
    const channel = createMessagingNotificationChannel(asyncConfiguredPlugin, {
      getConfig: () => ({}) as PlayerOneConfig,
      getRuntimeSnapshot: () => snapshotState.current,
      send: async () => ({ ok: true }),
    });

    // Without snapshot, falls back to describeAccount (not the Promise!).
    expect(channel.canDeliverNow()).toEqual({ ok: false, reason: "not_configured" });

    // With live runtime snapshot reporting error, surfaces the error.
    snapshotState.current = {
      channels: {},
      channelAccounts: {
        "async-cfg": {
          default: {
            accountId: "default",
            enabled: true,
            configured: true,
            healthState: "plugin-error",
            lastError: "auth expired",
          },
        },
      },
    } as unknown as ChannelRuntimeSnapshot;
    expect(channel.canDeliverNow()).toEqual({ ok: false, reason: "auth expired" });

    // With healthy live snapshot, reports ready.
    snapshotState.current = {
      channels: {},
      channelAccounts: {
        "async-cfg": {
          default: {
            accountId: "default",
            enabled: true,
            configured: true,
            running: true,
            connected: true,
          },
        },
      },
    } as unknown as ChannelRuntimeSnapshot;
    expect(channel.canDeliverNow()).toEqual({ ok: true });
  });

  it("discovers buttons per target account and renders buttons vs numbered list + reply mark accordingly", async () => {
    const perAccountPlugin = makePlugin({
      id: "per-acct",
      capabilities: { chatTypes: ["direct"], reply: true },
      outbound: {
        deliveryMode: "direct",
        chunkerMode: "markdown",
        sendText: async () => ({ channel: "per-acct", messageId: "m" }),
        sendPayload: async () => ({ channel: "per-acct", messageId: "m" }),
      },
      actions: {
        describeMessageTool: ({ accountId }) => ({
          actions: ["send", "edit"],
          capabilities: accountId === "interactive-acct" ? ["buttons"] : [],
        }),
      },
    });

    const send = vi.fn(async (params) => ({
      ok: true as const,
      messageId: `msg-${params.accountId}`,
      accountId: params.accountId,
      conversationId: params.to,
    }));
    const editMessage = vi.fn(async () => true);

    registerMessagingNotificationChannels({
      getConfig: () => ({}) as PlayerOneConfig,
      listPlugins: () => [perAccountPlugin],
      send,
      editMessage,
    });
    setOperatorConfigReader(() => ({
      channels: {
        "per-acct": [
          { to: "u-1", account: "interactive-acct", label: "buttons" },
          { to: "u-2", account: "plain-acct", label: "plain" },
        ],
      },
      routing: {},
    }));

    const { requestId, notifiedChannels, failedChannels } = await askOperator({
      question: "**Ship** release?",
      options: ["Ship", "Hold"],
      source: { kind: "agent", agentId: "ops" },
      channels: ["per-acct"],
    });

    expect(notifiedChannels).toContain("per-acct");
    expect(failedChannels).toEqual([]);
    expect(send).toHaveBeenCalledTimes(2);

    // Account with buttons receives interactive payload and NO numbered list or reply mark.
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      channel: "per-acct",
      to: "u-1",
      accountId: "interactive-acct",
      text: "**Ship** release?",
      interactive: expect.objectContaining({ blocks: expect.any(Array) }),
    });
    // Account without buttons receives numbered options + reply mark and NO interactive payload.
    const plainCall = send.mock.calls[1]?.[0];
    expect(plainCall?.interactive).toBeUndefined();
    expect(plainCall?.text).toContain("1. Ship");
    expect(plainCall?.text).toContain("2. Hold");
    expect(plainCall?.text).toContain("↩\uFE0E");

    // Answering settles recorded deliveries through channel.update -> host.editMessage.
    await respondToOperatorRequest({ requestId, answer: "Ship", via: "per-acct" });
    await vi.waitFor(() => {
      expect(editMessage).toHaveBeenCalledTimes(2);
    });
  });

  it("supports plugin-owned target resolution and case-insensitive address normalization end-to-end", async () => {
    const mailPlugin = makePlugin({
      id: "mail-test",
      capabilities: { chatTypes: ["direct"], reply: true },
      outbound: {
        deliveryMode: "direct",
        chunkerMode: "markdown",
        sendText: async () => ({ channel: "mail-test", messageId: "<m-42@example.org>" }),
      },
      messaging: {
        notificationAddressFields: [{ key: "address", label: "Email address" }],
        normalizeNotificationAddress: (address: string) =>
          address
            .trim()
            .replace(/^email:/i, "")
            .toLowerCase(),
      },
    });
    const snowflakePlugin = makePlugin({
      id: "snowflake-test",
      capabilities: { chatTypes: ["direct"], reply: true },
      messaging: {
        notificationAddressFields: [{ key: "user_id", label: "User ID" }],
        resolveNotificationTarget: (target) => {
          const userId = target.user_id?.trim();
          return userId && /^\d+$/.test(userId) ? `user:${userId}` : undefined;
        },
      },
    });

    const send = vi.fn(async (params) => ({
      ok: true as const,
      messageId: "<m-42@example.org>",
      accountId: params.accountId,
      conversationId: params.to,
      sessionKey: `central:${params.accountId}:${params.to}`,
    }));

    registerMessagingNotificationChannels({
      getConfig: () => ({}) as PlayerOneConfig,
      listPlugins: () => [mailPlugin, snowflakePlugin],
      send,
    });
    setOperatorConfigReader(() => ({
      channels: {
        "mail-test": [{ address: "Frank@Example.COM", account: "assistant" }],
        "snowflake-test": [{ user_id: "1100000000000000001" }],
      },
      routing: {},
    }));

    // Plugin target resolution rewrites bare snowflake user_id -> user:<id> without core hardcoding.
    expect(operatorTargetAddress("snowflake-test", { user_id: "1100000000000000001" })).toBe(
      "user:1100000000000000001",
    );
    expect(
      isConfiguredOperatorChannelTarget({
        channel: "snowflake-test",
        conversationId: "user:1100000000000000001",
      }),
    ).toBe(true);

    // Mixed-case configured email target matches lowercase inbound reply and recorded Message-ID.
    const { requestId } = await askOperator({
      question: "Approve deployment?",
      options: ["Yes", "No"],
      source: { kind: "agent", agentId: "ops" },
      channels: ["mail-test"],
    });

    expect(
      isConfiguredOperatorChannelTarget({
        channel: "mail-test",
        accountId: "assistant",
        conversationId: "frank@example.com",
      }),
    ).toBe(true);

    const matched = findOperatorRequestForNativeReply({
      channel: "mail-test",
      accountId: "assistant",
      conversationId: "frank@example.com",
      replyToMessageId: "m-42@example.org",
    });
    expect(matched?.request.id).toBe(requestId);
    expect(getOperatorRequest(requestId)?.status).toBe("pending");
  });

  it("renders a standalone recommendation without options as a choice button or numbered line", async () => {
    const buttonPlugin = makePlugin({
      id: "btn-rec-chat",
      capabilities: { chatTypes: ["direct"], reply: true },
      actions: {
        describeMessageTool: () => ({ actions: [], capabilities: ["buttons"] }),
      },
      outbound: {
        deliveryMode: "direct",
        sendText: async () => ({ channel: "btn-rec-chat", messageId: "m-1" }),
        sendPayload: async () => ({ channel: "btn-rec-chat", messageId: "m-1" }),
      },
    });
    const textPlugin = makePlugin({
      id: "txt-rec-chat",
      capabilities: { chatTypes: ["direct"], reply: true },
    });

    const sends: MessagingNotificationSendParams[] = [];
    const send = vi.fn(async (params: MessagingNotificationSendParams) => {
      sends.push(params);
      return { ok: true as const, messageId: "m-rec" };
    });

    const buttonChannel = createMessagingNotificationChannel(buttonPlugin, {
      getConfig: () => ({}) as PlayerOneConfig,
      send,
    });
    const textChannel = createMessagingNotificationChannel(textPlugin, {
      getConfig: () => ({}) as PlayerOneConfig,
      send,
    });

    await buttonChannel.deliver({
      itemId: "req-rec-1",
      kind: "question",
      level: "normal",
      tags: ["source:agent", "kind:question"],
      senderName: "Ops",
      text: "Continue with rollout?",
      expectReply: true,
      recommendation: "Roll forward",
      targets: [{ chat_id: "c-1" }],
    });
    await textChannel.deliver({
      itemId: "req-rec-2",
      kind: "question",
      level: "normal",
      tags: ["source:agent", "kind:question"],
      senderName: "Ops",
      text: "Continue with rollout?",
      expectReply: true,
      recommendation: "Roll forward",
      targets: [{ address: "ops@example.org" }],
    });

    expect(sends[0]?.interactive?.blocks).toEqual([
      {
        type: "buttons",
        buttons: [{ label: "✓ Roll forward", value: "opr:req-rec-1:0" }],
      },
    ]);
    expect(sends[0]?.text).toBe("Continue with rollout?");

    expect(sends[1]?.interactive).toBeUndefined();
    expect(sends[1]?.text).toContain("1. ✓ Roll forward");
    expect(sends[1]?.text).toContain("↩\uFE0E");
  });

  it("prepends the Urgent reason on full-payload messaging channels on deliver and preserves it on settle (N-08)", async () => {
    const plugin = makePlugin({
      id: "chat-urgent",
      capabilities: { chatTypes: ["direct"], reply: true },
      outbound: {
        deliveryMode: "direct",
        chunkerMode: "markdown",
        sendText: async () => ({ channel: "chat-urgent", messageId: "m-u1" }),
        sendPayload: async () => ({ channel: "chat-urgent", messageId: "m-u1" }),
      },
      actions: {
        describeMessageTool: () => ({ actions: ["send", "edit"], capabilities: ["buttons"] }),
      },
    });

    const sends: MessagingNotificationSendParams[] = [];
    const edits: Array<{ text: string }> = [];
    const send = vi.fn(async (params: MessagingNotificationSendParams) => {
      sends.push(params);
      return { ok: true as const, messageId: "m-u1", conversationId: params.to };
    });
    const editMessage = vi.fn(async (params: { text: string }) => {
      edits.push({ text: params.text });
      return true;
    });

    registerMessagingNotificationChannels({
      getConfig: () => ({}) as PlayerOneConfig,
      listPlugins: () => [plugin],
      send,
      editMessage,
    });
    setOperatorConfigReader(() => ({
      channels: { "chat-urgent": [{ to: "ops-room" }] },
      routing: { urgent: ["chat-urgent"], normal: ["chat-urgent"] },
    }));

    const { requestId } = await askOperator({
      question: "Roll back?",
      context: "Canary error rate jumped.",
      urgency: "urgent",
      reason: "Error rate at 20%",
      options: ["Roll back", "Hold"],
      source: { kind: "agent", agentId: "ops" },
    });

    expect(sends).toHaveLength(1);
    expect(sends[0]?.text).toBe("Urgent: Error rate at 20%\n\nRoll back?\n\nCanary error rate jumped.");

    await respondToOperatorRequest({ requestId, answer: "Roll back", via: "chat-urgent" });
    await vi.waitFor(() => {
      expect(edits).toHaveLength(1);
    });
    expect(edits[0]?.text).toContain("Urgent: Error rate at 20%\n\nRoll back?");
    // Never double-prefixed on settle.
    expect(edits[0]?.text.match(/Urgent:/g)).toHaveLength(1);

    // Non-urgent deliveries must never emit an Urgent prefix even if a stray reason is passed directly.
    const channel = getNotificationChannel("chat-urgent")!;
    await channel.deliver({
      itemId: "req-normal-1",
      kind: "notice",
      level: "normal",
      tags: ["source:agent", "kind:notice"],
      senderName: "Ops",
      text: "Routine update",
      reason: "Should not appear at normal",
      expectReply: false,
      targets: [{ to: "ops-room" }],
    });
    expect(sends[1]?.text).toBe("Routine update");

    // Routed reply alerts (`kind: "reply"`, N-10) attribute the sender cleanly for markdown and plain-text channels.
    await channel.deliver({
      kind: "reply",
      level: "normal",
      tags: ["source:agent", "kind:reply"],
      senderName: "Ready",
      senderAgentId: "ready",
      text: "The build is green.",
      chatId: "agent:ready:webchat:1",
      expectReply: false,
      targets: [{ to: "ops-room" }],
    });
    expect(sends[2]?.text).toBe("Ready replied:\n\nThe build is green.");
  });

  it("contains no hardcoded messaging channel names in notification adapter, router, formatting, reply alerts, operator setup, or operator registry", () => {
    const channelIdLiteral =
      /["'`](telegram|slack|discord|whatsapp|signal|email|msteams|line|mattermost|matrix|feishu|irc|imessage|bluebubbles)["'`]/;
    const filesToCheck = [
      nodePath.resolve(import.meta.dirname, "messaging-adapter.ts"),
      nodePath.resolve(import.meta.dirname, "router.ts"),
      nodePath.resolve(import.meta.dirname, "formatting.ts"),
      nodePath.resolve(import.meta.dirname, "reply-alerts.ts"),
      nodePath.resolve(import.meta.dirname, "../channels/operator/setup.ts"),
      nodePath.resolve(import.meta.dirname, "../channels/operator/registry.ts"),
    ];

    for (const filePath of filesToCheck) {
      const source = nodeFs.readFileSync(filePath, "utf8");
      // Strip line and block comments so prose examples in docs do not trip the code guard.
      const codeOnly = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      expect(codeOnly, `hardcoded messaging channel literal in ${nodePath.basename(filePath)}`).not.toMatch(
        channelIdLiteral,
      );
    }
  });
});
