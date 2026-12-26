import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  askOperator,
  clearOperatorChannelAdapters,
  getOperatorRequest,
  listOperatorRequests,
  notifyOpenChat,
  notifyOperator,
  setOpenChatAgentExistsReaderForTests,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "../channels/operator/registry.js";
import { eventProjectScopeOf } from "../gateway/event-project-scope.js";
import { GATEWAY_EVENTS } from "../gateway/server-methods-list.js";
import { operatorHandlers } from "../gateway/server-methods/operator.js";
import type { GatewayRequestHandlerOptions } from "../gateway/server-methods/types.js";
import { startGatewayWebUiNotifications } from "../gateway/server-web-notifications.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import {
  canNotificationChannelDeliverNow,
  clearNotificationChannelsForTests,
  connectedWebUiBrowserConnIds,
  createWebUiNotificationChannel,
  hasConnectedWebUiBrowser,
  isConnectedWebUiBrowser,
  isNotificationChannelTestable,
  listNotificationChannelDeclarations,
  listNotificationChannelsWithCapability,
  readNotificationChannelDeclaration,
  registerNotificationChannel,
  WEB_UI_ALERT_EVENT,
  WEB_UI_NOTIFICATION_CHANNEL_ID,
  type NotificationDeliveryInput,
  type WebUiAlertPayload,
  type WebUiBrowserConnection,
} from "./index.js";

const START = Date.parse("2026-11-30T14:40:00.000Z");

async function callOperatorRpc(
  method: keyof typeof operatorHandlers,
  params: Record<string, unknown>,
): Promise<{ ok: boolean; payload: Record<string, unknown> }> {
  let ok = false;
  let payload: Record<string, unknown> = {};
  await operatorHandlers[method]({
    params,
    respond: (resOk, resPayload) => {
      ok = resOk;
      payload = (resPayload ?? {}) as Record<string, unknown>;
    },
  } as GatewayRequestHandlerOptions);
  return { ok, payload };
}

function browserConn(connId: string, overrides?: Partial<WebUiBrowserConnection>): WebUiBrowserConnection {
  return {
    connId,
    connect: {
      role: "operator",
      scopes: ["operator.admin"],
      client: { id: "player-one-control-ui", mode: "ui" },
    },
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  setOrchestrationDbPathForTests(":memory:");
  clearNotificationChannelsForTests();
  clearOperatorChannelAdapters();
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  setOpenChatAgentExistsReaderForTests(null);
});

afterEach(() => {
  stopOperatorDeadlineTimer();
  vi.useRealTimers();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  clearNotificationChannelsForTests();
  clearOperatorChannelAdapters();
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  setOpenChatAgentExistsReaderForTests(null);
});

describe("web UI browser client detection", () => {
  it("recognizes connected web UI browsers and excludes phone apps, CLI, nodes, apps, and read-only clients", () => {
    const controlUi = browserConn("c-ui");
    const webchat = browserConn("c-webchat", {
      connect: { role: "operator", scopes: ["operator.admin"], client: { id: "webchat-ui", mode: "webchat" } },
    });
    const iosPhone = browserConn("c-ios", {
      connect: { role: "operator", scopes: ["operator.write"], client: { id: "player-one-ios", mode: "ui" } },
    });
    const iosPhoneWebchatMode = browserConn("c-ios-webchat", {
      connect: { role: "operator", scopes: ["operator.write"], client: { id: "player-one-ios", mode: "webchat" } },
    });
    const androidPhone = browserConn("c-android", {
      connect: { role: "operator", scopes: ["operator.write"], client: { id: "player-one-android", mode: "ui" } },
    });
    const androidPhoneWebchatMode = browserConn("c-android-webchat", {
      connect: {
        role: "operator",
        scopes: ["operator.write"],
        client: { id: "player-one-android", mode: "webchat" },
      },
    });
    const cli = browserConn("c-cli", {
      connect: { role: "operator", scopes: ["operator.admin"], client: { id: "cli", mode: "cli" } },
    });
    const node = browserConn("c-node", {
      connect: { role: "node", scopes: [], client: { id: "node-host", mode: "node" } },
    });
    const nodeSpoofingWebchat = browserConn("c-node-webchat", {
      connect: { role: "node", scopes: ["operator.write"], client: { id: "webchat-ui", mode: "webchat" } },
    });
    const arcApp = browserConn("c-app", {
      connect: { role: "operator", scopes: ["operator.write"], client: { id: "player-one-app", mode: "app" } },
    });
    const arcAppWebchatMode = browserConn("c-app-webchat", {
      connect: { role: "operator", scopes: ["operator.write"], client: { id: "player-one-app", mode: "webchat" } },
    });
    const readOnlyBrowser = browserConn("c-ro", {
      connect: { role: "operator", scopes: ["operator.read"], client: { id: "player-one-control-ui", mode: "ui" } },
    });
    const writeOnlyBrowser = browserConn("c-wo", {
      connect: { role: "operator", scopes: ["operator.write"], client: { id: "player-one-control-ui", mode: "ui" } },
    });
    const internalRuntime = browserConn("c-internal", {
      internal: { localRuntimeCapability: { capabilityId: "cap-1" } },
    });
    const internalArcApp = browserConn("c-internal-app", {
      internal: {
        app: {
          source: "built-in",
          name: "test-app",
          scopeProjectId: "default",
        } as unknown as NonNullable<NonNullable<WebUiBrowserConnection["internal"]>["app"]>,
      },
    });

    expect(isConnectedWebUiBrowser(controlUi)).toBe(true);
    expect(isConnectedWebUiBrowser(webchat)).toBe(true);
    expect(isConnectedWebUiBrowser(iosPhone)).toBe(false);
    expect(isConnectedWebUiBrowser(iosPhoneWebchatMode)).toBe(false);
    expect(isConnectedWebUiBrowser(androidPhone)).toBe(false);
    expect(isConnectedWebUiBrowser(androidPhoneWebchatMode)).toBe(false);
    expect(isConnectedWebUiBrowser(cli)).toBe(false);
    expect(isConnectedWebUiBrowser(node)).toBe(false);
    expect(isConnectedWebUiBrowser(nodeSpoofingWebchat)).toBe(false);
    expect(isConnectedWebUiBrowser(arcApp)).toBe(false);
    expect(isConnectedWebUiBrowser(arcAppWebchatMode)).toBe(false);
    expect(isConnectedWebUiBrowser(readOnlyBrowser)).toBe(false);
    expect(isConnectedWebUiBrowser(writeOnlyBrowser)).toBe(false);
    expect(isConnectedWebUiBrowser(internalRuntime)).toBe(false);
    expect(isConnectedWebUiBrowser(internalArcApp)).toBe(false);

    const all = [
      controlUi,
      webchat,
      iosPhone,
      iosPhoneWebchatMode,
      androidPhone,
      androidPhoneWebchatMode,
      cli,
      node,
      nodeSpoofingWebchat,
      arcApp,
      arcAppWebchatMode,
      readOnlyBrowser,
      internalRuntime,
      internalArcApp,
    ];
    expect(hasConnectedWebUiBrowser(all)).toBe(true);
    expect([...connectedWebUiBrowserConnIds(all)]).toEqual(["c-ui", "c-webchat"]);
    expect(
      hasConnectedWebUiBrowser([iosPhone, iosPhoneWebchatMode, androidPhone, androidPhoneWebchatMode, cli, node]),
    ).toBe(false);
  });
});

describe("web UI NotificationChannel declaration and gateway wiring", () => {
  it("declares all seven D11 capabilities including fresh-chat notices, testability, and live browser availability", () => {
    let browserConnected = false;
    const channel = createWebUiNotificationChannel({
      hasConnectedBrowser: () => browserConnected,
      emitAlert: () => {},
      now: () => START,
    });
    registerNotificationChannel(channel);

    const declaration = readNotificationChannelDeclaration(WEB_UI_NOTIFICATION_CHANNEL_ID);
    expect(declaration).toEqual({
      id: "in-app",
      label: "Web UI",
      description: "Alert in connected browsers (bell, pop-up, and sound).",
      addressing: { kind: "self-registered", unit: "browser" },
      payload: { content: "full", markdown: true },
      answering: { modes: ["open-item", "buttons"], buttonDispatch: "gateway-rpc" },
      canUpdate: true,
      navigation: { openItem: true, openChat: true, openFreshChat: true },
      testable: true,
      availability: { ok: false, reason: "no_browser_connected" },
    });
    expect(isNotificationChannelTestable("in-app")).toBe(true);
    expect(listNotificationChannelDeclarations().map((d) => d.id)).toEqual(["in-app"]);
    expect(listNotificationChannelsWithCapability((d) => d.navigation.openFreshChat).map((d) => d.id)).toEqual([
      "in-app",
    ]);

    browserConnected = true;
    expect(canNotificationChannelDeliverNow("in-app")).toEqual({ ok: true });
  });

  it("advertises WEB_UI_ALERT_EVENT and declares it instance-scoped so apps never hear operator alerts", () => {
    expect(GATEWAY_EVENTS).toContain(WEB_UI_ALERT_EVENT);
    expect(eventProjectScopeOf(WEB_UI_ALERT_EVENT)).toBe("instance");
  });

  it("delivers through the contract to connected browser sockets only, carrying metadata without raw text", async () => {
    const connections: WebUiBrowserConnection[] = [
      browserConn("browser-1"),
      browserConn("phone-1", {
        connect: { role: "operator", scopes: ["operator.write"], client: { id: "player-one-ios", mode: "ui" } },
      }),
    ];
    const emitted: Array<{ event: string; payload: WebUiAlertPayload; connIds: string[] }> = [];
    const unregister = startGatewayWebUiNotifications({
      connections: () => connections,
      broadcastToConnIds: (event, payload, connIds) => {
        emitted.push({ event, payload: payload as WebUiAlertPayload, connIds: [...connIds] });
      },
    });

    try {
      const asked = await askOperator({
        question: "Secret question text that must not ride on the broadcast",
        source: { kind: "agent", agentId: "main", sessionKey: "agent:main:aa:chat-1" },
        urgency: "critical",
        reason: "Secret urgent reason that must not ride on the broadcast",
        tags: ["billing"],
      });

      expect(asked.notifiedChannels).toEqual(["in-app"]);
      expect(asked.failedChannels).toEqual([]);
      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toMatchObject({
        event: WEB_UI_ALERT_EVENT,
        connIds: ["browser-1"],
        payload: {
          type: "deliver",
          itemId: asked.requestId,
          kind: "question",
          level: "urgent",
          chatId: "agent:main:aa:chat-1",
          expectReply: true,
          navigation: { openItem: true },
        },
      });
      expect(JSON.stringify(emitted[0]?.payload)).not.toContain("Secret question text");

      // Test send works through the contract when a browser is connected.
      const testRes = await callOperatorRpc("operator.testChannel", { channel: "in-app" });
      expect(testRes.ok).toBe(true);
      expect(testRes.payload.ok).toBe(true);
      expect(emitted).toHaveLength(2);
      expect(emitted[1]?.payload).toMatchObject({ type: "deliver", kind: "test", expectReply: false });
      expect(emitted[1]?.payload.navigation).toBeUndefined();
    } finally {
      unregister();
    }
  });

  it("keeps recording items and unread notices in the inbox when no browser is connected (D5 + Round 1 parity)", async () => {
    const emitted: WebUiAlertPayload[] = [];
    registerNotificationChannel(
      createWebUiNotificationChannel({
        hasConnectedBrowser: () => false,
        emitAlert: (payload) => emitted.push(payload),
        now: () => START,
      }),
    );

    const asked = await askOperator({
      question: "Are you at your desk?",
      source: { kind: "agent", agentId: "main", sessionKey: "agent:main:aa:chat-1" },
    });
    // D5 + N-07: the inbox always records the item first, while `in-app`
    // (the browser alert) is cleanly skipped without error when no browser is
    // connected, emitting no `notification.web.alert` frame.
    expect(asked.notifiedChannels).toEqual([]);
    expect(asked.failedChannels).toEqual([]);
    expect(getOperatorRequest(asked.requestId)).toMatchObject({
      id: asked.requestId,
      status: "pending",
      channels: [],
    });
    expect(emitted).toEqual([]);

    // Notices are still recorded as unread in the inbox with no browser connected (D5).
    const notice = await notifyOperator({
      message: "Nightly build finished",
      source: { kind: "cron", cronId: "nightly" },
      urgency: "fyi",
    });
    expect(notice.notifiedChannels).toEqual([]);
    expect(notice.failedChannels).toEqual([]);
    expect(listOperatorRequests({ unreadNotices: true }).map((r) => r.id)).toContain(notice.requestId);
    expect(emitted).toEqual([]);

    // Testing the browser alert itself still fails cleanly when no browser is connected.
    const testRes = await callOperatorRpc("operator.testChannel", { channel: "in-app" });
    expect(testRes.ok).toBe(true);
    expect(testRes.payload).toMatchObject({ ok: false, error: "no_browser_connected" });
    expect(emitted).toEqual([]);
  });

  it("routes notifyOpenChat to channels declaring navigation.openFreshChat without hardcoding channel names", async () => {
    const webUiAlerts: WebUiAlertPayload[] = [];
    const customDeliveries: NotificationDeliveryInput[] = [];

    registerNotificationChannel(
      createWebUiNotificationChannel({
        hasConnectedBrowser: () => true,
        emitAlert: (payload) => webUiAlerts.push(payload),
        now: () => START,
      }),
    );
    registerNotificationChannel({
      id: "desktop-toast",
      declare: () => ({
        id: "desktop-toast",
        label: "Desktop Toast",
        addressing: { kind: "self-registered", unit: "device" },
        payload: { content: "full", markdown: false },
        answering: { modes: ["open-item"] },
        canUpdate: false,
        navigation: { openItem: true, openChat: true, openFreshChat: true },
        testable: true,
      }),
      canDeliverNow: () => ({ ok: true }),
      deliver: async (input) => {
        customDeliveries.push(input);
        return { ok: true };
      },
    });

    const nudge = await notifyOpenChat({
      message: "Review the release checklist",
      prompt: "Walk me through the release checklist.",
    });

    expect(webUiAlerts).toHaveLength(1);
    expect(webUiAlerts[0]).toMatchObject({
      type: "deliver",
      itemId: nudge.requestId,
      kind: "notice",
      actionKind: "open_chat",
      navigation: { openItem: true },
    });
    expect(customDeliveries).toHaveLength(1);
    expect(customDeliveries[0]).toMatchObject({
      itemId: nudge.requestId,
      action: { kind: "open_chat", prompt: "Walk me through the release checklist." },
    });
  });

  it("supports in-place update alerts when a browser is connected and returns false when none is", async () => {
    let connected = true;
    const alerts: WebUiAlertPayload[] = [];
    const channel = createWebUiNotificationChannel({
      hasConnectedBrowser: () => connected,
      emitAlert: (payload) => alerts.push(payload),
      now: () => START,
    });

    const ok = await channel.update?.({
      itemId: "op_123",
      outcome: "answered",
      text: "Settled",
      delivery: {},
    });
    expect(ok).toBe(true);
    expect(alerts).toEqual([{ type: "update", itemId: "op_123", outcome: "answered", ts: START }]);

    connected = false;
    const skipped = await channel.update?.({
      itemId: "op_123",
      outcome: "expired",
      text: "Expired",
      delivery: {},
    });
    expect(skipped).toBe(false);
    expect(alerts).toHaveLength(1);
  });

  it("emits senderAgentId for non-inbox reply alerts when connected and fails with no_browser_connected when disconnected", async () => {
    let connected = true;
    const alerts: WebUiAlertPayload[] = [];
    const channel = createWebUiNotificationChannel({
      hasConnectedBrowser: () => connected,
      emitAlert: (payload) => alerts.push(payload),
      now: () => START,
    });

    const delivered = await channel.deliver({
      kind: "reply",
      level: "normal",
      tags: ["source:agent", "kind:reply", "recipient:operator"],
      senderName: "Ready",
      senderAgentId: "ready",
      text: "Hidden reply prose",
      chatId: "agent:ready:webchat:1",
      expectReply: false,
    });
    expect(delivered).toEqual({ ok: true });
    expect(alerts).toEqual([
      {
        type: "deliver",
        kind: "reply",
        level: "normal",
        tags: ["source:agent", "kind:reply", "recipient:operator"],
        chatId: "agent:ready:webchat:1",
        senderAgentId: "ready",
        expectReply: false,
        ts: START,
      },
    ]);
    expect(JSON.stringify(alerts)).not.toContain("Hidden reply prose");

    connected = false;
    const failed = await channel.deliver({
      kind: "reply",
      level: "normal",
      tags: ["source:agent", "kind:reply", "recipient:operator"],
      senderName: "Ready",
      senderAgentId: "ready",
      text: "Hidden reply prose",
      chatId: "agent:ready:webchat:1",
      expectReply: false,
    });
    expect(failed).toEqual({ ok: false, error: "no_browser_connected" });
  });

  it("sets navigation.openItem on deliver frames for every inbox entry kind and omits it on reply and test", async () => {
    const alerts: WebUiAlertPayload[] = [];
    const channel = createWebUiNotificationChannel({
      hasConnectedBrowser: () => true,
      emitAlert: (payload) => alerts.push(payload),
      now: () => START,
    });

    for (const kind of ["question", "approval", "notice", "info"] as const) {
      const res = await channel.deliver({
        itemId: `op_${kind}`,
        kind,
        level: "normal",
        tags: [`kind:${kind}`],
        senderName: "Ready",
        text: "One-line summary",
        expectReply: kind === "question" || kind === "approval",
      });
      expect(res).toEqual({ ok: true });
    }

    expect(alerts).toHaveLength(4);
    for (const alert of alerts) {
      expect(alert.navigation).toEqual({ openItem: true });
    }
    expect(JSON.stringify(alerts)).not.toContain("One-line summary");
  });
});
