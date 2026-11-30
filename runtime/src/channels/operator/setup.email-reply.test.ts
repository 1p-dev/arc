/**
 * End-to-end tests for email as an operator alert channel: outbound delivery
 * recording `<Message-ID>`, inbound reply matching via `In-Reply-To` and sole
 * pending fallback, clean `PlainBody` choice resolution without disturbing
 * header-prefixed flow trigger payloads, unverified sender rejection, and
 * legacy fallback `messageId` preservation.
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

vi.mock("./store.js", () => ({
  readOperatorChannelConfig: mocks.readOperatorChannelConfig,
  writeOperatorChannelConfig: vi.fn(),
  resolveOperatorChannelConfigPaths: () => ({ canonical: "", legacy: "" }),
}));

import { finalizeInboundContext } from "../../auto-reply/reply/inbound-context.js";
import { deriveInboundMessageHookContext, toPluginInboundClaimEvent } from "../../hooks/message-hook-mappers.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { clearCoreInteractiveHandlersForTests, clearPluginInteractiveHandlers } from "../../plugins/interactive.js";
import { sendRuntimeChannelMessage } from "../runtime-channel-send.js";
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
    ...(params.inReplyTo ? { ReplyToId: params.inReplyTo } : {}),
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
  clearCoreInteractiveHandlersForTests();
  clearPluginInteractiveHandlers();
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  stopOperatorTimeoutSweep();
  installOperatorChannel();
});

afterEach(() => {
  stopOperatorTimeoutSweep();
  stopOperatorDeadlineTimer();
  clearCoreInteractiveHandlersForTests();
  clearPluginInteractiveHandlers();
  closeOrchestrationDb();
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  delete (globalThis as Record<string, unknown>).__playerOneEmailChannelGlobals__;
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

  it("matches a sole pending email question without In-Reply-To using stripped plain reply text", async () => {
    const { requestId } = await askOperator({
      question: "What name for the new bucket?",
      source: { kind: "agent", agentId: "ops" },
      channels: ["email"],
    });

    const claimEvent = buildEmailInboundClaimEvent({
      from: "frank@example.com",
      plainBody: "arc-backups-eu",
      rawBody: "arc-backups-eu\n\n> On Mon, Assistant wrote:\n> What name for the new bucket?",
    });

    await expect(claimHandler(claimEvent as unknown as Record<string, unknown>)).resolves.toEqual({ handled: false });
    expect(getOperatorRequest(requestId)).toMatchObject({
      status: "answered",
      answer: "arc-backups-eu",
      answeredVia: "email",
    });
  });

  it("rejects unverified email senders and strangers", async () => {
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

  it("preserves messageId when falling back to the legacy email runtime", async () => {
    const send = vi.fn(async () => ({ messageId: "<legacy-99@mail.example.org>" }));
    (globalThis as Record<string, unknown>).__playerOneEmailChannelGlobals__ = {
      runtimeSingleton: { send },
    };

    const result = await sendRuntimeChannelMessage({} as never, {
      channel: "email",
      to: "frank@example.com",
      accountId: "assistant",
      text: "Check server health",
      idempotencyKey: "op_legacy_email",
    });

    expect(result).toEqual({
      ok: true,
      channel: "email",
      to: "frank@example.com",
      accountId: "assistant",
      conversationId: "frank@example.com",
      messageId: "<legacy-99@mail.example.org>",
    });
  });
});
