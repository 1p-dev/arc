/**
 * Unified notification router tests and Round 2 N-07 proofs:
 *
 * 1. Single declaration + availability snapshot per route call (#674 P3-5).
 * 2. Missing, unregistered, and unavailable rows skipped cleanly without error.
 * 3. Three strategies: `all-at-once` (first answer settles all), `best-one`
 *    (first available + immediate failover on error + default for contacts
 *    without modes), and `one-after-another` (step 0 -> stepWaitMs via
 *    deadline-timer.ts, persisted `escalationStep` across restarts, immediate
 *    failover on error/unavailability, spin guard on corrupt due rows).
 * 4. D5: inbox records first even with empty rule channels or corrupt
 *    `operator.json` / mode lookup failure (logs loudly, falls back to in-app).
 * 5. Proof 1: day-one `Current` parity, send-for-send, against mai's masked
 *    `operator.json` shape and on a fresh install.
 * 6. Proof 2: mai real data (220/280 normal questions in 7 days were quiet) —
 *    proves where `quiet` / `normal` questions go under `Current`, `Work`, and
 *    `Sleep`.
 * 7. Proof 3: no replay when a timed mode expires (#676 P3-5).
 * 8. Proof 4: operator identity — only `verified && verifiedBy === "operator"`
 *    configured rows (plus self-registered rows) count as operator (#680 P1-1).
 * 9. Proof 5: Urgent reason reaches every channel (`Urgent: <reason>\n\n` on
 *    full-payload channels; push only through N-04's `allowPreview` gate).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeadlineTimer } from "../channels/operator/deadline-timer.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  escalateDueReminders,
  getOperatorRequest,
  isConfiguredOperatorChannelTarget,
  listOperatorRequestDeliveries,
  listOperatorRequests,
  notifyOperator,
  respondToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "../channels/operator/registry.js";
import { setupOperatorChannel, stopOperatorTimeoutSweep } from "../channels/operator/setup.js";
import {
  listUnverifiedOperatorChannelRows,
  migrateOperatorJsonToContactCard,
  readOperatorChannelConfig,
} from "../channels/operator/store.js";
import type { ChannelPlugin } from "../channels/plugins/types.plugin.js";
import {
  addChannel,
  createContact,
  MAIN_LIST_ID,
  OPERATOR_VERIFIER,
  reorderChannels,
} from "../flowdown/runtime/contacts.js";
import { ensureOperatorCard } from "../flowdown/runtime/operator-card.js";
import { isOperatorChannelConfigSender } from "../infra/exec-approval-chat-approver.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import type { PlayerOnePluginApi } from "../plugins/types.js";
import { buildApnsPushMessage, type PushNotification } from "../push/notification.js";
import {
  clearNotificationChannelsForTests,
  createMessagingNotificationChannel,
  createPhoneNotificationChannel,
  createWebUiNotificationChannel,
  ensureOperatorModesSeeded,
  expireDueContactModes,
  getActiveContactMode,
  listContactModes,
  planNotificationRoute,
  registerNotificationChannel,
  resolveContactRouteRows,
  routeNotification,
  switchContactMode,
  updateContactMode,
  type NotificationChannel,
  type NotificationChannelCapabilities,
  type NotificationDeliveryInput,
  type NotificationDeliveryResult,
  type NotificationUpdateInput,
  type PhoneRingInput,
  type PhoneRingOutcome,
  type WebUiAlertPayload,
} from "./index.js";
import type { NotificationRouteItem } from "./router.js";

const START_MS = Date.parse("2026-11-30T10:00:00.000Z");
/** A phone registration's collapse-id and chatRef key, made up for the test. */
const PUSH_REF_KEY = Buffer.alloc(32, 7).toString("base64url");
const AGENT_SOURCE = { kind: "agent", agentId: "main", sessionKey: "agent:main:aa:chat-1" } as const;

/** Masked mai operator.json shape (30 Nov 2026). */
const MAI_OPERATOR_JSON = {
  channels: {
    telegram: [{ chat_id: "100000001" }],
    email: [{ to: "operator-primary@example.com", account: "acct_mail", label: "primary" }],
  },
  routing: {
    critical: ["telegram", "in-app"],
    normal: ["telegram", "in-app"],
    fyi: ["telegram"],
    default: [],
  },
};

let tmpDir: string;
let dbPath: string;
const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
const prevConfigHome = process.env.PLAYER_ONE_CONFIG_HOME;

function makeMockChannel(params: {
  id: string;
  available?: () => boolean;
  unavailableReason?: string;
  canUpdate?: boolean;
  deliver?: (input: NotificationDeliveryInput) => Promise<NotificationDeliveryResult>;
  update?: (input: NotificationUpdateInput) => Promise<boolean>;
  addressKey?: string;
}): {
  channel: NotificationChannel;
  deliveries: NotificationDeliveryInput[];
  updates: NotificationUpdateInput[];
  declareSpy: ReturnType<typeof vi.fn>;
  canDeliverSpy: ReturnType<typeof vi.fn>;
} {
  const deliveries: NotificationDeliveryInput[] = [];
  const updates: NotificationUpdateInput[] = [];
  const caps: NotificationChannelCapabilities = {
    id: params.id,
    label: params.id,
    addressing: {
      kind: "configured",
      fields: [{ key: params.addressKey ?? "address", label: "Address" }],
      multiple: true,
    },
    payload: { content: "full", markdown: true },
    answering: { modes: ["native-reply", "text-reply"] },
    canUpdate: params.canUpdate ?? true,
    navigation: { openItem: false, openChat: false, openFreshChat: false },
    testable: true,
  };
  const declareSpy = vi.fn(() => caps);
  const canDeliverSpy = vi.fn(() =>
    (params.available ? params.available() : true)
      ? ({ ok: true } as const)
      : ({ ok: false, reason: params.unavailableReason ?? "offline" } as const),
  );
  const channel: NotificationChannel = {
    id: params.id,
    declare: declareSpy,
    canDeliverNow: canDeliverSpy,
    deliver: async (input) => {
      deliveries.push(input);
      if (params.deliver) {
        return await params.deliver(input);
      }
      return {
        ok: true,
        deliveries: (input.targets ?? [{ address: "default" }]).map((t, idx) => ({
          conversationId: Object.values(t)[0] ?? "conv",
          messageId: `${params.id}-msg-${deliveries.length}-${idx}`,
          ...(t.account ? { accountId: t.account } : {}),
        })),
      };
    },
    ...(params.canUpdate !== false
      ? {
          update: async (input) => {
            updates.push(input);
            return params.update ? await params.update(input) : true;
          },
        }
      : {}),
  };
  return { channel, deliveries, updates, declareSpy, canDeliverSpy };
}

function makeMessagingPlugin(id: string, markdown = true): ChannelPlugin {
  return {
    id,
    meta: { id, label: id, blurb: `${id} test plugin` },
    capabilities: { chatTypes: ["direct"], reply: true },
    config: {
      listAccountIds: () => ["main"],
      resolveAccount: () => ({ enabled: true, configured: true }),
      defaultAccountId: () => "main",
      isEnabled: () => true,
      isConfigured: () => true,
    },
    messaging: {
      notificationAddressFields: [{ key: "chat_id", label: "Chat ID" }],
    },
    outbound: {
      deliveryMode: "direct",
      chunkerMode: markdown ? "markdown" : "text",
      sendText: async () => ({ channel: id, messageId: "m-1" }),
      sendPayload: async () => ({ channel: id, messageId: "m-1" }),
    },
    actions: {
      describeMessageTool: () => ({
        actions: ["send", "edit"],
        capabilities: ["buttons"],
      }),
    },
  } as unknown as ChannelPlugin;
}

function seedMaiOperatorCardAndJson(): {
  operatorId: string;
  whatsappRowId: string;
  emailPrimaryRowId: string;
  emailSecondaryRowId: string;
  telegramRowId: string;
} {
  fs.writeFileSync(path.join(tmpDir, "operator.json"), JSON.stringify(MAI_OPERATOR_JSON), "utf8");
  const operator = createContact({
    listId: MAIN_LIST_ID,
    displayName: "Operator",
    kind: "operator",
    isPrimary: true,
  });
  const wa = addChannel({
    contactId: operator.id,
    channel: "whatsapp",
    address: "+15550100001",
    verified: false,
    priority: 4,
  });
  const em1 = addChannel({
    contactId: operator.id,
    channel: "email",
    address: "operator-primary@example.com",
    account: "acct_mail",
    verified: true,
    priority: 3,
  });
  const em2 = addChannel({
    contactId: operator.id,
    channel: "email",
    address: "operator-secondary@example.com",
    verified: true,
    priority: 2,
  });
  const tg = addChannel({
    contactId: operator.id,
    channel: "telegram",
    address: "100000001",
    account: "main",
    verified: false,
    priority: 1,
  });
  reorderChannels(operator.id, [wa.id, em1.id, em2.id, tg.id]);
  migrateOperatorJsonToContactCard();
  ensureOperatorModesSeeded(operator.id, { now: START_MS });
  return {
    operatorId: operator.id,
    whatsappRowId: wa.id,
    emailPrimaryRowId: em1.id,
    emailSecondaryRowId: em2.id,
    telegramRowId: tg.id,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START_MS);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "n07-router-"));
  dbPath = path.join(tmpDir, "orchestration.db");
  process.env.PLAYER_ONE_STATE_DIR = tmpDir;
  process.env.PLAYER_ONE_CONFIG_HOME = tmpDir;
  setOrchestrationDbPathForTests(dbPath);
  clearNotificationChannelsForTests();
  clearOperatorChannelAdapters();
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  stopOperatorDeadlineTimer();
});

afterEach(() => {
  stopOperatorTimeoutSweep();
  stopOperatorDeadlineTimer();
  vi.useRealTimers();
  clearNotificationChannelsForTests();
  clearOperatorChannelAdapters();
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  if (prevStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
  }
  if (prevConfigHome === undefined) {
    delete process.env.PLAYER_ONE_CONFIG_HOME;
  } else {
    process.env.PLAYER_ONE_CONFIG_HOME = prevConfigHome;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("N-07 notification router — core mechanics", () => {
  it("reads declarations and availability once per route call, not per row (#674 P3-5)", async () => {
    const tg = makeMockChannel({ id: "telegram", addressKey: "chat_id" });
    const email = makeMockChannel({ id: "email", addressKey: "address" });
    registerNotificationChannel(tg.channel);
    registerNotificationChannel(email.channel);

    const contact = createContact({ listId: MAIN_LIST_ID, displayName: "Alice", kind: "customer" });
    addChannel({ contactId: contact.id, channel: "telegram", address: "111" });
    addChannel({ contactId: contact.id, channel: "telegram", address: "222" });
    addChannel({ contactId: contact.id, channel: "email", address: "alice1@example.com" });
    addChannel({ contactId: contact.id, channel: "email", address: "alice2@example.com" });

    // Clear setup-time declaration reads from `addChannel` so we measure strictly `routeNotification`.
    tg.declareSpy.mockClear();
    tg.canDeliverSpy.mockClear();
    email.declareSpy.mockClear();
    email.canDeliverSpy.mockClear();

    const res = await routeNotification(
      {
        kind: "question",
        tags: ["source:agent", "kind:question"],
        senderName: "Main",
        text: "Confirm?",
        expectReply: true,
      },
      "normal",
      contact.id,
      { ruleOverride: { channels: ["*"], strategy: "all-at-once" } },
    );

    expect(res.notifiedChannels).toEqual(["telegram", "email"]);
    expect(tg.declareSpy).toHaveBeenCalledTimes(1);
    expect(tg.canDeliverSpy).toHaveBeenCalledTimes(1);
    expect(email.declareSpy).toHaveBeenCalledTimes(1);
    expect(email.canDeliverSpy).toHaveBeenCalledTimes(1);
  });

  it("skips missing, unregistered, and unavailable rows without error", async () => {
    const disabled = makeMockChannel({ id: "slack", available: () => false, unavailableReason: "account_disabled" });
    const tg = makeMockChannel({ id: "telegram", addressKey: "chat_id" });
    registerNotificationChannel(disabled.channel);
    registerNotificationChannel(tg.channel);

    const contact = createContact({ listId: MAIN_LIST_ID, displayName: "Bob", kind: "customer" });
    addChannel({ contactId: contact.id, channel: "unregistered-chan", address: "u1" });
    addChannel({ contactId: contact.id, channel: "slack", address: "U123" });
    addChannel({ contactId: contact.id, channel: "telegram", address: "777" });

    const res = await routeNotification(
      {
        kind: "notice",
        tags: ["source:agent", "kind:notice"],
        senderName: "Main",
        text: "Hello",
        expectReply: false,
      },
      "normal",
      contact.id,
      {
        ruleOverride: { channels: ["nonexistent", "unregistered-chan", "slack", "telegram"], strategy: "all-at-once" },
      },
    );

    expect(res.notifiedChannels).toEqual(["telegram"]);
    expect(res.failedChannels).toEqual([]);
    expect(disabled.deliveries).toHaveLength(0);
    expect(tg.deliveries).toHaveLength(1);
  });

  it("all-at-once: delivers to every available step and first answer settles all copies", async () => {
    const tg = makeMockChannel({ id: "telegram", addressKey: "chat_id" });
    const slack = makeMockChannel({ id: "slack", addressKey: "user_id" });
    registerNotificationChannel(tg.channel);
    registerNotificationChannel(slack.channel);

    const op = ensureOperatorCard();
    addChannel({
      contactId: op.id,
      channel: "telegram",
      address: "111",
      verified: true,
      verifiedBy: OPERATOR_VERIFIER,
    });
    addChannel({ contactId: op.id, channel: "slack", address: "U1", verified: true, verifiedBy: OPERATOR_VERIFIER });
    switchContactMode({
      contactId: op.id,
      override: {
        name: "Both",
        routing: {
          urgent: { channels: ["telegram", "slack"], strategy: "all-at-once" },
          normal: { channels: ["telegram", "slack"], strategy: "all-at-once" },
          low: { channels: [], strategy: "all-at-once" },
        },
      },
      now: START_MS,
    });

    const asked = await askOperator({ question: "Ship now?", source: AGENT_SOURCE, urgency: "normal" });
    expect(asked.notifiedChannels).toEqual(["telegram", "slack"]);
    expect(tg.deliveries).toHaveLength(1);
    expect(slack.deliveries).toHaveLength(1);

    const answered = await respondToOperatorRequest({ requestId: asked.requestId, answer: "Yes", via: "telegram" });
    expect(answered.ok).toBe(true);
    // Settling updates BOTH delivered copies.
    expect(tg.updates).toHaveLength(1);
    expect(slack.updates).toHaveLength(1);
    expect(tg.updates[0]?.outcome).toBe("answered");
    expect(slack.updates[0]?.outcome).toBe("answered");
  });

  it("best-one: stops after first successful step (kills M3), fails over on error, and defaults for contacts with no modes", async () => {
    let primaryShouldFail = false;
    const primary = makeMockChannel({
      id: "slack",
      deliver: async (input) =>
        primaryShouldFail
          ? { ok: false, error: "rate_limited" }
          : {
              ok: true,
              deliveries: [{ conversationId: input.targets?.[0]?.address ?? "U99", messageId: "sl-1" }],
            },
    });
    const offline = makeMockChannel({ id: "signal", available: () => false });
    const fallback = makeMockChannel({ id: "telegram", addressKey: "chat_id" });
    registerNotificationChannel(offline.channel);
    registerNotificationChannel(primary.channel);
    registerNotificationChannel(fallback.channel);

    const customer = createContact({ listId: MAIN_LIST_ID, displayName: "Carol", kind: "customer" });
    const r0 = addChannel({ contactId: customer.id, channel: "signal", address: "+1555" });
    const r1 = addChannel({ contactId: customer.id, channel: "slack", address: "U99" });
    const r2 = addChannel({ contactId: customer.id, channel: "telegram", address: "999" });
    reorderChannels(customer.id, [r0.id, r1.id, r2.id]);

    // Case 1 (kills M3): when the first available step succeeds, later steps stay completely silent.
    const firstWin = await routeNotification(
      {
        kind: "question",
        tags: ["source:flow", "kind:question"],
        senderName: "Billing Flow",
        text: "Approve first invoice?",
        expectReply: true,
      },
      "normal",
      customer.id,
    );
    expect(firstWin.plan.rule).toEqual({ channels: ["*"], strategy: "best-one" });
    expect(offline.deliveries).toHaveLength(0);
    expect(primary.deliveries).toHaveLength(1);
    expect(fallback.deliveries).toHaveLength(0);
    expect(firstWin.notifiedChannels).toEqual(["slack"]);
    expect(firstWin.failedChannels).toEqual([]);

    // Case 2 (kills M4): when the first available step fails, fail over immediately to the next step.
    primaryShouldFail = true;
    primary.deliveries.length = 0;
    const failover = await routeNotification(
      {
        kind: "question",
        tags: ["source:flow", "kind:question"],
        senderName: "Billing Flow",
        text: "Approve second invoice?",
        expectReply: true,
      },
      "normal",
      customer.id,
    );

    expect(failover.plan.rule).toEqual({ channels: ["*"], strategy: "best-one" });
    expect(offline.deliveries).toHaveLength(0);
    expect(primary.deliveries).toHaveLength(1);
    expect(fallback.deliveries).toHaveLength(1);
    expect(failover.notifiedChannels).toEqual(["telegram"]);
    expect(failover.failedChannels).toEqual([{ channel: "slack", error: "rate_limited" }]);
  });

  it("one-after-another: advances step-by-step across restarts without resetting or repeating steps", async () => {
    const webAlerts: WebUiAlertPayload[] = [];
    const phoneSends: NotificationDeliveryInput[] = [];
    const tg = makeMockChannel({ id: "telegram", addressKey: "chat_id" });
    let browserConnected = true;

    registerNotificationChannel(
      createWebUiNotificationChannel({
        hasConnectedBrowser: () => browserConnected,
        emitAlert: (payload) => webAlerts.push(payload),
        now: () => Date.now(),
      }),
    );
    registerNotificationChannel(
      createPhoneNotificationChannel({
        hasPhone: () => true,
        notify: async (input) => {
          phoneSends.push(input);
          return true;
        },
      }),
    );
    registerNotificationChannel(tg.channel);

    const op = ensureOperatorCard();
    addChannel({
      contactId: op.id,
      channel: "telegram",
      address: "100000001",
      verified: true,
      verifiedBy: OPERATOR_VERIFIER,
    });
    ensureOperatorModesSeeded(op.id, { now: START_MS });
    // Work mode Normal: ["in-app", "push", "telegram"], one-after-another (10 min).
    switchContactMode({ contactId: op.id, modeId: "work", now: START_MS });

    // Step 0: browser connected -> delivers to in-app only, persists escalationStep = 0 and remindAt = +10m.
    const asked = await askOperator({ question: "Review PR #42?", source: AGENT_SOURCE, urgency: "normal" });
    expect(asked.notifiedChannels).toEqual(["in-app"]);
    expect(webAlerts).toHaveLength(1);
    expect(phoneSends).toHaveLength(0);
    expect(tg.deliveries).toHaveLength(0);

    const afterStep0 = getOperatorRequest(asked.requestId);
    expect(afterStep0?.escalationStep).toBe(0);
    expect(afterStep0?.remindAt).toBe(new Date(START_MS + 10 * 60_000).toISOString());

    // Simulate process restart by closing and reopening the SQLite file.
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(dbPath);

    // Before 10m -> no advance.
    vi.setSystemTime(START_MS + 9 * 60_000);
    expect(await escalateDueReminders()).toEqual({ escalated: 0 });
    expect(phoneSends).toHaveLength(0);

    // At 10m -> advances to step 1 (push), never repeating step 0 (in-app), sets escalationStep = 1, remindAt = +20m.
    vi.setSystemTime(START_MS + 10 * 60_000);
    expect(await escalateDueReminders()).toEqual({ escalated: 1 });
    expect(webAlerts).toHaveLength(1);
    expect(phoneSends).toHaveLength(1);
    expect(tg.deliveries).toHaveLength(0);

    const afterStep1 = getOperatorRequest(asked.requestId);
    expect(afterStep1?.escalationStep).toBe(1);
    expect(afterStep1?.remindAt).toBe(new Date(START_MS + 20 * 60_000).toISOString());
    expect(afterStep1?.escalatedAt).toBeUndefined();

    // Second restart before step 2.
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(dbPath);

    // At 20m -> advances to step 2 (telegram), marks escalatedAt, clears remindAt.
    vi.setSystemTime(START_MS + 20 * 60_000);
    expect(await escalateDueReminders()).toEqual({ escalated: 1 });
    expect(tg.deliveries).toHaveLength(1);
    expect(phoneSends).toHaveLength(1);

    const afterStep2 = getOperatorRequest(asked.requestId);
    expect(afterStep2?.escalationStep).toBe(2);
    expect(afterStep2?.remindAt).toBeUndefined();
    expect(afterStep2?.escalatedAt).toBe(new Date(START_MS + 20 * 60_000).toISOString());

    // No further sends on later sweeps.
    vi.setSystemTime(START_MS + 40 * 60_000);
    expect(await escalateDueReminders()).toEqual({ escalated: 0 });
    expect(tg.deliveries).toHaveLength(1);

    // When step 0 (in-app) is unavailable, one-after-another immediately advances to step 1 (push).
    browserConnected = false;
    const askedOffline = await askOperator({ question: "Browser closed?", source: AGENT_SOURCE, urgency: "normal" });
    expect(askedOffline.notifiedChannels).toEqual(["push"]);
    expect(getOperatorRequest(askedOffline.requestId)?.escalationStep).toBe(1);
  });

  it("deadline-timer spin guard backs off on corrupt or persistently failing due rows (#676 P3-7)", async () => {
    let clock = START_MS;
    const scheduled: Array<{ fn: () => void; ms: number }> = [];
    const stuckDue = new Date(START_MS - 1_000).toISOString();
    let runCount = 0;

    const timer = createDeadlineTimer({
      now: () => clock,
      nextDue: () => stuckDue,
      runDue: async () => {
        runCount += 1;
        // Simulate a corrupt row that never clears from nextDue().
      },
      setTimer: (fn, ms) => {
        scheduled.push({ fn, ms });
        return scheduled.length as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: () => undefined,
    });

    timer.start();
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]?.ms).toBe(0);

    // Fire 1 -> row stayed due -> backs off 1s instead of spinning at 0ms.
    scheduled[0].fn();
    await Promise.resolve();
    await Promise.resolve();
    expect(runCount).toBe(1);
    expect(scheduled).toHaveLength(2);
    expect(scheduled[1]?.ms).toBe(1_000);

    // Fire 2 -> still stuck -> exponential backoff to 2s.
    clock += 1_000;
    scheduled[1].fn();
    await Promise.resolve();
    await Promise.resolve();
    expect(runCount).toBe(2);
    expect(scheduled[2]?.ms).toBe(2_000);

    // External arm() for the same stuck row does NOT reset the backoff delay to 0.
    timer.arm();
    expect(scheduled).toHaveLength(3);

    timer.stop();
  });

  it("D5: always records inbox first with empty rule channels and on corrupt operator.json (logs loudly, falls back to in-app)", async () => {
    const webAlerts: WebUiAlertPayload[] = [];
    registerNotificationChannel(
      createWebUiNotificationChannel({
        hasConnectedBrowser: () => true,
        emitAlert: (payload) => webAlerts.push(payload),
        now: () => Date.now(),
      }),
    );

    // Case 1: corrupt operator.json before migration -> inbox STILL records, loud error logged,
    // falls back to in-app, and never writes an empty operator_channel_routing or contact_modes row.
    fs.writeFileSync(path.join(tmpDir, "operator.json"), "{ not valid json", "utf8");
    const asked = await askOperator({ question: "Corrupt config ask?", source: AGENT_SOURCE, urgency: "normal" });
    expect(getOperatorRequest(asked.requestId)).toMatchObject({
      id: asked.requestId,
      question: "Corrupt config ask?",
      status: "pending",
    });
    expect(asked.notifiedChannels).toEqual(["in-app"]);
    expect(webAlerts).toHaveLength(1);
    expect(getOrchestrationDb().prepare("SELECT COUNT(*) AS n FROM operator_channel_routing").get()).toEqual({ n: 0 });
    expect(getOrchestrationDb().prepare("SELECT COUNT(*) AS n FROM contact_modes").get()).toEqual({ n: 0 });

    // Case 2: repair operator.json, switch to Sleep (Normal/Low = []), inbox STILL records with 0 channel sends.
    fs.writeFileSync(path.join(tmpDir, "operator.json"), JSON.stringify(MAI_OPERATOR_JSON), "utf8");
    const op = ensureOperatorCard();
    switchContactMode({ contactId: op.id, modeId: "sleep", now: START_MS });
    webAlerts.length = 0;

    const sleepAsk = await askOperator({ question: "Quiet night question?", source: AGENT_SOURCE, urgency: "normal" });
    expect(sleepAsk.notifiedChannels).toEqual([]);
    expect(sleepAsk.failedChannels).toEqual([]);
    expect(getOperatorRequest(sleepAsk.requestId)).toMatchObject({ status: "pending", channels: [] });
    expect(webAlerts).toHaveLength(0);

    const sleepNotice = await notifyOperator({ message: "Nightly backup ok", source: AGENT_SOURCE, urgency: "low" });
    expect(sleepNotice.notifiedChannels).toEqual([]);
    expect(listOperatorRequests({ unreadNotices: true }).map((r) => r.id)).toContain(sleepNotice.requestId);
  });
});

describe("N-07 required proofs", () => {
  it("Proof 1: day-one Current parity send-for-send against mai's masked operator.json and on a fresh install", async () => {
    const webAlerts: WebUiAlertPayload[] = [];
    const phoneSends: NotificationDeliveryInput[] = [];
    let phoneRegistered = true;
    let browserConnected = true;

    const tg = makeMockChannel({ id: "telegram", addressKey: "chat_id" });
    const email = makeMockChannel({ id: "email", addressKey: "address" });
    const whatsapp = makeMockChannel({ id: "whatsapp", addressKey: "phone" });

    registerNotificationChannel(
      createWebUiNotificationChannel({
        hasConnectedBrowser: () => browserConnected,
        emitAlert: (payload) => webAlerts.push(payload),
        now: () => Date.now(),
      }),
    );
    registerNotificationChannel(
      createPhoneNotificationChannel({
        hasPhone: () => phoneRegistered,
        notify: async (input) => {
          phoneSends.push(input);
          return true;
        },
      }),
    );
    registerNotificationChannel(tg.channel);
    registerNotificationChannel(email.channel);
    registerNotificationChannel(whatsapp.channel);

    seedMaiOperatorCardAndJson();

    // Baseline parity comparison vs pre-N-07 mai Current routing:
    // - Critical/Urgent ask:   base ["telegram","in-app","push"] -> head identical
    // - Normal question:       base ["telegram","in-app","push"] -> head identical
    // - Normal notice:         base ["telegram","in-app"]        -> head ["telegram","in-app","push"] (contract §4.3)
    // - FYI/Low notice:        base ["telegram","in-app"]        -> head identical
    const crit = await askOperator({
      question: "Server down?",
      source: AGENT_SOURCE,
      urgency: "critical",
      reason: "Health check failed.",
    });
    expect(crit.notifiedChannels).toEqual(["telegram", "in-app", "push"]);
    expect(crit.failedChannels).toEqual([]);

    // Normal question -> telegram + push + in-app.
    const normAsk = await askOperator({ question: "Merge PR?", source: AGENT_SOURCE, urgency: "normal" });
    expect(normAsk.notifiedChannels).toEqual(["telegram", "in-app", "push"]);
    expect(normAsk.failedChannels).toEqual([]);

    // Normal notice -> telegram + push + in-app (the single contracted §4.3 change vs base).
    const normNotice = await notifyOperator({ message: "Deploy finished", source: AGENT_SOURCE, urgency: "normal" });
    expect(normNotice.notifiedChannels).toEqual(["telegram", "in-app", "push"]);
    expect(normNotice.failedChannels).toEqual([]);

    // FYI/Low -> telegram + in-app (NO push).
    const fyi = await notifyOperator({ message: "Backup finished", source: AGENT_SOURCE, urgency: "fyi" });
    expect(fyi.notifiedChannels).toEqual(["telegram", "in-app"]);
    expect(fyi.failedChannels).toEqual([]);

    expect(tg.deliveries).toHaveLength(4);
    expect(
      tg.deliveries.every((d) => d.targets?.[0]?.chat_id === "100000001" && d.targets?.[0]?.account === "main"),
    ).toBe(true);
    expect(phoneSends).toHaveLength(3);
    expect(webAlerts).toHaveLength(4);
    expect(email.deliveries).toHaveLength(0);
    expect(whatsapp.deliveries).toHaveLength(0);

    // Without phone registered -> push skipped cleanly with zero errors.
    phoneRegistered = false;
    const noPhone = await askOperator({ question: "No phone?", source: AGENT_SOURCE, urgency: "normal" });
    expect(noPhone.notifiedChannels).toEqual(["telegram", "in-app"]);
    expect(noPhone.failedChannels).toEqual([]);

    // Without browser connected -> in-app skipped cleanly, inbox still recorded, zero errors.
    browserConnected = false;
    const noBrowser = await askOperator({ question: "No browser?", source: AGENT_SOURCE, urgency: "normal" });
    expect(noBrowser.notifiedChannels).toEqual(["telegram"]);
    expect(noBrowser.failedChannels).toEqual([]);
    expect(getOperatorRequest(noBrowser.requestId)?.status).toBe("pending");

    // Fresh install (clean DB, no operator.json): Current seeds push + in-app for urgent/normal, in-app for low.
    closeOrchestrationDb();
    const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), "n07-fresh-"));
    try {
      process.env.PLAYER_ONE_STATE_DIR = freshDir;
      process.env.PLAYER_ONE_CONFIG_HOME = freshDir;
      setOrchestrationDbPathForTests(path.join(freshDir, "orchestration.db"));
      browserConnected = true;
      phoneRegistered = true;

      const freshNormal = await askOperator({ question: "Fresh install?", source: AGENT_SOURCE, urgency: "normal" });
      expect(freshNormal.notifiedChannels).toEqual(["push", "in-app"]);
      expect(freshNormal.failedChannels).toEqual([]);

      const freshLow = await notifyOperator({ message: "Welcome", source: AGENT_SOURCE, urgency: "low" });
      expect(freshLow.notifiedChannels).toEqual(["in-app"]);
      expect(freshLow.failedChannels).toEqual([]);
    } finally {
      closeOrchestrationDb();
      fs.rmSync(freshDir, { recursive: true, force: true });
    }
  });

  it("Proof 2 (mai real data: 220/280 normal questions were quiet): proves where quiet/normal go under Current, Work, and Sleep", async () => {
    const webAlerts: WebUiAlertPayload[] = [];
    const phoneSends: NotificationDeliveryInput[] = [];
    const tg = makeMockChannel({ id: "telegram", addressKey: "chat_id" });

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
          phoneSends.push(input);
          return true;
        },
      }),
    );
    registerNotificationChannel(tg.channel);

    const { operatorId } = seedMaiOperatorCardAndJson();

    // 1. Under Current (mai's day-one mode): quiet is an alias for normal -> goes immediately to telegram, in-app, push.
    const underCurrent = await askOperator({
      question: "Previously quiet question?",
      source: AGENT_SOURCE,
      urgency: "quiet",
      quiet: { remindAfterMs: 10 * 60_000 },
    });
    expect(underCurrent.notifiedChannels).toEqual(["telegram", "in-app", "push"]);
    expect(getOperatorRequest(underCurrent.requestId)?.urgency).toBe("normal");
    expect(getOperatorRequest(underCurrent.requestId)?.remindAt).toBeUndefined();

    // 2. Under Work: Normal/quiet goes to in-app first (when browser connected), waits 10m before push, then telegram.
    switchContactMode({ contactId: operatorId, modeId: "work", now: START_MS });
    tg.deliveries.length = 0;
    phoneSends.length = 0;
    webAlerts.length = 0;

    const underWork = await askOperator({ question: "Work mode question?", source: AGENT_SOURCE, urgency: "quiet" });
    expect(underWork.notifiedChannels).toEqual(["in-app"]);
    expect(webAlerts).toHaveLength(1);
    expect(phoneSends).toHaveLength(0);
    expect(tg.deliveries).toHaveLength(0);
    expect(getOperatorRequest(underWork.requestId)?.remindAt).toBe(new Date(START_MS + 10 * 60_000).toISOString());

    // 3. Under Sleep: Normal/quiet records in inbox only, reaches zero channels.
    switchContactMode({ contactId: operatorId, modeId: "sleep", now: START_MS });
    webAlerts.length = 0;

    const underSleep = await askOperator({ question: "Sleep mode question?", source: AGENT_SOURCE, urgency: "quiet" });
    expect(underSleep.notifiedChannels).toEqual([]);
    expect(webAlerts).toHaveLength(0);
    expect(phoneSends).toHaveLength(0);
    expect(tg.deliveries).toHaveLength(0);
    expect(getOperatorRequest(underSleep.requestId)?.status).toBe("pending");
  });

  it("Proof 3: no replay when a timed mode expires (#676 P3-5)", async () => {
    const tg = makeMockChannel({ id: "telegram", addressKey: "chat_id" });
    registerNotificationChannel(tg.channel);

    const { operatorId } = seedMaiOperatorCardAndJson();

    // Switch to timed Sleep for 1 hour.
    const endsAt = new Date(START_MS + 60 * 60_000).toISOString();
    switchContactMode({ contactId: operatorId, modeId: "sleep", endsAt, now: START_MS });

    const heldAsk = await askOperator({ question: "Held during sleep?", source: AGENT_SOURCE, urgency: "normal" });
    const heldNotice = await notifyOperator({ message: "Held notice", source: AGENT_SOURCE, urgency: "low" });
    expect(heldAsk.notifiedChannels).toEqual([]);
    expect(heldNotice.notifiedChannels).toEqual([]);
    expect(tg.deliveries).toHaveLength(0);
    expect(listOperatorRequestDeliveries(heldAsk.requestId)).toEqual([]);

    // Expire Sleep (reverts to Current, which routes Normal to telegram).
    const afterExpiry = START_MS + 61 * 60_000;
    vi.setSystemTime(afterExpiry);
    const reverted = expireDueContactModes(afterExpiry);
    expect(reverted).toEqual([operatorId]);
    expect(getActiveContactMode(operatorId, afterExpiry)?.modeId).toBe("current");

    // Running escalation sweep also never replays items held during Sleep.
    expect(await escalateDueReminders()).toEqual({ escalated: 0 });
    expect(tg.deliveries).toHaveLength(0);
    expect(listOperatorRequestDeliveries(heldAsk.requestId)).toEqual([]);

    // A NEW item asked after expiry routes normally under Current.
    const freshAsk = await askOperator({ question: "After wake?", source: AGENT_SOURCE, urgency: "normal" });
    expect(freshAsk.notifiedChannels).toEqual(["telegram"]);
    expect(tg.deliveries).toHaveLength(1);
  });

  it("Proof 4 (Probe B + P3-1): operator identity — only verified && verifiedBy='operator' rows count across every path (#680 P1-1)", async () => {
    let tgShouldFail = false;
    const tg = makeMockChannel({
      id: "telegram",
      addressKey: "chat_id",
      deliver: async (input) =>
        tgShouldFail
          ? { ok: false, error: "tg_down" }
          : {
              ok: true,
              deliveries: [{ conversationId: input.targets?.[0]?.chat_id ?? "100000001", messageId: "tg-ok" }],
            },
    });
    const email = makeMockChannel({ id: "email", addressKey: "address" });
    const whatsapp = makeMockChannel({ id: "whatsapp", addressKey: "phone" });
    registerNotificationChannel(tg.channel);
    registerNotificationChannel(email.channel);
    registerNotificationChannel(whatsapp.channel);

    const { operatorId, whatsappRowId, emailSecondaryRowId } = seedMaiOperatorCardAndJson();
    setOperatorConfigReader(
      () => {
        const doc = readOperatorChannelConfig();
        return {
          channels: (doc.channels ?? {}) as Record<string, Record<string, string>[]>,
          routing: doc.routing ?? {},
        };
      },
      { cardBacked: true },
    );

    // 1. Work mode Urgent is ["*"] — must reach ONLY operator-vouched rows (telegram + primary email).
    switchContactMode({ contactId: operatorId, modeId: "work", now: START_MS });
    const urgent = await askOperator({
      question: "Emergency?",
      source: AGENT_SOURCE,
      urgency: "urgent",
      reason: "Production incident.",
    });
    expect(urgent.notifiedChannels).toEqual(["email", "telegram"]);
    expect(whatsapp.deliveries).toHaveLength(0);
    expect(email.deliveries).toHaveLength(1);
    expect(email.deliveries[0]?.targets?.map((t) => t.address)).toEqual(["operator-primary@example.com"]);
    expect(tg.deliveries).toHaveLength(1);

    // 2. Explicit channels & row:<id> refs (P3-1): unvouched channel/row reports `no_target_configured` (never silent).
    const explicitWa = await notifyOperator({
      message: "Ping WA",
      source: AGENT_SOURCE,
      urgency: "normal",
      channels: ["whatsapp"],
    });
    expect(explicitWa.notifiedChannels).toEqual([]);
    expect(explicitWa.failedChannels).toEqual([{ channel: "whatsapp", error: "no_target_configured" }]);

    const explicitWaRow = await notifyOperator({
      message: "Ping WA row",
      source: AGENT_SOURCE,
      urgency: "normal",
      channels: [`row:${whatsappRowId}`],
    });
    expect(explicitWaRow.notifiedChannels).toEqual([]);
    expect(explicitWaRow.failedChannels).toEqual([{ channel: `row:${whatsappRowId}`, error: "no_target_configured" }]);

    const explicitSecondEmailRow = await notifyOperator({
      message: "Ping second email row",
      source: AGENT_SOURCE,
      urgency: "normal",
      channels: [`row:${emailSecondaryRowId}`],
    });
    expect(explicitSecondEmailRow.notifiedChannels).toEqual([]);
    expect(explicitSecondEmailRow.failedChannels).toEqual([
      { channel: `row:${emailSecondaryRowId}`, error: "no_target_configured" },
    ]);

    // Explicit `email` reaches primary email only; explicit `*` reaches primary email + telegram only.
    email.deliveries.length = 0;
    tg.deliveries.length = 0;
    const explicitEmail = await notifyOperator({
      message: "Ping email",
      source: AGENT_SOURCE,
      urgency: "normal",
      channels: ["email"],
    });
    expect(explicitEmail.notifiedChannels).toEqual(["email"]);
    expect(email.deliveries.flatMap((d) => d.targets?.map((t) => t.address) ?? [])).toEqual([
      "operator-primary@example.com",
    ]);

    // 3. Test-channel path (`kind: "test"`): unverified WhatsApp fails with `no_target_configured`, email hits primary only.
    const testWa = await notifyOperator({
      message: "Test WA",
      source: AGENT_SOURCE,
      urgency: "low",
      channels: ["whatsapp"],
      kind: "test",
    });
    expect(testWa.notifiedChannels).toEqual([]);
    expect(testWa.failedChannels).toEqual([{ channel: "whatsapp", error: "no_target_configured" }]);

    // 4. Mode override naming unvouched rows directly across all three strategies.
    switchContactMode({
      contactId: operatorId,
      override: {
        name: "Probe B Override",
        routing: {
          urgent: {
            channels: [`row:${whatsappRowId}`, `row:${emailSecondaryRowId}`, "whatsapp", "email"],
            strategy: "all-at-once",
          },
          normal: {
            channels: [`row:${whatsappRowId}`, "telegram", `row:${emailSecondaryRowId}`, "email"],
            strategy: "one-after-another",
            stepWaitMs: 60_000,
          },
          low: {
            channels: [`row:${whatsappRowId}`, "telegram", `row:${emailSecondaryRowId}`, "email"],
            strategy: "best-one",
          },
        },
      },
      now: START_MS,
    });

    email.deliveries.length = 0;
    const overrideUrgent = await notifyOperator({
      message: "Override urgent",
      source: AGENT_SOURCE,
      urgency: "urgent",
      reason: "Testing override trust filter.",
    });
    expect(overrideUrgent.notifiedChannels).toEqual(["email"]);
    expect(email.deliveries.flatMap((d) => d.targets?.map((t) => t.address) ?? [])).toEqual([
      "operator-primary@example.com",
    ]);

    tg.deliveries.length = 0;
    email.deliveries.length = 0;
    const overrideNormal = await askOperator({
      question: "Override normal?",
      source: AGENT_SOURCE,
      urgency: "normal",
    });
    expect(overrideNormal.notifiedChannels).toEqual(["telegram"]);
    vi.setSystemTime(START_MS + 61_000);
    await escalateDueReminders();
    expect(email.deliveries.flatMap((d) => d.targets?.map((t) => t.address) ?? [])).toEqual([
      "operator-primary@example.com",
    ]);

    tgShouldFail = true;
    email.deliveries.length = 0;
    const overrideLow = await notifyOperator({
      message: "Override low failover",
      source: AGENT_SOURCE,
      urgency: "low",
    });
    expect(overrideLow.notifiedChannels).toEqual(["email"]);
    expect(email.deliveries.flatMap((d) => d.targets?.map((t) => t.address) ?? [])).toEqual([
      "operator-primary@example.com",
    ]);

    // 5. Flow route resolver (`resolveContactRouteRows`) also excludes unvouched rows.
    const flowRows = resolveContactRouteRows({ contactId: operatorId, level: "urgent" }).rows;
    expect(flowRows.map((r) => `${r.channel}:${r.address}`)).toEqual(["email:operator-primary@example.com"]);

    // 6. Total sends to unverified WhatsApp or secondary email across EVERY Probe B path: ZERO.
    expect(whatsapp.deliveries).toHaveLength(0);
    expect(email.deliveries.flatMap((d) => d.targets?.map((t) => t.address) ?? [])).not.toContain(
      "operator-secondary@example.com",
    );

    // 7. Day-one visibility (Mai): unverified rows are surfaced explicitly for startup log & Alerts page.
    const unverified = listUnverifiedOperatorChannelRows();
    expect(unverified.map((r) => `${r.channel}:${r.address}`)).toEqual([
      "whatsapp:+15550100001",
      "email:operator-secondary@example.com",
    ]);
    const warnSpy = vi.fn();
    setupOperatorChannel({
      id: "test-plugin",
      logger: { info: vi.fn(), warn: warnSpy, error: vi.fn() },
      on: vi.fn(),
    } as unknown as PlayerOnePluginApi);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Not verified: alerts to you don't go here until you verify it."),
    );
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("whatsapp:+15550100001"));

    // 8. Reply-settlement and exec-approval identity gates also reject unverified WhatsApp & non-operator secondary email.
    expect(isConfiguredOperatorChannelTarget({ channel: "whatsapp", conversationId: "+15550100001" })).toBe(false);
    expect(
      isConfiguredOperatorChannelTarget({ channel: "email", conversationId: "operator-secondary@example.com" }),
    ).toBe(false);
    expect(
      isConfiguredOperatorChannelTarget({ channel: "telegram", accountId: "main", conversationId: "100000001" }),
    ).toBe(true);

    expect(isOperatorChannelConfigSender({ channel: "whatsapp", senderId: "+15550100001" })).toBe(false);
    expect(
      isOperatorChannelConfigSender({
        channel: "email",
        senderId: "operator-secondary@example.com",
      }),
    ).toBe(false);
    expect(
      isOperatorChannelConfigSender({
        channel: "telegram",
        accountId: "main",
        senderId: "100000001",
      }),
    ).toBe(true);
  });

  it("Proof 5: Urgent reason reaches full-payload channels as 'Urgent: <reason>' and push only through allowPreview", async () => {
    const sentTexts: Array<{ channel: string; text: string }> = [];
    const editTexts: Array<{ channel: string; text: string }> = [];
    const phoneInputs: NotificationDeliveryInput[] = [];

    const tgPlugin = makeMessagingPlugin("telegram");
    const tgChannel = createMessagingNotificationChannel(tgPlugin, {
      getConfig: () => ({}) as never,
      send: async ({ channel, to, text }) => {
        sentTexts.push({ channel, text });
        return { ok: true, messageId: "tg-1", conversationId: to, accountId: "main" };
      },
      editMessage: async ({ channel, text }) => {
        editTexts.push({ channel, text });
        return true;
      },
    });
    registerNotificationChannel(tgChannel);
    registerNotificationChannel(
      createPhoneNotificationChannel({
        hasPhone: () => true,
        notify: async (input) => {
          phoneInputs.push(input);
          return true;
        },
      }),
    );

    seedMaiOperatorCardAndJson();

    const asked = await askOperator({
      question: "Roll back deploy?",
      source: AGENT_SOURCE,
      urgency: "urgent",
      reason: "Error rate jumped to 25%",
    });

    expect(asked.notifiedChannels).toEqual(["telegram", "push"]);
    expect(sentTexts).toHaveLength(1);
    expect(sentTexts[0]?.text).toContain("Urgent: Error rate jumped to 25%\n\nRoll back deploy?");

    // Answering settles the full-payload copy preserving the Urgent reason line.
    await respondToOperatorRequest({ requestId: asked.requestId, answer: "Roll back", via: "in-app" });
    expect(editTexts).toHaveLength(1);
    expect(editTexts[0]?.text).toContain("Urgent: Error rate jumped to 25%");

    // Push receives `reason` separately (never pre-baked into `text`), gated by N-04's `allowPreview`.
    expect(phoneInputs).toHaveLength(1);
    expect(phoneInputs[0]?.text).toBe("Roll back deploy?");
    expect(phoneInputs[0]?.reason).toBe("Error rate jumped to 25%");

    const phoneInput = phoneInputs[0];
    const pushNotification: PushNotification = {
      kind: "question",
      level: "urgent",
      requestId: asked.requestId,
      itemId: asked.requestId,
      title: "Main",
      previewSource: phoneInput.text,
      reason: phoneInput.reason,
    };
    const withoutPreview = buildApnsPushMessage(
      pushNotification,
      { preview: false, refKey: PUSH_REF_KEY },
      { allowPreviews: false, nowMs: Date.now() },
    );
    const withPreview = buildApnsPushMessage(
      pushNotification,
      { preview: true, refKey: PUSH_REF_KEY },
      { allowPreviews: true, nowMs: Date.now() },
    );

    const noPreviewAlert = (withoutPreview.payload.aps as { alert: { body: string } }).alert;
    expect(withoutPreview.payload.aps).toMatchObject({
      "interruption-level": "time-sensitive",
      category: "question",
    });
    expect(withoutPreview.payload.reason).toBeUndefined();
    expect(noPreviewAlert.body).not.toContain("Error rate jumped to 25%");
    expect(noPreviewAlert.body).not.toContain("Roll back deploy?");
    expect(withPreview.payload.reason).toBe("Error rate jumped to 25%");
  });
});

describe("N-07 planNotificationRoute unit checks", () => {
  it("resolves row:<id> and channel refs cleanly for custom modes", () => {
    const email = makeMockChannel({ id: "email", addressKey: "address" });
    registerNotificationChannel(email.channel);

    const op = ensureOperatorCard();
    const row1 = addChannel({
      contactId: op.id,
      channel: "email",
      address: "work@example.com",
      label: "work",
      verified: true,
      verifiedBy: OPERATOR_VERIFIER,
    });
    addChannel({
      contactId: op.id,
      channel: "email",
      address: "personal@example.com",
      label: "personal",
      verified: true,
      verifiedBy: OPERATOR_VERIFIER,
    });

    const plan = planNotificationRoute({
      recipientContactId: op.id,
      level: "normal",
      ruleOverride: { channels: [`row:${row1.id}`], strategy: "best-one" },
    });

    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]?.targets).toEqual([{ address: "work@example.com", label: "work" }]);
  });

  it("listContactModes seeds six starting modes on the primary operator card", () => {
    seedMaiOperatorCardAndJson();
    const { modes, active } = listContactModes();
    expect(modes.map((m) => m.id)).toEqual(["current", "work", "home", "travelling", "away", "sleep"]);
    expect(active?.modeId).toBe("current");
  });

  it("Probe D1 (P3-2): Work -> Current switch mid-escalation delivers telegram & push without duplicating in-app", async () => {
    const webAlerts: WebUiAlertPayload[] = [];
    const phoneSends: NotificationDeliveryInput[] = [];
    const tg = makeMockChannel({ id: "telegram", addressKey: "chat_id" });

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
          phoneSends.push(input);
          return true;
        },
      }),
    );
    registerNotificationChannel(tg.channel);

    const { operatorId } = seedMaiOperatorCardAndJson();
    switchContactMode({ contactId: operatorId, modeId: "work", now: START_MS });

    // Step 0 under Work Normal delivers in-app only.
    const asked = await askOperator({ question: "Review draft?", source: AGENT_SOURCE, urgency: "normal" });
    expect(asked.notifiedChannels).toEqual(["in-app"]);
    expect(webAlerts).toHaveLength(1);
    expect(phoneSends).toHaveLength(0);
    expect(tg.deliveries).toHaveLength(0);

    // Operator switches to Current (telegram, in-app, push, all-at-once) before step 1 fires.
    switchContactMode({ contactId: operatorId, modeId: "current", now: START_MS + 5 * 60_000 });
    vi.setSystemTime(START_MS + 10 * 60_000 + 1_000);
    await escalateDueReminders();

    // Telegram and push are delivered; in-app is NOT alerted a second time.
    expect(webAlerts).toHaveLength(1);
    expect(phoneSends).toHaveLength(1);
    expect(tg.deliveries).toHaveLength(1);
    const updated = getOperatorRequest(asked.requestId);
    expect(updated?.channels).toEqual(["in-app", "telegram", "push"]);
    expect(updated?.escalatedAt).toBeDefined();
    expect(updated?.remindAt).toBeUndefined();
  });

  it("P3-3: escalation claim advances a 60s lease and retries once after a transient throw", async () => {
    let throwOnce = true;
    const webAlerts: WebUiAlertPayload[] = [];
    const phoneSends: NotificationDeliveryInput[] = [];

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
          phoneSends.push(input);
          return true;
        },
      }),
    );

    const { operatorId } = seedMaiOperatorCardAndJson();
    switchContactMode({ contactId: operatorId, modeId: "work", now: START_MS });
    const asked = await askOperator({ question: "Transient failure?", source: AGENT_SOURCE, urgency: "normal" });
    expect(asked.notifiedChannels).toEqual(["in-app"]);

    // Inject a one-shot throw during the first escalation attempt, then restore production routing.
    setOperatorConfigReader(() => {
      if (throwOnce) {
        throwOnce = false;
        setOperatorConfigReader(null);
        throw new Error("transient_read_failure");
      }
      return { channels: {}, routing: {} };
    });

    const firstDue = START_MS + 10 * 60_000 + 1_000;
    vi.setSystemTime(firstDue);
    await escalateDueReminders();

    // First failure keeps a 60s retry lease rather than permanently closing escalation.
    const afterFailure = getOperatorRequest(asked.requestId);
    expect(afterFailure?.escalatedAt).toBeUndefined();
    expect(afterFailure?.remindAt).toBe(new Date(firstDue + 60_000).toISOString());

    // After the 60s lease expires, the retry succeeds cleanly.
    vi.setSystemTime(firstDue + 61_000);
    await escalateDueReminders();
    expect(phoneSends).toHaveLength(1);
    expect(getOperatorRequest(asked.requestId)?.channels).toContain("push");
  });

  it("Probe E3 (P2-2): crash after escalation send before final UPDATE never re-sends the step on restart", async () => {
    const webAlerts: WebUiAlertPayload[] = [];
    const phoneSends: NotificationDeliveryInput[] = [];
    let hangFirstPush = true;
    const hanging = { release: () => {} };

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
          phoneSends.push(input);
          if (hangFirstPush) {
            hangFirstPush = false;
            await new Promise<void>((resolve) => {
              hanging.release = resolve;
            });
          }
          return true;
        },
      }),
    );

    const { operatorId } = seedMaiOperatorCardAndJson();
    switchContactMode({ contactId: operatorId, modeId: "work", now: START_MS });
    const asked = await askOperator({ question: "Crash mid-step?", source: AGENT_SOURCE, urgency: "normal" });
    expect(asked.notifiedChannels).toEqual(["in-app"]);

    // Start step 1 (push) at +10m; push delivers once, then hangs before the final UPDATE.
    const step1Due = START_MS + 10 * 60_000 + 1_000;
    vi.setSystemTime(step1Due);
    const hangingSweep = escalateDueReminders();
    await Promise.resolve();
    await Promise.resolve();
    expect(phoneSends).toHaveLength(1);

    // Simulate process crash + restart (close and reopen orchestration.db) while the send is unfinalized.
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(dbPath);

    // Claiming UPDATE already persisted escalationStep = 1 and cleared remindAt before the send.
    const afterRestart = getOperatorRequest(asked.requestId);
    expect(afterRestart?.escalationStep).toBe(1);
    expect(afterRestart?.remindAt).toBeUndefined();

    // Advance past 61s and +10m and run sweeps: step 1 (push) is NEVER sent a second time.
    vi.setSystemTime(step1Due + 61_000);
    expect(await escalateDueReminders()).toEqual({ escalated: 0 });
    vi.setSystemTime(step1Due + 11 * 60_000);
    expect(await escalateDueReminders()).toEqual({ escalated: 0 });
    expect(phoneSends).toHaveLength(1);

    // Clean up hanging promise.
    hanging.release();
    await hangingSweep.catch(() => {});
  });

  it("Probe E4 (P2-2): slow send taking >60s is never re-claimed or double-sent by concurrent sweeps", async () => {
    const webAlerts: WebUiAlertPayload[] = [];
    const phoneSends: NotificationDeliveryInput[] = [];
    const tg = makeMockChannel({ id: "telegram", addressKey: "chat_id" });
    const slowPush = { release: () => {} };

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
          phoneSends.push(input);
          await new Promise<void>((resolve) => {
            slowPush.release = resolve;
          });
          return true;
        },
      }),
    );
    registerNotificationChannel(tg.channel);

    const { operatorId } = seedMaiOperatorCardAndJson();
    switchContactMode({ contactId: operatorId, modeId: "work", now: START_MS });
    const asked = await askOperator({ question: "Slow push?", source: AGENT_SOURCE, urgency: "normal" });
    expect(asked.notifiedChannels).toEqual(["in-app"]);

    // Step 1 (push) begins at +10m and stays in flight for >60s.
    const step1Due = START_MS + 10 * 60_000 + 1_000;
    vi.setSystemTime(step1Due);
    const slowSweep = escalateDueReminders();
    await Promise.resolve();
    await Promise.resolve();
    expect(phoneSends).toHaveLength(1);

    // Minute sweep runs at +61s while push is still in flight: must NOT re-claim or send a second copy.
    vi.setSystemTime(step1Due + 61_000);
    expect(await escalateDueReminders()).toEqual({ escalated: 0 });
    expect(phoneSends).toHaveLength(1);
    expect(tg.deliveries).toHaveLength(0);

    // Once the slow push finishes at +90s, step 1 finalizes cleanly and schedules step 2 (telegram).
    vi.setSystemTime(step1Due + 90_000);
    slowPush.release();
    await slowSweep;
    expect(phoneSends).toHaveLength(1);
    expect(tg.deliveries).toHaveLength(0);
    expect(getOperatorRequest(asked.requestId)?.channels).toEqual(["in-app", "push"]);

    // Step 2 (telegram) fires after its step wait, with push still sent exactly once.
    vi.setSystemTime(step1Due + 10 * 60_000 + 2_000);
    await escalateDueReminders();
    expect(phoneSends).toHaveLength(1);
    expect(tg.deliveries).toHaveLength(1);
  });

  it("escalation excludes already-delivered targets per row rather than whole channels", async () => {
    const email = makeMockChannel({ id: "email", addressKey: "address" });
    const tg = makeMockChannel({ id: "telegram", addressKey: "chat_id" });
    registerNotificationChannel(email.channel);
    registerNotificationChannel(tg.channel);

    const op = ensureOperatorCard();
    const email1 = addChannel({
      contactId: op.id,
      channel: "email",
      address: "first@example.com",
      account: "acct_mail",
      label: "primary",
      verified: true,
      verifiedBy: OPERATOR_VERIFIER,
    });
    const email2 = addChannel({
      contactId: op.id,
      channel: "email",
      address: "second@example.com",
      account: "acct_mail",
      label: "backup",
      verified: true,
      verifiedBy: OPERATOR_VERIFIER,
    });
    addChannel({
      contactId: op.id,
      channel: "telegram",
      address: "100000001",
      verified: true,
      verifiedBy: OPERATOR_VERIFIER,
    });

    switchContactMode({
      contactId: op.id,
      override: {
        name: "TwoEmails",
        routing: {
          urgent: { channels: ["*"], strategy: "all-at-once" },
          normal: {
            channels: [`row:${email1.id}`, "telegram", `row:${email2.id}`],
            strategy: "one-after-another",
            stepWaitMs: 10 * 60_000,
          },
          low: { channels: [], strategy: "all-at-once" },
        },
      },
      now: START_MS,
    });

    // Step 0 delivers row:<email 1>.
    const asked = await askOperator({ question: "Approve invoice?", source: AGENT_SOURCE, urgency: "normal" });
    expect(asked.notifiedChannels).toEqual(["email"]);
    expect(email.deliveries).toHaveLength(1);
    expect(email.deliveries[0].targets).toEqual([
      expect.objectContaining({ address: "first@example.com", account: "acct_mail" }),
    ]);
    expect(tg.deliveries).toHaveLength(0);

    // Step 1 (+10m) delivers telegram.
    vi.setSystemTime(START_MS + 10 * 60_000 + 1_000);
    await escalateDueReminders();
    expect(tg.deliveries).toHaveLength(1);
    expect(email.deliveries).toHaveLength(1);

    // Step 2 (+20m) delivers row:<email 2> even though "email" is already in request.channels.
    vi.setSystemTime(START_MS + 20 * 60_000 + 2_000);
    await escalateDueReminders();
    expect(email.deliveries).toHaveLength(2);
    expect(email.deliveries[1].targets).toEqual([
      expect.objectContaining({ address: "second@example.com", account: "acct_mail" }),
    ]);
    expect(email.deliveries[1].idempotencyKey).not.toBe(email.deliveries[0].idempotencyKey);
    expect(getOperatorRequest(asked.requestId)?.escalatedAt).toBeDefined();
    expect(listOperatorRequestDeliveries(asked.requestId).map((d) => `${d.channel}:${d.conversationId}`)).toEqual([
      "email:first@example.com",
      "telegram:100000001",
      "email:second@example.com",
    ]);
  });

  it("mid-escalation switch to all-at-once skips already-delivered row while delivering sibling row and other channels", async () => {
    const email = makeMockChannel({ id: "email", addressKey: "address" });
    const tg = makeMockChannel({ id: "telegram", addressKey: "chat_id" });
    const webAlerts: WebUiAlertPayload[] = [];
    registerNotificationChannel(email.channel);
    registerNotificationChannel(tg.channel);
    registerNotificationChannel(
      createWebUiNotificationChannel({
        hasConnectedBrowser: () => true,
        emitAlert: (payload) => webAlerts.push(payload),
        now: () => Date.now(),
      }),
    );

    const op = ensureOperatorCard();
    const email1 = addChannel({
      contactId: op.id,
      channel: "email",
      address: "first@example.com",
      account: "acct_mail",
      verified: true,
      verifiedBy: OPERATOR_VERIFIER,
    });
    addChannel({
      contactId: op.id,
      channel: "email",
      address: "second@example.com",
      account: "acct_mail",
      verified: true,
      verifiedBy: OPERATOR_VERIFIER,
    });
    addChannel({
      contactId: op.id,
      channel: "telegram",
      address: "100000001",
      verified: true,
      verifiedBy: OPERATOR_VERIFIER,
    });

    switchContactMode({
      contactId: op.id,
      override: {
        name: "StepFirstEmail",
        routing: {
          urgent: { channels: ["*"], strategy: "all-at-once" },
          normal: {
            channels: [`row:${email1.id}`, "telegram"],
            strategy: "one-after-another",
            stepWaitMs: 10 * 60_000,
          },
          low: { channels: [], strategy: "all-at-once" },
        },
      },
      now: START_MS,
    });

    const asked = await askOperator({ question: "Mode switch test?", source: AGENT_SOURCE, urgency: "normal" });
    expect(asked.notifiedChannels).toEqual(["email"]);
    expect(email.deliveries).toHaveLength(1);
    expect(email.deliveries[0].targets).toEqual([expect.objectContaining({ address: "first@example.com" })]);

    // Switch to all-at-once naming the whole `email` channel + telegram + in-app.
    switchContactMode({
      contactId: op.id,
      override: {
        name: "AllEmails",
        routing: {
          urgent: { channels: ["*"], strategy: "all-at-once" },
          normal: { channels: ["email", "telegram", "in-app"], strategy: "all-at-once" },
          low: { channels: [], strategy: "all-at-once" },
        },
      },
      now: START_MS + 5 * 60_000,
    });

    vi.setSystemTime(START_MS + 10 * 60_000 + 1_000);
    await escalateDueReminders();

    // Only the undelivered sibling email row, telegram, and in-app are sent — first@example.com is not duplicated.
    expect(email.deliveries).toHaveLength(2);
    expect(email.deliveries[1].targets).toEqual([expect.objectContaining({ address: "second@example.com" })]);
    expect(tg.deliveries).toHaveLength(1);
    expect(webAlerts).toHaveLength(1);
  });

  it("M16: reports missing explicit targets only when reportMissingExplicit is true", async () => {
    const whatsapp = makeMockChannel({ id: "whatsapp", addressKey: "phone" });
    const tg = makeMockChannel({ id: "telegram", addressKey: "chat_id" });
    registerNotificationChannel(whatsapp.channel);
    registerNotificationChannel(tg.channel);

    const op = ensureOperatorCard();
    addChannel({
      contactId: op.id,
      channel: "telegram",
      address: "100000001",
      verified: true,
      verifiedBy: OPERATOR_VERIFIER,
    });

    const item = {
      kind: "notice" as const,
      tags: ["source:agent", "kind:notice"],
      senderName: "Main",
      text: "Check explicit missing reporting",
      expectReply: false,
    };

    // Without reportMissingExplicit, ruleOverride skips a registered channel with no card row cleanly.
    const skipped = await routeNotification(item, "normal", op.id, {
      ruleOverride: { channels: ["whatsapp", "row:missing-row", "telegram"], strategy: "all-at-once" },
    });
    expect(skipped.notifiedChannels).toEqual(["telegram"]);
    expect(skipped.failedChannels).toEqual([]);

    // With reportMissingExplicit: true, missing explicit channels and row refs report no_target_configured.
    const reported = await routeNotification(item, "normal", op.id, {
      ruleOverride: { channels: ["whatsapp", "row:missing-row", "telegram"], strategy: "all-at-once" },
      reportMissingExplicit: true,
    });
    expect(reported.notifiedChannels).toEqual(["telegram"]);
    expect(reported.failedChannels).toEqual([
      { channel: "whatsapp", error: "no_target_configured" },
      { channel: "row:missing-row", error: "no_target_configured" },
    ]);
  });

  it("sendTest targets only the requested row:<id>, fans out across every target for channel-wide tests, and preserves legacy target keys", async () => {
    const sendTestCalls: Array<{
      recipientId?: string;
      accountId?: string;
      target?: Record<string, string>;
    }> = [];
    const customEmail: NotificationChannel = {
      id: "email",
      declare: () => ({
        id: "email",
        label: "Email",
        addressing: {
          kind: "configured",
          fields: [{ key: "address", label: "Email address" }],
          multiple: true,
        },
        payload: { content: "full", markdown: false },
        answering: { modes: ["text-reply"] },
        canUpdate: false,
        navigation: { openItem: false, openChat: false, openFreshChat: false },
        testable: true,
      }),
      canDeliverNow: () => ({ ok: true }),
      deliver: async () => ({ ok: false, error: "deliver_should_not_run_when_sendTest_present" }),
      sendTest: async (context) => {
        sendTestCalls.push({
          recipientId: context?.recipientId,
          accountId: context?.accountId,
          target: context?.target ? { ...context.target } : undefined,
        });
        if (context?.target?.address === "fail@example.com") {
          return { ok: false, error: "smtp_bounce" };
        }
        return {
          ok: true,
          deliveries: [
            {
              conversationId: context?.target?.address,
              ...(context?.accountId ? { accountId: context.accountId } : {}),
            },
          ],
        };
      },
    };
    registerNotificationChannel(customEmail);

    const op = ensureOperatorCard();
    const row1 = addChannel({
      contactId: op.id,
      channel: "email",
      account: "acct_primary",
      address: "primary@example.com",
      label: "primary",
      targetMetadata: { to: "primary@example.com" },
      verified: true,
      verifiedBy: OPERATOR_VERIFIER,
    });
    const row2 = addChannel({
      contactId: op.id,
      channel: "email",
      account: "acct_secondary",
      address: "secondary@example.com",
      label: "secondary",
      targetMetadata: { to: "secondary@example.com" },
      verified: true,
      verifiedBy: OPERATOR_VERIFIER,
    });

    const testItem = {
      kind: "test" as const,
      tags: ["source:system", "kind:test"],
      senderName: "Arc",
      text: "Test ping",
      expectReply: false,
    };

    // 1. Targeting row:<row2.id> invokes sendTest ONLY for row2 with recipientId, accountId, and preserved legacy `to`.
    const singleRow = await routeNotification(testItem, "low", op.id, {
      ruleOverride: { channels: [`row:${row2.id}`], strategy: "all-at-once" },
      strictAvailability: true,
    });
    expect(singleRow.notifiedChannels).toEqual(["email"]);
    expect(singleRow.failedChannels).toEqual([]);
    expect(sendTestCalls).toEqual([
      {
        recipientId: op.id,
        accountId: "acct_secondary",
        target: {
          to: "secondary@example.com",
          address: "secondary@example.com",
          account: "acct_secondary",
          label: "secondary",
        },
      },
    ]);

    // 2. Channel-wide test ("email") invokes sendTest for EVERY row (not just step.targets[0]) and reports partial failure.
    sendTestCalls.length = 0;
    const row3 = addChannel({
      contactId: op.id,
      channel: "email",
      account: "acct_fail",
      address: "fail@example.com",
      label: "broken",
      verified: true,
      verifiedBy: OPERATOR_VERIFIER,
    });
    const channelWide = await routeNotification(testItem, "low", op.id, {
      ruleOverride: { channels: ["email"], strategy: "all-at-once" },
      strictAvailability: true,
    });
    expect(sendTestCalls.map((c) => c.target?.address)).toEqual([
      "primary@example.com",
      "secondary@example.com",
      "fail@example.com",
    ]);
    expect(sendTestCalls.map((c) => c.accountId)).toEqual(["acct_primary", "acct_secondary", "acct_fail"]);
    expect(channelWide.notifiedChannels).toEqual(["email"]);
    expect(channelWide.deliveries).toHaveLength(2);
    expect(channelWide.failedChannels).toEqual([{ channel: "email[broken]", error: "smtp_bounce" }]);
    expect(row1.id).not.toBe(row3.id);

    // 3. Self-registered channel implementing sendTest receives recipientId even with zero targets.
    const selfTestCalls: Array<{ recipientId?: string }> = [];
    registerNotificationChannel({
      id: "in-app",
      declare: () => ({
        id: "in-app",
        label: "Web UI",
        addressing: { kind: "self-registered", unit: "browser" },
        payload: { content: "full", markdown: true },
        answering: { modes: ["open-item"] },
        canUpdate: true,
        navigation: { openItem: true, openChat: true, openFreshChat: true },
        testable: true,
      }),
      canDeliverNow: () => ({ ok: true }),
      deliver: async () => ({ ok: false, error: "deliver_should_not_run" }),
      sendTest: async (context) => {
        selfTestCalls.push({ recipientId: context?.recipientId });
        return { ok: true };
      },
    });
    const selfResult = await routeNotification(testItem, "low", op.id, {
      ruleOverride: { channels: ["in-app"], strategy: "all-at-once" },
      strictAvailability: true,
    });
    expect(selfResult.notifiedChannels).toEqual(["in-app"]);
    expect(selfTestCalls).toEqual([{ recipientId: op.id }]);
  });
});

describe("incoming calls: the phone rings only for an Urgent item the operator's mode routes to it", () => {
  function registerRingingPhone(
    ringOutcome: () => Promise<PhoneRingOutcome> = async () => ({ rung: 1, phones: 1 }),
    /** False: a phone registered only for calls, notifications off. */
    ordinary = true,
  ) {
    const rings: PhoneRingInput[] = [];
    const phoneSends: NotificationDeliveryInput[] = [];
    registerNotificationChannel(
      createPhoneNotificationChannel({
        hasPhone: () => ordinary,
        hasCallPhone: () => !ordinary,
        notify: async (input) => {
          phoneSends.push(input);
          return ordinary;
        },
        ring: async (input) => {
          rings.push(input);
          return await ringOutcome();
        },
      }),
    );
    return { rings, phoneSends };
  }

  it("rings under Work and Home for an Urgent notice with its reason, from the item's own chat", async () => {
    const { rings, phoneSends } = registerRingingPhone();
    registerNotificationChannel(makeMockChannel({ id: "telegram", addressKey: "chat_id" }).channel);
    const { operatorId } = seedMaiOperatorCardAndJson();
    switchContactMode({ contactId: operatorId, modeId: "work", now: START_MS });

    const notice = await notifyOperator({
      message: "The deploy is stuck",
      source: AGENT_SOURCE,
      urgency: "urgent",
      reason: "Production is down",
    });
    expect(notice.notifiedChannels).toContain("push");
    expect(rings).toEqual([
      {
        itemId: notice.requestId,
        chatId: AGENT_SOURCE.sessionKey,
        reason: "Production is down",
        senderAgentId: "main",
      },
    ]);
    // The ordinary notification goes too, marked as routed by the operator's mode.
    expect(phoneSends).toHaveLength(1);
    expect(phoneSends[0]?.routedByOperatorMode).toBe(true);
  });

  it("never rings under stock Sleep for an Urgent item, but still sends a normal phone push and Telegram (T-1204)", async () => {
    const { rings, phoneSends } = registerRingingPhone();
    const tg = makeMockChannel({ id: "telegram", addressKey: "chat_id" });
    registerNotificationChannel(tg.channel);
    const { operatorId } = seedMaiOperatorCardAndJson();
    switchContactMode({ contactId: operatorId, modeId: "sleep", now: START_MS });

    const notice = await notifyOperator({
      message: "The deploy is stuck",
      source: AGENT_SOURCE,
      urgency: "urgent",
      reason: "Production is down",
    });
    expect(notice.notifiedChannels).toContain("push");
    expect(notice.notifiedChannels).toContain("telegram");
    expect(rings).toEqual([]);
    expect(phoneSends).toHaveLength(1);
    expect(phoneSends[0]?.routedByOperatorMode).toBeUndefined();
    expect(tg.deliveries).toHaveLength(1);
  });

  it("rings under Sleep when the operator explicitly edited Sleep to allow ringing", async () => {
    const { rings, phoneSends } = registerRingingPhone();
    registerNotificationChannel(makeMockChannel({ id: "telegram", addressKey: "chat_id" }).channel);
    const { operatorId } = seedMaiOperatorCardAndJson();
    updateContactMode({
      contactId: operatorId,
      modeId: "sleep",
      routing: {
        urgent: { channels: ["push", "telegram"], strategy: "all-at-once", ring: true },
        normal: { channels: [], strategy: "all-at-once" },
        low: { channels: [], strategy: "all-at-once" },
      },
      now: START_MS + 1_000,
    });
    switchContactMode({ contactId: operatorId, modeId: "sleep", now: START_MS + 2_000 });

    const notice = await notifyOperator({
      message: "The deploy is stuck",
      source: AGENT_SOURCE,
      urgency: "urgent",
      reason: "Production is down",
    });
    expect(notice.notifiedChannels).toContain("push");
    expect(rings).toHaveLength(1);
    expect(phoneSends).toHaveLength(1);
    expect(phoneSends[0]?.routedByOperatorMode).toBe(true);
  });

  it("never rings when the active mode omits push on Urgent", async () => {
    const { rings, phoneSends } = registerRingingPhone();
    const { operatorId } = seedMaiOperatorCardAndJson();
    switchContactMode({
      contactId: operatorId,
      override: {
        name: "Desk only",
        routing: {
          urgent: { channels: ["in-app"], strategy: "all-at-once" },
          normal: { channels: ["in-app"], strategy: "all-at-once" },
          low: { channels: [], strategy: "all-at-once" },
        },
      },
      now: START_MS,
    });

    const notice = await notifyOperator({
      message: "The deploy is stuck",
      source: AGENT_SOURCE,
      urgency: "urgent",
      reason: "Production is down",
    });
    expect(notice.notifiedChannels).not.toContain("push");
    expect(rings).toEqual([]);
    expect(phoneSends).toEqual([]);
  });

  it("never rings for Normal or Low, whatever the mode sends to the phone", async () => {
    const { rings, phoneSends } = registerRingingPhone();
    const { operatorId } = seedMaiOperatorCardAndJson();
    switchContactMode({ contactId: operatorId, modeId: "home", now: START_MS });

    await notifyOperator({ message: "FYI", source: AGENT_SOURCE, urgency: "normal" });
    await askOperator({ question: "Merge it?", source: AGENT_SOURCE, urgency: "normal" });
    expect(phoneSends.length).toBeGreaterThan(0);
    expect(rings).toEqual([]);
  });

  it("never rings when the caller names the channels itself: the mode did not choose the phone", async () => {
    const { rings, phoneSends } = registerRingingPhone();
    const { operatorId } = seedMaiOperatorCardAndJson();
    switchContactMode({ contactId: operatorId, modeId: "home", now: START_MS });

    await notifyOperator({
      message: "Ring me",
      source: AGENT_SOURCE,
      urgency: "urgent",
      reason: "Testing",
      channels: ["push"],
    });
    expect(phoneSends).toHaveLength(1);
    expect(phoneSends[0]?.routedByOperatorMode).toBeUndefined();
    expect(rings).toEqual([]);
  });

  it("drops a caller's own claim that the mode routed it", async () => {
    const { rings, phoneSends } = registerRingingPhone();
    seedMaiOperatorCardAndJson();
    await routeNotification(
      {
        itemId: "req-forged",
        kind: "notice",
        tags: ["source:agent", "kind:notice"],
        reason: "Forged",
        senderName: "Main",
        text: "x",
        chatId: AGENT_SOURCE.sessionKey,
        expectReply: false,
        routedByOperatorMode: true,
      } as NotificationRouteItem,
      "urgent",
      undefined,
      { ruleOverride: { channels: ["push"], strategy: "all-at-once" } },
    );
    expect(phoneSends).toHaveLength(1);
    expect(phoneSends[0]?.routedByOperatorMode).toBeUndefined();
    expect(rings).toEqual([]);
  });

  it("marks only the primary operator's mode-chosen route, never another contact's", () => {
    const { operatorId } = seedMaiOperatorCardAndJson();
    switchContactMode({ contactId: operatorId, modeId: "sleep", now: START_MS });
    expect(planNotificationRoute({ level: "urgent" }).viaOperatorMode).toBe(true);
    expect(
      planNotificationRoute({ level: "urgent", ruleOverride: { channels: ["push"], strategy: "all-at-once" } })
        .viaOperatorMode,
    ).toBeUndefined();
    const customer = createContact({ listId: MAIN_LIST_ID, displayName: "Alice", kind: "customer" });
    expect(planNotificationRoute({ recipientContactId: customer.id, level: "urgent" }).viaOperatorMode).toBeUndefined();
  });

  it("fails the phone step when a phone could be rung and none took it, so the router fails over", async () => {
    registerRingingPhone(async () => ({ rung: 0, phones: 2 }));
    const { operatorId } = seedMaiOperatorCardAndJson();
    switchContactMode({ contactId: operatorId, modeId: "home", now: START_MS });

    const notice = await notifyOperator({
      message: "The deploy is stuck",
      source: AGENT_SOURCE,
      urgency: "urgent",
      reason: "Production is down",
    });
    expect(notice.notifiedChannels).not.toContain("push");
    expect(notice.failedChannels).toContainEqual({ channel: "push", error: "call_not_rung" });
  });

  it("rings a phone registered only for calls and counts it delivered, with nothing failed", async () => {
    const { rings } = registerRingingPhone(async () => ({ rung: 1, phones: 1 }), false);
    registerNotificationChannel(makeMockChannel({ id: "telegram", addressKey: "chat_id" }).channel);
    const { operatorId } = seedMaiOperatorCardAndJson();
    switchContactMode({ contactId: operatorId, modeId: "home", now: START_MS });

    const notice = await notifyOperator({
      message: "The deploy is stuck",
      source: AGENT_SOURCE,
      urgency: "urgent",
      reason: "Production is down",
    });
    expect(rings).toHaveLength(1);
    expect(notice.notifiedChannels).toContain("push");
    expect(notice.failedChannels).toEqual([]);
  });

  it("fails a call-only phone's step when the ring was taken by none, so the router fails over", async () => {
    registerRingingPhone(async () => ({ rung: 0, phones: 1 }), false);
    const { operatorId } = seedMaiOperatorCardAndJson();
    switchContactMode({ contactId: operatorId, modeId: "home", now: START_MS });

    const notice = await notifyOperator({
      message: "The deploy is stuck",
      source: AGENT_SOURCE,
      urgency: "urgent",
      reason: "Production is down",
    });
    expect(notice.notifiedChannels).not.toContain("push");
    expect(notice.failedChannels).toContainEqual({ channel: "push", error: "call_not_rung" });
  });

  it("keeps the ordinary notification when no phone here can take a call", async () => {
    registerRingingPhone(async () => "no-phone");
    const { operatorId } = seedMaiOperatorCardAndJson();
    switchContactMode({ contactId: operatorId, modeId: "home", now: START_MS });

    const notice = await notifyOperator({
      message: "The deploy is stuck",
      source: AGENT_SOURCE,
      urgency: "urgent",
      reason: "Production is down",
    });
    expect(notice.notifiedChannels).toContain("push");
  });
});

describe("an ordinary notice with a phone registered only for calls", () => {
  const NOTICE: NotificationRouteItem = {
    kind: "notice",
    tags: ["source:agent", "kind:notice"],
    senderName: "Main",
    text: "Hello",
    expectReply: false,
  };

  beforeEach(() => {
    seedMaiOperatorCardAndJson();
  });

  /** The phone channel as the gateway builds it: `callOnly` is a phone holding a call key and no notification registration. */
  async function route(callOnly: boolean, strategy: "all-at-once" | "best-one" | "one-after-another", extra = {}) {
    const ring = vi.fn(async (): Promise<PhoneRingOutcome> => ({ rung: 1, phones: 1 }));
    registerNotificationChannel(
      createPhoneNotificationChannel({
        hasPhone: () => false,
        hasCallPhone: () => callOnly,
        notify: async () => false,
        ring,
      }),
    );
    const telegram = makeMockChannel({ id: "telegram", addressKey: "chat_id" });
    registerNotificationChannel(telegram.channel);
    const result = await routeNotification(NOTICE, "normal", undefined, {
      ruleOverride: { channels: ["push", "telegram"], strategy },
      ...extra,
    });
    return { result, telegram, ring };
  }

  it.each(["all-at-once", "best-one", "one-after-another"] as const)(
    "%s: the same result and failures as with no phone at all, and the next channel is tried",
    async (strategy) => {
      const without = await route(false, strategy);
      const callOnly = await route(true, strategy);
      expect(callOnly.result.failedChannels).toEqual(without.result.failedChannels);
      expect(callOnly.result.failedChannels).toEqual([]);
      expect(callOnly.result.notifiedChannels).toEqual(without.result.notifiedChannels);
      expect(callOnly.result.notifiedChannels).toEqual(["telegram"]);
      // The step list holds the phone's step only when the phone can be reached, so the index of the step that delivered differs.
      expect(callOnly.result.deliveredStepIndex).not.toBeNull();
      expect(callOnly.telegram.deliveries).toHaveLength(1);
      expect(callOnly.ring).not.toHaveBeenCalled();
    },
  );

  it("still reports no_phone_registered on a strict route", async () => {
    const strict = await route(true, "all-at-once", { strictAvailability: true });
    expect(strict.result.failedChannels).toEqual([{ channel: "push", error: "no_phone_registered" }]);
    expect(strict.result.notifiedChannels).toEqual(["telegram"]);
  });

  it("still reports it for a channel test", async () => {
    registerNotificationChannel(
      createPhoneNotificationChannel({ hasPhone: () => false, hasCallPhone: () => true, notify: async () => false }),
    );
    const tested = await routeNotification({ ...NOTICE, kind: "test" }, "normal", undefined, {
      ruleOverride: { channels: ["push"], strategy: "all-at-once" },
    });
    expect(tested.failedChannels).toEqual([{ channel: "push", error: "no_phone_registered" }]);
  });
});
