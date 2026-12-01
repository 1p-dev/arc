/**
 * End-to-end tests for email as an operator alert channel: outbound delivery
 * recording `<Message-ID>`, native-reply-only matching via `In-Reply-To` or
 * `References`, bare-From rejection (no sole-pending fallback), clean
 * `PlainBody` choice resolution without disturbing header-prefixed flow
 * trigger payloads, unverified sender rejection, per-correspondent flow
 * conversation locking, and legacy fallback `messageId` preservation.
 */
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readOperatorChannelConfig: vi.fn(),
  emitProviderEvent: vi.fn(),
  gatewaySendMessage: vi.fn(),
}));

vi.mock("../../flowdown/runtime/provider-events.js", () => ({
  emitProviderEvent: mocks.emitProviderEvent,
}));

vi.mock("./store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store.js")>()),
  readOperatorChannelConfig: mocks.readOperatorChannelConfig,
  writeOperatorChannelConfig: vi.fn(),
  resolveOperatorChannelConfigPaths: () => ({ canonical: "", legacy: "" }),
}));

import { finalizeInboundContext } from "../../auto-reply/reply/inbound-context.js";
import { deriveInboundMessageHookContext, toPluginInboundClaimEvent } from "../../hooks/message-hook-mappers.js";
import { clearNotificationChannelsForTests, registerMessagingNotificationChannels } from "../../notifications/index.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { clearCoreInteractiveHandlersForTests, clearPluginInteractiveHandlers } from "../../plugins/interactive.js";
import { acquireConversationLock, clearAllConversationLocks } from "../flow-conversation-locks.js";
import { deriveEmailSubject } from "../runtime-channel-send.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  getOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "./registry.js";
import { setupOperatorChannel, stopOperatorTimeoutSweep } from "./setup.js";

type InboundClaimHandler = (
  event: Record<string, unknown>,
  ctx?: Record<string, unknown>,
) => Promise<{ handled: boolean }>;

let tmpDir: string;
let claimHandler: InboundClaimHandler;

function installOperatorChannel(): void {
  const handlers = new Map<string, InboundClaimHandler>();
  const api = {
    id: "operator-channel",
    name: "operator-channel",
    source: "test",
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    on: (name: string, handler: InboundClaimHandler) => handlers.set(name, handler),
    runtime: {
      channel: {
        outbound: {
          sendMessage: mocks.gatewaySendMessage,
        },
      },
    },
  };
  setupOperatorChannel(api as never);
  const claim = handlers.get("inbound_claim");
  if (!claim) {
    throw new Error("inbound_claim was not registered");
  }
  claimHandler = claim;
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
  const subject = params.subject ?? "Re: Deploy to production?";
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
    To: params.to ?? "assistant@example.org",
    OriginatingChannel: "email",
    OriginatingTo: params.to ?? "assistant@example.org",
    Provider: "email",
    Surface: "email",
    AccountId: params.accountId ?? "assistant",
    SenderId: params.from,
    MessageSid: params.messageId ?? `in-${Math.random().toString(36).slice(2)}@mail.example.com`,
    ...(replyToIds[0] ? { ReplyToId: replyToIds[0] } : {}),
    ...(replyToIds.length > 0 ? { ReplyToIds: replyToIds } : {}),
    RequireNativeReplyForAnswer: true,
    ...(params.senderIdentityUnverified ? { SenderIdentityUnverified: true } : {}),
  });
  return toPluginInboundClaimEvent(deriveInboundMessageHookContext(finalized));
}

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "operator-email-"));
  setOrchestrationDbPathForTests(nodePath.join(tmpDir, "test.db"));
  mocks.readOperatorChannelConfig.mockReset();
  mocks.emitProviderEvent.mockReset();
  mocks.gatewaySendMessage.mockReset();

  mocks.emitProviderEvent.mockResolvedValue({ matchedFlowNames: [] });
  mocks.readOperatorChannelConfig.mockReturnValue({
    channels: {
      email: [{ address: "frank@example.com", account: "assistant" }],
    },
  });
  mocks.gatewaySendMessage.mockResolvedValue({
    messageId: "<alert-1@mail.example.org>",
    accountId: "assistant",
    sessionKey: "central:assistant:frank@example.com",
  });

  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
  clearCoreInteractiveHandlersForTests();
  clearPluginInteractiveHandlers();
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  stopOperatorTimeoutSweep();
  installOperatorChannel();
});

afterEach(async () => {
  await clearAllConversationLocks().catch(() => {});
  stopOperatorTimeoutSweep();
  stopOperatorDeadlineTimer();
  clearNotificationChannelsForTests();
  clearCoreInteractiveHandlersForTests();
  clearPluginInteractiveHandlers();
  closeOrchestrationDb();
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("email operator alerts and inbound replies", () => {
  it("delivers an email alert, matches In-Reply-To with clean numbered choice, and preserves flow headers", async () => {
    const { requestId, notifiedChannels, failedChannels } = await askOperator({
      question: "Deploy release 4.0.45?",
      options: ["Ship it", "Hold"],
      source: { kind: "agent", agentId: "ops" },
      channels: ["email"],
    });

    expect(notifiedChannels).toContain("email");
    expect(failedChannels).toEqual([]);
    expect(mocks.gatewaySendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "email",
        to: "frank@example.com",
        accountId: "assistant",
        subject: expect.any(String),
      }),
    );

    const claimEvent = buildEmailInboundClaimEvent({
      from: "frank@example.com",
      inReplyTo: "alert-1@mail.example.org",
      plainBody: "1",
      rawBody: "1\n\nOn Mon, Assistant wrote:\n> Deploy release 4.0.45?",
    });
    expect(claimEvent.conversationId).toBe("frank@example.com");
    expect(claimEvent.plainBody).toBe("1");

    await expect(claimHandler(claimEvent as unknown as Record<string, unknown>)).resolves.toEqual({ handled: false });

    // Clean numbered choice resolved from PlainBody, not polluted with Subject/From/Auth.
    expect(getOperatorRequest(requestId)).toMatchObject({
      status: "answered",
      answer: "Ship it",
      answeredVia: "email",
    });

    // Flow bridge still receives full header-prefixed content AND correspondent chatId.
    const emitted = mocks.emitProviderEvent.mock.calls.at(-1)?.[0] as {
      payload: { message: { chatId: string; text: string } };
    };
    expect(emitted.payload.message.chatId).toBe("email:frank@example.com");
    expect(emitted.payload.message.text).toContain("Subject: Re: Deploy to production?");
    expect(emitted.payload.message.text).toContain("Auth: dmarc=pass spf=pass dkim=pass");
  });

  it("matches via References when In-Reply-To points to a later message in the thread", async () => {
    const { requestId } = await askOperator({
      question: "Deploy release 4.0.45?",
      options: ["Ship it", "Hold"],
      source: { kind: "agent", agentId: "ops" },
      channels: ["email"],
    });

    const claimEvent = buildEmailInboundClaimEvent({
      from: "frank@example.com",
      inReplyTo: "followup-2@mail.example.org",
      references: ["alert-1@mail.example.org", "followup-2@mail.example.org"],
      plainBody: "2",
    });

    await expect(claimHandler(claimEvent as unknown as Record<string, unknown>)).resolves.toEqual({ handled: false });
    expect(getOperatorRequest(requestId)).toMatchObject({
      status: "answered",
      answer: "Hold",
      answeredVia: "email",
    });
  });

  it("refuses bare-From email replies without a matching In-Reply-To or References (no sole-pending fallback)", async () => {
    const { requestId } = await askOperator({
      question: "Approve production deploy?",
      options: ["Approve", "Deny"],
      source: { kind: "agent", agentId: "ops" },
      channels: ["email"],
    });

    // Bare From with no In-Reply-To or References must NOT answer the sole pending question.
    const bareFrom = buildEmailInboundClaimEvent({
      from: "frank@example.com",
      plainBody: "1",
    });
    await expect(claimHandler(bareFrom as unknown as Record<string, unknown>)).resolves.toEqual({ handled: false });
    expect(getOperatorRequest(requestId)?.status).toBe("pending");

    // Unrelated In-Reply-To / References must also NOT answer.
    const unrelatedThread = buildEmailInboundClaimEvent({
      from: "frank@example.com",
      inReplyTo: "other-thread@mail.example.org",
      references: ["other-root@mail.example.org"],
      plainBody: "1",
    });
    await expect(claimHandler(unrelatedThread as unknown as Record<string, unknown>)).resolves.toEqual({
      handled: false,
    });
    expect(getOperatorRequest(requestId)?.status).toBe("pending");
  });

  it("rejects unverified email senders and strangers even when In-Reply-To matches", async () => {
    const { requestId } = await askOperator({
      question: "Approve wire transfer?",
      options: ["Approve", "Deny"],
      source: { kind: "agent", agentId: "ops" },
      channels: ["email"],
    });

    // Spoofed From with SenderIdentityUnverified
    const spoofed = buildEmailInboundClaimEvent({
      from: "frank@example.com",
      inReplyTo: "alert-1@mail.example.org",
      plainBody: "1",
      senderIdentityUnverified: true,
    });
    await claimHandler(spoofed as unknown as Record<string, unknown>);
    expect(getOperatorRequest(requestId)?.status).toBe("pending");

    // Stranger address
    const stranger = buildEmailInboundClaimEvent({
      from: "attacker@example.com",
      inReplyTo: "alert-1@mail.example.org",
      plainBody: "1",
    });
    await claimHandler(stranger as unknown as Record<string, unknown>);
    expect(getOperatorRequest(requestId)?.status).toBe("pending");
  });

  it("routes a reply in a flow-locked email conversation to the flow, scoped per correspondent", async () => {
    acquireConversationLock({
      channel: "email",
      accountId: "assistant",
      conversationId: "frank@example.com",
      flowName: "invoice-review",
      runId: "run-1",
    });

    const lockedCorrespondent = buildEmailInboundClaimEvent({
      from: "frank@example.com",
      plainBody: "Approved",
    });
    expect(lockedCorrespondent.conversationId).toBe("frank@example.com");
    await expect(claimHandler(lockedCorrespondent as unknown as Record<string, unknown>)).resolves.toEqual({
      handled: true,
    });

    const otherCorrespondent = buildEmailInboundClaimEvent({
      from: "other@example.com",
      plainBody: "Hello",
    });
    expect(otherCorrespondent.conversationId).toBe("other@example.com");
    await expect(claimHandler(otherCorrespondent as unknown as Record<string, unknown>)).resolves.toEqual({
      handled: false,
    });
  });

  it("delivers and matches email replies end-to-end through the registered messaging notification adapter (#674)", async () => {
    // Disable the legacy outbound sender so this test proves delivery runs
    // strictly through the registered NotificationChannel messaging adapter.
    setOperatorOutboundSender(null);
    const adapterSends: Array<{
      channel: string;
      to: string;
      text: string;
      accountId?: string;
      subject?: string;
    }> = [];
    const emailPlugin = {
      id: "email",
      meta: { id: "email", label: "Email", blurb: "Email messaging" },
      capabilities: { chatTypes: ["direct"], reply: true, media: true },
      outbound: { deliveryMode: "direct", sendText: vi.fn() },
      messaging: {
        notificationAddressFields: [{ key: "address", label: "Email address" }],
        normalizeNotificationAddress: (raw: string) => {
          const stripped = raw
            .trim()
            .replace(/^email:/i, "")
            .trim();
          const angle = stripped.match(/<([^>\s]+@[^>\s]+)>/);
          return (angle?.[1] ?? stripped).trim().toLowerCase();
        },
      },
      config: {
        listAccountIds: () => ["assistant"],
        resolveAccount: () => ({ enabled: true }),
      },
    };
    registerMessagingNotificationChannels({
      listPlugins: () => [emailPlugin as never],
      getConfig: () => ({ channels: { email: { defaultAccount: "assistant", accounts: { assistant: {} } } } }) as never,
      send: async (params) => {
        const subject = deriveEmailSubject(params.text);
        const accountId = params.accountId ?? "assistant";
        adapterSends.push({
          channel: params.channel,
          to: params.to,
          text: params.text,
          accountId,
          subject,
        });
        return {
          ok: true,
          channel: params.channel,
          to: params.to,
          accountId,
          conversationId: params.to.toLowerCase(),
          messageId: "<adapter-42@mail.example.org>",
        };
      },
    });

    const { requestId, notifiedChannels, failedChannels } = await askOperator({
      question: "Approve production cutover?",
      options: ["Approve", "Delay"],
      source: { kind: "agent", agentId: "ops" },
      channels: ["email"],
    });

    expect(notifiedChannels).toContain("email");
    expect(failedChannels).toEqual([]);
    expect(adapterSends).toHaveLength(1);
    expect(adapterSends[0]).toMatchObject({
      channel: "email",
      to: "frank@example.com",
      accountId: "assistant",
      subject: "Approve production cutover?",
    });

    // Bare From without In-Reply-To is still rejected.
    const bareFrom = buildEmailInboundClaimEvent({
      from: "Frank <FRANK@example.com>",
      plainBody: "1",
    });
    await claimHandler(bareFrom as unknown as Record<string, unknown>);
    expect(getOperatorRequest(requestId)?.status).toBe("pending");

    // Native In-Reply-To matching `<adapter-42@mail.example.org>` settles the ask.
    const threadedReply = buildEmailInboundClaimEvent({
      from: "Frank <FRANK@example.com>",
      inReplyTo: "adapter-42@mail.example.org",
      plainBody: "1",
    });
    await claimHandler(threadedReply as unknown as Record<string, unknown>);
    expect(getOperatorRequest(requestId)).toMatchObject({
      status: "answered",
      answer: "Approve",
      answeredVia: "email",
    });
  });
});
