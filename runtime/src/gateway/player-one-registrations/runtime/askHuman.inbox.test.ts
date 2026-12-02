/**
 * Step 6 (N-14): Flows' asks and notices to other contacts through the one inbox.
 *
 * Covers:
 * - End-to-end email Q&A for a non-operator contact (inbox creation, router
 *   delivery, operator_request_deliveries recording, stranger & unverified
 *   sender rejection, In-Reply-To settlement -> flow callback -> ask.completed).
 * - One-shot notices to non-operator contacts (recorded in inbox with recipient
 *   + flow + project tags, routed via D10/A6 best-one, never spamming the
 *   owner's unread bell badge).
 * - Operator flow asks & notices always entering the one inbox and following
 *   the operator's active mode (Current, Work Urgent all-at-once, Work Normal
 *   one-after-another), honoring the operator-vouched trust boundary.
 * - D10/A6 best-one failover in card row order for non-operator contacts.
 * - Terminal sync (cancel / fail / timeout) and dispatcher-side completion sync
 *   (no orphaned pending items, no double ask.completed events).
 * - Explicit boundaries (A1/D13): deliver:"inject", smoke runs, and multi-turn
 *   flow conversation activity stay in flows without extra inbox items.
 * - Approved N-15 skill text verbatim checks (K4 and F3).
 */
import { readFileSync } from "node:fs";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  sendRuntimeChannelMessage: vi.fn(),
  injectMessageIntoSession: vi.fn(),
  claimConversationForRun: vi.fn(),
  emitProviderEvent: vi.fn(),
  isEmailSenderAllowed: vi.fn<(...args: unknown[]) => boolean>(() => true),
}));

vi.mock("../../../channels/runtime-channel-send.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../channels/runtime-channel-send.js")>()),
  sendRuntimeChannelMessage: (...args: unknown[]) => mocks.sendRuntimeChannelMessage(...args),
}));

vi.mock("../flowRuntimeGateway.js", () => ({
  isEmailSenderAllowed: (...args: unknown[]) => mocks.isEmailSenderAllowed(...args),
  injectMessageIntoSession: (...args: unknown[]) => mocks.injectMessageIntoSession(...args),
}));

vi.mock("../../../channels/flow-conversation-locks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../channels/flow-conversation-locks.js")>()),
  claimConversationForRun: (...args: unknown[]) => mocks.claimConversationForRun(...args),
}));

vi.mock("../../../flowdown/runtime/provider-events.js", () => ({
  emitProviderEvent: (...args: unknown[]) => mocks.emitProviderEvent(...args),
}));

import { finalizeInboundContext } from "../../../auto-reply/reply/inbound-context.js";
import { clearAllConversationLocks } from "../../../channels/flow-conversation-locks.js";
import {
  clearOperatorChannelAdapters,
  getOperatorRequest,
  listOperatorRequestDeliveries,
  listOperatorRequests,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
  type OperatorRequest,
} from "../../../channels/operator/registry.js";
import { setupOperatorChannel, stopOperatorTimeoutSweep } from "../../../channels/operator/setup.js";
import { writeMigratedOperatorRouting } from "../../../channels/operator/store.js";
import { completeAskWithReply } from "../../../flowdown/runtime/ask-reply.js";
import { addChannel, createContact, DEFAULT_CONTACTS_WORKSPACE_ID } from "../../../flowdown/runtime/contacts.js";
import { getInternalBus } from "../../../flowdown/runtime/event-bus.js";
import {
  getAskByCorrelationId,
  markCancelled,
  markFailed,
  markTimedOut,
  setStatus,
  touchIdleDeadline,
} from "../../../flowdown/runtime/pending-asks.js";
import { createRun } from "../../../flowdown/store/runs.js";
import { deriveInboundMessageHookContext, toPluginInboundClaimEvent } from "../../../hooks/message-hook-mappers.js";
import {
  clearNotificationChannelsForTests,
  registerMessagingNotificationChannels,
  registerNotificationChannel,
  switchContactMode,
  WEB_UI_NOTIFICATION_CHANNEL_ID,
} from "../../../notifications/index.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../../player-one-db/orchestration-store.js";
import { clearCoreInteractiveHandlersForTests, clearPluginInteractiveHandlers } from "../../../plugins/interactive.js";
import type { PlayerOnePluginApi } from "../../../plugins/types.js";
import { registerAskHumanVerbs } from "./askHuman.js";

type InboundClaimHandler = (
  event: Record<string, unknown>,
  ctx?: Record<string, unknown>,
) => Promise<{ handled: boolean }>;

type ExtendedRequest = OperatorRequest & {
  recipientContactId?: string;
  recipientDisplayName?: string;
};

type CapturedSend = {
  channel: string;
  to: string;
  text: string;
  accountId?: string;
  subject?: string;
  idempotencyKey?: string;
};

let claimHandler: InboundClaimHandler;
let capturedSends: CapturedSend[];
let sendOverride:
  | ((
      params: CapturedSend,
    ) => Promise<
      | { ok: true; messageId?: string; accountId?: string; conversationId?: string; sessionKey?: string }
      | { ok: false; error: string }
    >)
  | null;
let sendSeq = 0;

function makePluginFixture(id: string, addressField: string) {
  return {
    id,
    meta: { id, label: id.toUpperCase(), blurb: `${id} messaging` },
    capabilities: { chatTypes: ["direct"], reply: true, media: false },
    outbound: { deliveryMode: "direct", sendText: vi.fn() },
    messaging: {
      notificationAddressFields: [{ key: addressField, label: addressField }],
      normalizeNotificationAddress: (raw: string) => {
        const stripped = raw
          .trim()
          .replace(new RegExp(`^${id}:`, "i"), "")
          .trim();
        const angle = stripped.match(/<([^>\s]+@[^>\s]+)>/);
        return (angle?.[1] ?? stripped).trim().toLowerCase();
      },
    },
    config: {
      listAccountIds: () => (id === "email" ? ["assistant"] : ["default"]),
      defaultAccountId: () => (id === "email" ? "assistant" : "default"),
      resolveAccount: () => ({ enabled: true }),
    },
  };
}

function installTestRuntime(options?: { inAppConnected?: boolean }) {
  const methods = new Map<string, (params: Record<string, unknown>) => Promise<unknown>>();
  const handlers = new Map<string, InboundClaimHandler>();

  const api = {
    id: "operator-channel",
    name: "operator-channel",
    source: "test",
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    on: (name: string, handler: InboundClaimHandler) => handlers.set(name, handler),
    registerGatewayMethod: (
      name: string,
      handler: (opts: {
        params?: Record<string, unknown>;
        respond: (ok: boolean, payload?: unknown) => void;
      }) => Promise<void> | void,
    ) => {
      methods.set(name, async (params) => {
        let out: unknown;
        await Promise.resolve(
          handler({
            params,
            respond: (ok, payload) => {
              out = ok ? payload : { ok: false, payload };
            },
          }),
        );
        return out;
      });
    },
  } as unknown as PlayerOnePluginApi;

  setupOperatorChannel(api);
  registerAskHumanVerbs(api);
  const claim = handlers.get("inbound_claim");
  if (!claim) {
    throw new Error("inbound_claim handler not registered");
  }
  claimHandler = claim;

  const emailPlugin = makePluginFixture("email", "address");
  const telegramPlugin = makePluginFixture("telegram", "chat_id");
  const whatsappPlugin = makePluginFixture("whatsapp", "phone");
  const smsPlugin = makePluginFixture("sms", "phone");

  registerMessagingNotificationChannels({
    listPlugins: () => [emailPlugin as never, telegramPlugin as never, whatsappPlugin as never, smsPlugin as never],
    getConfig: () =>
      ({
        channels: {
          email: { defaultAccount: "assistant", accounts: { assistant: {} } },
          telegram: { accounts: { default: {} } },
          whatsapp: { accounts: { default: {} } },
          sms: { accounts: { default: {} } },
        },
      }) as never,
    send: async (params) => {
      const entry: CapturedSend = {
        channel: params.channel,
        to: params.to,
        text: params.text,
        accountId: params.accountId,
        subject: (params as { subject?: string }).subject,
        idempotencyKey: params.idempotencyKey,
      };
      capturedSends.push(entry);
      if (sendOverride) {
        return await sendOverride(entry);
      }
      sendSeq += 1;
      const accountId = params.accountId ?? (params.channel === "email" ? "assistant" : "default");
      const messageId = params.channel === "email" ? `<flow-msg-${sendSeq}@mail.example.test>` : `tg-msg-${sendSeq}`;
      return {
        ok: true,
        accountId,
        conversationId: params.to.toLowerCase(),
        messageId,
      };
    },
  });

  registerNotificationChannel({
    id: WEB_UI_NOTIFICATION_CHANNEL_ID,
    declare: () => ({
      id: WEB_UI_NOTIFICATION_CHANNEL_ID,
      label: "In-app",
      addressing: { kind: "self-registered", unit: "browser" },
      payload: { content: "full", markdown: true },
      answering: { modes: ["open-item"] },
      canUpdate: true,
      navigation: { openItem: true, openChat: true, openFreshChat: true },
      testable: true,
    }),
    canDeliverNow: () =>
      options?.inAppConnected === false ? { ok: false, reason: "no_browser_connected" } : { ok: true },
    deliver: async () => ({ ok: true }),
  });

  return {
    api,
    call: (name: string, params: Record<string, unknown>) => methods.get(name)!(params),
  };
}

function buildEmailInboundClaimEvent(params: {
  from: string;
  to?: string;
  accountId?: string;
  subject?: string;
  plainBody: string;
  rawBody?: string;
  inReplyTo?: string;
  references?: string[];
  messageId?: string;
  senderIdentityUnverified?: boolean;
}) {
  const subject = params.subject ?? "Re: Confirm appointment";
  const agentBody = [
    `Subject: ${subject}`,
    `From: ${params.from}`,
    "Auth: dmarc=pass spf=pass dkim=pass",
    "",
    params.plainBody,
  ].join("\n");
  const replyToIds: string[] = [];
  if (params.inReplyTo) {
    replyToIds.push(params.inReplyTo);
  }
  for (const ref of (params.references ?? []).toReversed()) {
    if (!replyToIds.includes(ref)) {
      replyToIds.push(ref);
    }
  }
  const finalized = finalizeInboundContext({
    Body: agentBody,
    BodyForAgent: agentBody,
    RawBody: params.rawBody ?? params.plainBody,
    PlainBody: params.plainBody,
    CommandBody: agentBody,
    Subject: subject,
    From: params.from,
    To: params.to ?? "assistant@example.test", // pii-ok
    OriginatingChannel: "email",
    OriginatingTo: params.to ?? "assistant@example.test", // pii-ok
    Provider: "email",
    Surface: "email",
    AccountId: params.accountId ?? "assistant",
    SenderId: params.from,
    MessageSid: params.messageId ?? `in-${Math.random().toString(36).slice(2)}@mail.example.test`,
    ...(replyToIds[0] ? { ReplyToId: replyToIds[0] } : {}),
    ...(replyToIds.length > 0 ? { ReplyToIds: replyToIds } : {}),
    RequireNativeReplyForAnswer: true,
    ...(params.senderIdentityUnverified ? { SenderIdentityUnverified: true } : {}),
  });
  return toPluginInboundClaimEvent(deriveInboundMessageHookContext(finalized));
}

function seedMaiShapedContacts() {
  const operator = createContact({
    displayName: "Primary Operator",
    kind: "operator",
    isPrimary: true,
  });
  addChannel({
    contactId: operator.id,
    channel: "whatsapp",
    address: "wa-unverified-01",
    priority: 100,
    verified: false,
  });
  addChannel({
    contactId: operator.id,
    channel: "email",
    address: "operator-primary@example.test", // pii-ok
    account: "assistant",
    priority: 80,
    verified: true,
    verifiedBy: "operator",
  });
  addChannel({
    contactId: operator.id,
    channel: "telegram",
    address: "tg-operator-01",
    priority: 50,
    verified: true,
    verifiedBy: "operator",
  });
  addChannel({
    contactId: operator.id,
    channel: "email",
    address: "operator-secondary@example.test", // pii-ok
    account: "assistant",
    priority: 20,
    verified: true,
    verifiedBy: null,
  });

  const alice = createContact({
    displayName: "Alice Customer",
    kind: "customer",
    isPrimary: false,
  });
  addChannel({
    contactId: alice.id,
    channel: "email",
    address: "alice.customer@example.test", // pii-ok
    account: "assistant",
    verified: true,
  });

  const bob = createContact({
    displayName: "Bob Teammate",
    kind: "team",
    isPrimary: false,
  });
  addChannel({
    contactId: bob.id,
    channel: "telegram",
    address: "tg-bob-01",
    priority: 100,
    verified: true,
  });
  addChannel({
    contactId: bob.id,
    channel: "email",
    address: "bob.team@example.test", // pii-ok
    account: "assistant",
    priority: 50,
    verified: true,
  });
  addChannel({
    contactId: bob.id,
    channel: "sms",
    address: "+15550000099", // pii-ok
    priority: 10,
    verified: true,
  });

  const unreachable = createContact({
    displayName: "Unreachable Carol",
    kind: "customer",
    isPrimary: false,
  });

  return { operator, alice, bob, unreachable };
}

let runSeq = 0;

function makeFlowRun(overrides?: Partial<Parameters<typeof createRun>[0]>) {
  runSeq += 1;
  return createRun({
    flowName: "booking-confirmation",
    flowPath: "/tmp/booking-confirmation/FLOW.md",
    workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
    projectId: "proj-booking",
    agentId: "main",
    sessionId: `sess-booking-${runSeq}`,
    inputs: {},
    triggeredBy: { kind: "manual", ref: "test" },
    ...overrides,
  });
}

beforeEach(() => {
  setOrchestrationDbPathForTests(":memory:");
  capturedSends = [];
  sendOverride = null;
  sendSeq = 0;
  runSeq = 0;
  mocks.sendRuntimeChannelMessage.mockReset();
  mocks.sendRuntimeChannelMessage.mockResolvedValue({ ok: true, messageId: "direct-1" });
  mocks.injectMessageIntoSession.mockReset();
  mocks.injectMessageIntoSession.mockResolvedValue(undefined);
  mocks.claimConversationForRun.mockReset();
  mocks.claimConversationForRun.mockResolvedValue(undefined);
  mocks.emitProviderEvent.mockReset();
  mocks.emitProviderEvent.mockResolvedValue({ matchedFlowNames: [] });
  mocks.isEmailSenderAllowed.mockReset();
  mocks.isEmailSenderAllowed.mockReturnValue(true);

  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
  clearCoreInteractiveHandlersForTests();
  clearPluginInteractiveHandlers();
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  stopOperatorTimeoutSweep();
});

afterEach(async () => {
  await clearAllConversationLocks().catch(() => {});
  stopOperatorTimeoutSweep();
  stopOperatorDeadlineTimer();
  clearNotificationChannelsForTests();
  clearCoreInteractiveHandlersForTests();
  clearPluginInteractiveHandlers();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
});

describe("N-14: flow asks and notices to other contacts through the one inbox", () => {
  it("end-to-end email Q&A for a non-operator contact creates a tagged inbox item, delivers via router, rejects strangers/unverified senders, settles on In-Reply-To, and resumes the flow", async () => {
    const { call } = installTestRuntime();
    const { alice } = seedMaiShapedContacts();
    const run = makeFlowRun();

    const asked = (await call("flow.runtime.askHuman", {
      runId: run.id,
      ownerStep: "confirm_slot",
      target: { kind: "contact", id: alice.id },
      goal: "Does Tuesday at 15:00 work for your delivery?",
      schema: { type: "object", properties: { reply: { type: "string" } } },
      urgency: "normal",
      metadata: { subject: "Confirm your delivery slot [FL2483]" },
    })) as { correlationId?: string; error?: string };

    expect(asked.error).toBeUndefined();
    expect(asked.correlationId).toEqual(expect.any(String));

    // Must route through the unified router (registered email channel), NOT bypass via direct sendRuntimeChannelMessage.
    expect(mocks.sendRuntimeChannelMessage).not.toHaveBeenCalled();
    expect(capturedSends).toHaveLength(1);
    expect(capturedSends[0]).toMatchObject({
      channel: "email",
      to: "alice.customer@example.test", // pii-ok
      accountId: "assistant",
      subject: "Confirm your delivery slot [FL2483]",
    });

    // Must create an inbox item in operator_requests addressed to Alice with full flow + recipient tags.
    const ask = getAskByCorrelationId(asked.correlationId!);
    const operatorRequestId = (ask?.metadata as { operatorRequestId?: string } | null)?.operatorRequestId;
    expect(operatorRequestId).toEqual(expect.any(String));

    const inboxItem = getOperatorRequest(operatorRequestId!) as ExtendedRequest | null;
    expect(inboxItem).not.toBeNull();
    expect(inboxItem).toMatchObject({
      status: "pending",
      urgency: "normal",
      source: {
        kind: "flow",
        runId: run.id,
        dispatchId: asked.correlationId,
        stepName: "confirm_slot",
      },
      recipientContactId: alice.id,
      recipientDisplayName: "Alice Customer",
    });
    expect(inboxItem?.tags).toEqual(
      expect.arrayContaining([
        "source:flow",
        "kind:question",
        "recipient:other",
        `recipient:contact:${alice.id}`,
        "channel:email",
        "flow:booking-confirmation",
        "project:proj-booking",
      ]),
    );
    expect(inboxItem?.tags).not.toContain("recipient:operator");

    // Visible under both "Waiting on others" (recipient: "others") and "From flows" (source:flow),
    // and NOT mixed into the operator's own inbox (recipient: "mine").
    expect(listOperatorRequests({ recipient: "others" }).some((r) => r.id === operatorRequestId)).toBe(true);
    expect(listOperatorRequests({ recipient: "mine" }).some((r) => r.id === operatorRequestId)).toBe(false);
    expect(
      listOperatorRequests({ recipient: "all", tags: { all: ["source:flow", "flow:booking-confirmation"] } }).some(
        (r) => r.id === operatorRequestId,
      ),
    ).toBe(true);

    // Delivery is recorded in operator_request_deliveries for reply correlation.
    const deliveries = listOperatorRequestDeliveries(operatorRequestId!);
    expect(deliveries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          requestId: operatorRequestId,
          channel: "email",
          accountId: "assistant",
          conversationId: "alice.customer@example.test", // pii-ok
          messageId: "flow-msg-1@mail.example.test", // pii-ok
        }),
      ]),
    );

    // Stranger replying with the exact Message-ID MUST NOT settle Alice's question.
    const strangerEvent = buildEmailInboundClaimEvent({
      from: "stranger@attacker.example.test", // pii-ok
      inReplyTo: "flow-msg-1@mail.example.test", // pii-ok
      plainBody: "Cancel everything",
    });
    await claimHandler(strangerEvent as unknown as Record<string, unknown>);
    expect(getOperatorRequest(operatorRequestId!)?.status).toBe("pending");
    expect(getAskByCorrelationId(asked.correlationId!)?.status).toBe("open");

    // Unverified sender claiming Alice's address MUST NOT settle Alice's question.
    const unverifiedEvent = buildEmailInboundClaimEvent({
      from: "alice.customer@example.test", // pii-ok
      inReplyTo: "flow-msg-1@mail.example.test", // pii-ok
      plainBody: "Spoofed answer",
      senderIdentityUnverified: true,
    });
    await claimHandler(unverifiedEvent as unknown as Record<string, unknown>);
    expect(getOperatorRequest(operatorRequestId!)?.status).toBe("pending");
    expect(getAskByCorrelationId(asked.correlationId!)?.status).toBe("open");

    // Genuine threaded email reply from Alice settles the inbox item AND resumes the flow via ask.completed.
    const completedEvents: Array<{ type: string; correlationId?: string; payload?: unknown }> = [];
    const onBusEvent = (envelope: { event?: { type: string; correlationId?: string; payload?: unknown } }) => {
      if (envelope?.event?.type === "ask.completed") {
        completedEvents.push(envelope.event);
      }
    };
    const bus = getInternalBus();
    bus.on("runtime_v4.event", onBusEvent);
    try {
      const aliceReply = buildEmailInboundClaimEvent({
        from: "Alice Customer <ALICE.CUSTOMER@example.test>", // pii-ok
        inReplyTo: "flow-msg-1@mail.example.test", // pii-ok
        plainBody: "Yes, Tuesday 15:00 works great.",
      });
      await claimHandler(aliceReply as unknown as Record<string, unknown>);

      expect(getOperatorRequest(operatorRequestId!)).toMatchObject({
        status: "answered",
        answer: "Yes, Tuesday 15:00 works great.",
        answeredVia: "email",
      });
      const completedAsk = getAskByCorrelationId(asked.correlationId!);
      expect(completedAsk?.status).toBe("completed");
      expect(completedAsk?.resultPayload).toMatchObject({
        text: "Yes, Tuesday 15:00 works great.",
        via: "email",
        requestId: operatorRequestId,
      });
      expect(completedEvents).toHaveLength(1);
      expect(completedEvents[0]).toMatchObject({
        type: "ask.completed",
        correlationId: asked.correlationId,
      });
    } finally {
      bus.off("runtime_v4.event", onBusEvent);
    }
  });

  it("one-shot notify_human to a non-operator contact records a tagged inbox notice without lighting the owner's unread bell", async () => {
    const { call } = installTestRuntime();
    const { alice } = seedMaiShapedContacts();
    const run = makeFlowRun();

    // Urgent still enforces required one-line reason (D7, N-08).
    const missingReason = await call("flow.runtime.notifyHuman", {
      runId: run.id,
      ownerStep: "send_receipt",
      target: { kind: "contact", id: alice.id },
      message: "Your booking is confirmed for Tuesday 15:00.",
      urgency: "urgent",
    });
    expect(missingReason).toMatchObject({
      ok: false,
      payload: { error: "urgent_reason_required" },
    });
    expect(capturedSends).toHaveLength(0);

    const notified = (await call("flow.runtime.notifyHuman", {
      runId: run.id,
      ownerStep: "send_receipt",
      target: { kind: "contact", id: alice.id },
      message: "Your booking is confirmed for Tuesday 15:00.",
      urgency: "normal",
      subject: "Booking confirmed",
    })) as { delivered?: Array<{ channel: string; ok: boolean }>; error?: string };

    expect(notified.error).toBeUndefined();
    expect(notified.delivered).toEqual([{ channel: "email", ok: true }]);
    expect(mocks.sendRuntimeChannelMessage).not.toHaveBeenCalled();
    expect(capturedSends).toHaveLength(1);
    expect(capturedSends[0]).toMatchObject({
      channel: "email",
      to: "alice.customer@example.test", // pii-ok
      subject: "Booking confirmed",
    });

    const allRows = listOperatorRequests({ recipient: "all", limit: 50 }) as ExtendedRequest[];
    const noticeRow = allRows.find((r) => r.question.includes("Your booking is confirmed for Tuesday 15:00."));
    expect(noticeRow).toBeDefined();
    expect(noticeRow).toMatchObject({
      status: "cancelled",
      cancelReason: "notify_only",
      expectReply: false,
      urgency: "normal",
      recipientContactId: alice.id,
      recipientDisplayName: "Alice Customer",
      source: {
        kind: "flow",
        runId: run.id,
        stepName: "send_receipt",
      },
    });
    expect(noticeRow?.tags).toEqual(
      expect.arrayContaining([
        "source:flow",
        "kind:notice",
        "recipient:other",
        `recipient:contact:${alice.id}`,
        "channel:email",
        "flow:booking-confirmation",
        "project:proj-booking",
      ]),
    );
    // Customer notices must NOT spam the operator's personal unread bell badge.
    expect(listOperatorRequests({ unreadNotices: true }).find((r) => r.id === noticeRow?.id)).toBeUndefined();
  });

  it("D10/A6 default best-one in card row order: fails over to the second row on send error and stops after first delivery", async () => {
    const { call } = installTestRuntime();
    const { bob } = seedMaiShapedContacts();
    const run = makeFlowRun({ flowName: "shift-handoff" });

    sendOverride = async (params) => {
      if (params.channel === "telegram") {
        return { ok: false, error: "bot_blocked_by_user" };
      }
      sendSeq += 1;
      return {
        ok: true,
        accountId: params.accountId ?? "assistant",
        conversationId: params.to.toLowerCase(),
        messageId: `<bob-msg-${sendSeq}@mail.example.test>`,
      };
    };

    const asked = (await call("flow.runtime.askHuman", {
      runId: run.id,
      ownerStep: "handoff_confirm",
      target: { kind: "contact", id: bob.id },
      goal: "Can you cover the evening shift?",
      schema: { type: "object" },
      urgency: "normal",
    })) as { correlationId?: string; error?: string };

    expect(asked.error).toBeUndefined();
    expect(asked.correlationId).toEqual(expect.any(String));

    // Tried row 0 (telegram) -> failed -> failed over to row 1 (email) -> stopped (never touched row 2 sms!).
    expect(capturedSends.map((s) => s.channel)).toEqual(["telegram", "email"]);
    expect(capturedSends[1].to).toBe("bob.team@example.test"); // pii-ok

    const ask = getAskByCorrelationId(asked.correlationId!);
    const requestId = (ask?.metadata as { operatorRequestId?: string } | null)?.operatorRequestId;
    expect(requestId).toEqual(expect.any(String));
    const item = getOperatorRequest(requestId!) as ExtendedRequest | null;
    expect(item?.recipientContactId).toBe(bob.id);
    expect(item?.channels).toEqual(["email"]);
    expect(item?.tags).toEqual(
      expect.arrayContaining([
        "source:flow",
        "kind:question",
        "recipient:other",
        `recipient:contact:${bob.id}`,
        "channel:email",
        "flow:shift-handoff",
      ]),
    );
  });

  it("plain Telegram reply from a non-operator teammate settles their sole pending flow question while strangers cannot settle it", async () => {
    const { call } = installTestRuntime();
    const { bob } = seedMaiShapedContacts();
    const run = makeFlowRun({ flowName: "shift-handoff" });

    const asked = (await call("flow.runtime.askHuman", {
      runId: run.id,
      ownerStep: "handoff_confirm",
      target: { kind: "contact", id: bob.id },
      goal: "Can you take the morning shift?",
      schema: { type: "object" },
      urgency: "normal",
    })) as { correlationId?: string; error?: string };

    expect(asked.error).toBeUndefined();
    const ask = getAskByCorrelationId(asked.correlationId!)!;
    const reqId = (ask.metadata as { operatorRequestId?: string } | null)?.operatorRequestId ?? "";
    expect(reqId).toBeTruthy();

    // Stranger on Telegram cannot settle Bob's question.
    await claimHandler({
      channel: "telegram",
      accountId: "default",
      conversationId: "tg-stranger-99",
      senderId: "tg-stranger-99",
      content: "Yes",
    });
    expect(getOperatorRequest(reqId)?.status).toBe("pending");
    expect(getAskByCorrelationId(asked.correlationId!)?.status).toBe("open");

    // Plain reply from Bob's Telegram chat settles the inbox item and completes the ask.
    await claimHandler({
      channel: "telegram",
      accountId: "default",
      conversationId: "tg-bob-01",
      senderId: "tg-bob-01",
      content: "Sure, I got it",
    });
    expect(getOperatorRequest(reqId)).toMatchObject({
      status: "answered",
      answer: "Sure, I got it",
      answeredVia: "telegram",
    });
    expect(getAskByCorrelationId(asked.correlationId!)?.status).toBe("completed");
  });

  it("operator flow asks and notices always enter the one inbox and follow the operator's active mode without touching unvouched rows", async () => {
    const { call } = installTestRuntime();
    const { operator } = seedMaiShapedContacts();
    const run = makeFlowRun({ flowName: "ops-escalation" });

    // Current mode naming Telegram -> delivers to Telegram AND records inbox item.
    writeMigratedOperatorRouting({
      urgent: ["telegram", "in-app"],
      normal: ["telegram", "in-app"],
      low: ["telegram"],
    });
    switchContactMode({ contactId: operator.id, modeId: "current" });

    const currentAsk = (await call("flow.runtime.askHuman", {
      runId: run.id,
      ownerStep: "ops_check",
      target: { kind: "operator" },
      goal: "Restart worker pool?",
      schema: { type: "object" },
      urgency: "normal",
    })) as { correlationId?: string; error?: string };

    expect(currentAsk.error).toBeUndefined();
    expect(mocks.sendRuntimeChannelMessage).not.toHaveBeenCalled();
    expect(capturedSends).toHaveLength(1);
    expect(capturedSends[0]).toMatchObject({ channel: "telegram", to: "tg-operator-01" });

    const currentAskRow = getAskByCorrelationId(currentAsk.correlationId!);
    const currentReqId = (currentAskRow?.metadata as { operatorRequestId?: string } | null)?.operatorRequestId;
    expect(currentReqId).toEqual(expect.any(String));
    const currentReq = getOperatorRequest(currentReqId!) as ExtendedRequest | null;
    expect(currentReq?.tags).toEqual(
      expect.arrayContaining([
        "source:flow",
        "kind:question",
        "recipient:operator",
        "channel:telegram",
        "flow:ops-escalation",
        "project:proj-booking",
      ]),
    );

    // Work Urgent (*) -> all-at-once to vouched primary email + vouched Telegram (never unverified WhatsApp or unvouched 2nd email).
    capturedSends = [];
    switchContactMode({ contactId: operator.id, modeId: "work" });
    const workUrgentNotify = (await call("flow.runtime.notifyHuman", {
      runId: run.id,
      ownerStep: "ops_alert",
      target: { kind: "operator" },
      message: "Primary queue depth critical",
      urgency: "urgent",
      reason: "Queue backlog crossed 10k items.",
    })) as { delivered?: Array<{ channel: string; ok: boolean }>; error?: string };

    expect(workUrgentNotify.error).toBeUndefined();
    expect(capturedSends.map((s) => `${s.channel}:${s.to}`).toSorted()).toEqual([
      "email:operator-primary@example.test", // pii-ok
      "telegram:tg-operator-01",
    ]);
    for (const send of capturedSends) {
      expect(send.channel).not.toBe("whatsapp");
      expect(send.to).not.toBe("operator-secondary@example.test"); // pii-ok
    }

    // Work Normal (one-after-another: in-app -> push -> telegram) -> starts at in-app, no immediate Telegram blast, idleTimeoutMs=0.
    capturedSends = [];
    const workNormalAsk = (await call("flow.runtime.askHuman", {
      runId: run.id,
      ownerStep: "ops_normal",
      target: { kind: "operator" },
      goal: "Approve daily digest?",
      schema: { type: "object" },
      urgency: "normal",
    })) as { correlationId?: string; error?: string };

    expect(workNormalAsk.error).toBeUndefined();
    expect(capturedSends).toHaveLength(0);
    const workNormalAskRow = getAskByCorrelationId(workNormalAsk.correlationId!);
    expect(workNormalAskRow?.idleTimeoutMs).toBe(0);
    const workNormalReqId = (workNormalAskRow?.metadata as { operatorRequestId?: string } | null)?.operatorRequestId;
    expect(getOperatorRequest(workNormalReqId!)?.remindAt).toEqual(expect.any(String));
  });

  it("unreachable non-operator contacts return no_destination / notify_no_destination and create zero inbox items", async () => {
    const { call } = installTestRuntime();
    const { unreachable } = seedMaiShapedContacts();
    const run = makeFlowRun();

    const askRes = await call("flow.runtime.askHuman", {
      runId: run.id,
      target: { kind: "contact", id: unreachable.id },
      goal: "Are you available?",
      schema: { type: "object" },
      urgency: "normal",
    });
    expect(askRes).toMatchObject({ ok: false, payload: { error: "no_destination" } });

    const notifyRes = await call("flow.runtime.notifyHuman", {
      runId: run.id,
      target: { kind: "contact", id: unreachable.id },
      message: "Hello there",
      urgency: "normal",
    });
    expect(notifyRes).toMatchObject({ ok: false, payload: { error: "notify_no_destination" } });

    expect(listOperatorRequests({ recipient: "all", limit: 50 })).toHaveLength(0);
  });

  it("synchronizes flow cancellation, failure, timeout, and dispatcher-side completion with the linked inbox item", async () => {
    const { call } = installTestRuntime();
    const { alice } = seedMaiShapedContacts();
    const run = makeFlowRun();

    const terminalCases = [
      {
        label: "cancelled",
        goal: "Cancel customer ask?",
        end: (correlationId: string) => markCancelled(correlationId, "run_stopped"),
        expectedReason: "flow_ask_cancelled:run_stopped",
      },
      {
        label: "failed",
        goal: "Fail customer ask?",
        end: (correlationId: string) => markFailed(correlationId, "step_error"),
        expectedReason: "flow_ask_failed:step_error",
      },
      {
        label: "timed_out",
        goal: "Timeout customer ask?",
        end: (correlationId: string) => markTimedOut(correlationId, "hard_deadline"),
        expectedReason: "flow_ask_timed_out:hard_deadline",
      },
    ] as const;

    for (const c of terminalCases) {
      const asked = (await call("flow.runtime.askHuman", {
        runId: run.id,
        target: { kind: "contact", id: alice.id },
        goal: c.goal,
        schema: { type: "object" },
        urgency: "normal",
      })) as { correlationId?: string };

      const ask = getAskByCorrelationId(asked.correlationId!);
      const reqId = (ask?.metadata as { operatorRequestId?: string } | null)?.operatorRequestId;
      expect(reqId, c.label).toEqual(expect.any(String));
      expect(getOperatorRequest(reqId!)?.status, c.label).toBe("pending");

      c.end(asked.correlationId!);

      const after = getOperatorRequest(reqId!);
      expect(after?.status, c.label).toBe("cancelled");
      expect(after?.cancelReason, c.label).toBe(c.expectedReason);
    }

    // Dispatcher-side completion (e.g. non-threaded email matched via findOpenAskAwaitingInboundFrom)
    // must ALSO settle the linked operator_requests row without emitting a duplicate ask.completed.
    const askedForDispatcher = (await call("flow.runtime.askHuman", {
      runId: run.id,
      target: { kind: "contact", id: alice.id },
      goal: "Send your invoice reference [FL8811]?",
      schema: { type: "object" },
      urgency: "normal",
    })) as { correlationId?: string };

    const openAsk = getAskByCorrelationId(askedForDispatcher.correlationId!)!;
    const linkedReqId = (openAsk.metadata as { operatorRequestId?: string } | null)?.operatorRequestId ?? "";
    expect(linkedReqId).toBeTruthy();
    expect(getOperatorRequest(linkedReqId)?.status).toBe("pending");

    const completedEvents: Array<{ correlationId?: string }> = [];
    const onBusEvent = (envelope: { event?: { type: string; correlationId?: string } }) => {
      if (envelope?.event?.type === "ask.completed") {
        completedEvents.push(envelope.event);
      }
    };
    const bus = getInternalBus();
    bus.on("runtime_v4.event", onBusEvent);
    try {
      await completeAskWithReply(
        openAsk,
        "Invoice INV-99",
        { channel: "email", senderId: "alice.customer@example.test" }, // pii-ok
        "internal:channel-dispatcher",
      );
      expect(getAskByCorrelationId(openAsk.correlationId)?.status).toBe("completed");
      expect(getOperatorRequest(linkedReqId)).toMatchObject({
        status: "answered",
        answer: "Invoice INV-99",
        answeredVia: "email",
      });
      expect(completedEvents).toHaveLength(1);
    } finally {
      bus.off("runtime_v4.event", onBusEvent);
    }
  });

  it("explicit A1/D13 boundaries: deliver:'inject', smoke runs, and multi-turn conversation updates stay in flows without creating extra inbox items", async () => {
    const { call } = installTestRuntime();
    const { alice } = seedMaiShapedContacts();
    const run = makeFlowRun();

    // 1. deliver: "inject" (agent-to-agent flow driver step injection) -> ZERO inbox items.
    const injected = (await call("flow.runtime.askHuman", {
      runId: run.id,
      deliver: "inject",
      target: { kind: "session", sessionKey: "agent:driver:main" },
      goal: "Run step 2 and report via flow_step",
      schema: { type: "object" },
    })) as { correlationId?: string; error?: string };

    expect(injected.error).toBeUndefined();
    expect(injected.correlationId).toEqual(expect.any(String));
    expect(mocks.injectMessageIntoSession).toHaveBeenCalledTimes(1);
    expect(listOperatorRequests({ recipient: "all", limit: 50 })).toHaveLength(0);

    // 2. Build acceptance smoke run -> suppresses external sends and creates ZERO inbox items.
    const smokeRun = makeFlowRun({
      triggeredBy: { kind: "validation", ref: "flow.build.acceptance_smoke" },
    });
    const smokeAsk = (await call("flow.runtime.askHuman", {
      runId: smokeRun.id,
      target: { kind: "contact", id: alice.id },
      goal: "Smoke question?",
      schema: { type: "object" },
    })) as { correlationId?: string; error?: string };

    expect(smokeAsk.error).toBeUndefined();
    expect(capturedSends).toHaveLength(0);
    expect(listOperatorRequests({ recipient: "all", limit: 50 })).toHaveLength(0);

    // 3. Multi-turn flow conversation (lock: true + in_conversation + touchIdleDeadline):
    //    only the initial ask creates one inbox item; conversation lock & ongoing turns stay in flows.
    const lockedAsk = (await call("flow.runtime.askHuman", {
      runId: run.id,
      target: { kind: "contact", id: alice.id },
      goal: "What size table do you need?",
      schema: { type: "object" },
      lock: true,
    })) as { correlationId?: string; error?: string };

    expect(lockedAsk.error).toBeUndefined();
    expect(mocks.claimConversationForRun).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "email",
        conversationId: "alice.customer@example.test", // pii-ok
        runId: run.id,
      }),
    );
    expect(listOperatorRequests({ recipient: "all", limit: 50 })).toHaveLength(1);

    setStatus(lockedAsk.correlationId!, "in_conversation");
    touchIdleDeadline(lockedAsk.correlationId!);
    expect(listOperatorRequests({ recipient: "all", limit: 50 })).toHaveLength(1);
  });

  it("ships approved N-15 skill text K4 and F3 verbatim", () => {
    const repoRoot = nodePath.resolve(import.meta.dirname, "../../../../..");
    const contactsSystem = readFileSync(
      nodePath.join(repoRoot, "runtime/assets/skills/contacts-system/SKILL.md"),
      "utf8",
    );
    const flowdownContacts = readFileSync(
      nodePath.join(repoRoot, "runtime/assets/skill-data/flowdown-compiler-contacts/SKILL.md"),
      "utf8",
    );

    expect(contactsSystem).toContain(
      "What a flow asks or tells a contact is an item in the one inbox, tagged with where it came from and who it is for: the person answers it like any other, and the owner sees it among what waits on others. The flow's own back-and-forth with them stays in the flow.",
    );
    expect(flowdownContacts).toContain(
      "A question or notice the flow sends to a person is also an item in the one inbox, tagged as the flow's and with its recipient, so the owner can see what waits on whom. Only the question or notice: the flow's conversation with them stays in the flow.",
    );
  });
});
