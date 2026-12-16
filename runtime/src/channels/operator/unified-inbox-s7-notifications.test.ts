import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildPhoneOperatorPushRequest } from "../../gateway/server-push.js";
import {
  clearNotificationChannelsForTests,
  createContactMode,
  createPhoneNotificationChannel,
  createWebUiNotificationChannel,
  formatTextWithUrgentReason,
  registerNotificationChannel,
  switchContactMode,
  type NotificationDeliveryInput,
  type WebUiAlertPayload,
} from "../../notifications/index.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { buildApnsPushMessage, buildFcmPushMessage } from "../../push/notification.js";
import type { OperatorPushRequest } from "../../push/service.js";
import { informOwnEntry } from "./ask-own-question.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  escalateDueReminders,
  getOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  setOperatorPretendOrigin,
  stopOperatorDeadlineTimer,
} from "./registry.js";

const START = Date.parse("2026-12-15T10:00:00.000Z");
const REF_KEY = Buffer.alloc(32, 11).toString("base64url");
const CHAT = "agent:ready:webchat:inbox-s7";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  setOrchestrationDbPathForTests(":memory:");
  clearNotificationChannelsForTests();
  clearOperatorChannelAdapters();
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  setOperatorPretendOrigin(null);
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
  setOperatorPretendOrigin(null);
});

describe("unified inbox step 7: notification text, info default urgency, and entry links", () => {
  it("defaults informOwnEntry to low urgency and routes via the active mode's low rule while honoring explicit urgency", async () => {
    const webAlerts: WebUiAlertPayload[] = [];
    const phoneDeliveries: NotificationDeliveryInput[] = [];

    registerNotificationChannel(
      createWebUiNotificationChannel({
        hasConnectedBrowser: () => true,
        emitAlert: (payload) => webAlerts.push(payload),
        now: () => Date.now(),
      }),
    );
    registerNotificationChannel(
      createPhoneNotificationChannel({
        hasPhone: () => true,
        notify: async (input) => {
          phoneDeliveries.push(input);
          return true;
        },
      }),
    );

    const created = createContactMode({
      name: "Desk test",
      routing: {
        urgent: { channels: ["in-app", "push"], strategy: "all-at-once" },
        normal: { channels: ["in-app", "push"], strategy: "all-at-once" },
        low: { channels: ["in-app"], strategy: "all-at-once" },
      },
    });
    switchContactMode({ modeId: created.mode.id });

    // Omitting urgency on an info entry defaults to low -> reaches in-app only, not push.
    const defaultInfo = await informOwnEntry({
      agentId: "ready",
      sessionKey: CHAT,
      question: "Nightly index pass completed",
      tagline: "All 4 workspaces indexed with 0 warnings",
      checkWorkspaceLink: async () => ({ ok: true }),
    });
    expect(defaultInfo.ok).toBe(true);
    if (!defaultInfo.ok) {
      return;
    }
    expect(defaultInfo.urgency).toBe("low");
    expect(defaultInfo.notifiedChannels).toEqual(["in-app"]);
    expect(phoneDeliveries).toHaveLength(0);
    expect(webAlerts).toHaveLength(1);
    expect(webAlerts[0]).toMatchObject({
      type: "deliver",
      itemId: defaultInfo.requestId,
      kind: "info",
      level: "low",
      navigation: { openItem: true },
    });

    // Explicit normal urgency on an info entry still reaches both in-app and push with webPath.
    const normalInfo = await informOwnEntry({
      agentId: "ready",
      sessionKey: CHAT,
      question: "Quota reached 85%",
      tagline: "API quota at 85% for the current billing cycle",
      urgency: "normal",
      checkWorkspaceLink: async () => ({ ok: true }),
    });
    expect(normalInfo.ok).toBe(true);
    if (!normalInfo.ok) {
      return;
    }
    expect(normalInfo.urgency).toBe("normal");
    expect(normalInfo.notifiedChannels).toEqual(["in-app", "push"]);
    expect(phoneDeliveries).toHaveLength(1);
    expect(phoneDeliveries[0].text).toBe("API quota at 85% for the current billing cycle");
    const mapped = buildPhoneOperatorPushRequest(phoneDeliveries[0], () => "Ready");
    expect(mapped.webPath).toBe(`/apps/arc/arc-live?entry=${encodeURIComponent(normalInfo.requestId)}`);
  });

  it("uses tagline as notification text on both initial delivery and one-after-another escalation, with Urgent reason prefix", async () => {
    const webAlerts: WebUiAlertPayload[] = [];
    const phoneRequests: OperatorPushRequest[] = [];
    const customDeliveries: NotificationDeliveryInput[] = [];

    registerNotificationChannel(
      createWebUiNotificationChannel({
        hasConnectedBrowser: () => true,
        emitAlert: (payload) => webAlerts.push(payload),
        now: () => Date.now(),
      }),
    );
    registerNotificationChannel(
      createPhoneNotificationChannel({
        hasPhone: () => true,
        notify: async (input) => {
          phoneRequests.push(buildPhoneOperatorPushRequest(input, () => "Ready"));
          return true;
        },
      }),
    );
    registerNotificationChannel({
      id: "pager",
      declare: () => ({
        id: "pager",
        label: "Pager",
        addressing: { kind: "self-registered", unit: "device" },
        payload: { content: "full", markdown: false },
        answering: { modes: ["open-item"] },
        canUpdate: false,
        navigation: { openItem: true, openChat: false, openFreshChat: false },
        testable: true,
      }),
      canDeliverNow: () => ({ ok: true }),
      deliver: async (input) => {
        customDeliveries.push(input);
        return { ok: true };
      },
    });

    const mode = createContactMode({
      name: "Escalation test",
      routing: {
        urgent: { channels: ["in-app", "push", "pager"], strategy: "one-after-another", stepWaitMs: 5 * 60_000 },
        normal: { channels: ["in-app", "push"], strategy: "one-after-another", stepWaitMs: 5 * 60_000 },
        low: { channels: ["in-app"], strategy: "all-at-once" },
      },
    });
    switchContactMode({ modeId: mode.mode.id });

    const asked = await askOperator({
      question: "Approve the production database failover cutover?",
      tagline: "Failover cutover ready for staging-checked replica",
      urgency: "urgent",
      reason: "Primary database read latency crossed 2s",
      source: { kind: "agent", agentId: "ready", sessionKey: CHAT },
      options: ["Approve", "Hold"],
      recommendation: "Approve",
    });

    expect(asked.notifiedChannels).toEqual(["in-app"]);
    expect(webAlerts).toHaveLength(1);
    expect(webAlerts[0]).toMatchObject({
      type: "deliver",
      itemId: asked.requestId,
      kind: "question",
      level: "urgent",
      navigation: { openItem: true },
    });
    expect(getOperatorRequest(asked.requestId)?.tagline).toBe("Failover cutover ready for staging-checked replica");

    // Step 2: advance past waitMinutes (5 min) -> escalates to phone with tagline and webPath.
    vi.setSystemTime(START + 6 * 60_000);
    const step2 = await escalateDueReminders();
    expect(step2.escalated).toBe(1);
    expect(phoneRequests).toHaveLength(1);
    expect(phoneRequests[0]).toMatchObject({
      requestId: asked.requestId,
      itemId: asked.requestId,
      webPath: `/apps/arc/arc-live?entry=${encodeURIComponent(asked.requestId)}`,
      level: "urgent",
      reason: "Primary database read latency crossed 2s",
      previewSource: "Failover cutover ready for staging-checked replica",
    });

    const apns = buildApnsPushMessage(
      phoneRequests[0],
      { preview: true, refKey: REF_KEY },
      { instanceOrigin: "https://arc.example.com", allowPreviews: true, nowMs: Date.now() },
    );
    expect(apns.payload.webPath).toBe(`/apps/arc/arc-live?entry=${encodeURIComponent(asked.requestId)}`);
    expect(apns.payload.reason).toBe("Primary database read latency crossed 2s");
    expect((apns.payload.aps as { alert: { body: string } }).alert.body).toBe(
      "Failover cutover ready for staging-checked replica",
    );

    const fcm = buildFcmPushMessage(
      phoneRequests[0],
      { preview: true, token: "tok", refKey: REF_KEY },
      { instanceOrigin: "https://arc.example.com", allowPreviews: true, nowMs: Date.now() },
    );
    expect((fcm.message.data as Record<string, string>).webPath).toBe(
      `/apps/arc/arc-live?entry=${encodeURIComponent(asked.requestId)}`,
    );

    // Step 3: advance another 6 min -> escalates to full-payload channel with tagline and Urgent prefix.
    vi.setSystemTime(START + 12 * 60_000);
    const step3 = await escalateDueReminders();
    expect(step3.escalated).toBe(1);
    expect(customDeliveries).toHaveLength(1);
    expect(customDeliveries[0].text).toBe("Failover cutover ready for staging-checked replica");
    expect(
      formatTextWithUrgentReason(customDeliveries[0].text, customDeliveries[0].level, customDeliveries[0].reason),
    ).toBe("Urgent: Primary database read latency crossed 2s\n\nFailover cutover ready for staging-checked replica");
  });
});
