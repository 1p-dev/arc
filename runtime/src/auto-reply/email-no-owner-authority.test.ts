/**
 * D-1211: No inbound email ever carries owner authority, elevated exec, slash
 * command authorization, or operator question/approval settlement — whatever
 * DMARC says and whatever `commands.ownerAllowFrom` or the operator contact
 * card holds.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { turnOriginHasOwnerFlag } from "../agents/tools/policy/outside-turn-gate.js";
import {
  answerOperatorRequestFromConversation,
  askOperator,
  isConfiguredOperatorChannelTarget,
  listOpenOperatorQuestionsDeliveredTo,
  recordOperatorRequestDelivery,
  setOperatorConfigReader,
  setOperatorOutboundSender,
} from "../channels/operator/registry.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  isChannelOwnerByIdentity,
  isExecApprovalChatOperatorSender,
  isOperatorChannelConfigSender,
} from "../infra/exec-approval-chat-approver.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { resolveEntryOrigin } from "../sessions/message-origin.js";
import { resolveCommandAuthorization } from "./command-auth.js";
import { ownerEntriesForChannel } from "./owner-allow-from.js";
import { handleApproveCommand, NOT_OPERATOR_REPLY } from "./reply/commands-approve.js";
import { resolveElevatedPermissions } from "./reply/reply-elevated.js";
import type { MsgContext } from "./templating.js";

const tmpDirs: string[] = [];

function setupTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-email-no-owner-"));
  tmpDirs.push(dir);
  setOrchestrationDbPathForTests(path.join(dir, "orchestration.db"));
  setOperatorConfigReader(() => ({
    channels: {
      email: [{ address: "owner@example.com", account: "assistant" }],
      telegram: [{ chat_id: "555000123", account: "main" }],
    },
    routing: {},
  }));
  setOperatorOutboundSender(async () => ({ ok: true, messageId: "m-1" }));
}

afterEach(() => {
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("D-1211: email never carries owner authority", () => {
  it("ownerEntriesForChannel ignores email: entries and single-channel unprefixed email entries", () => {
    expect(
      ownerEntriesForChannel({
        raw: ["email:owner@example.com", "telegram:555000123"],
        providerId: "email",
        configuredChannels: ["email", "telegram"],
        channelOf: (prefix) => prefix.toLowerCase(),
      }),
    ).toEqual([]);

    // Even when email is the sole configured channel, an unprefixed entry never names an email owner.
    expect(
      ownerEntriesForChannel({
        raw: ["owner@example.com"],
        providerId: "email",
        configuredChannels: ["email"],
        channelOf: () => undefined,
      }),
    ).toEqual([]);

    // Control: Telegram owner entries still resolve normally.
    expect(
      ownerEntriesForChannel({
        raw: ["email:owner@example.com", "telegram:555000123"],
        providerId: "telegram",
        configuredChannels: ["email", "telegram"],
        channelOf: (prefix) => prefix.toLowerCase(),
      }),
    ).toEqual(["555000123"]);
  });

  it("resolveCommandAuthorization and resolveEntryOrigin always treat email as outside, even with commands.ownerAllowFrom and session stamp", () => {
    const cfg = {
      commands: {
        ownerAllowFrom: ["email:owner@example.com", "owner@example.com"],
        allowFrom: { email: ["*"], "*": ["*"] },
      },
      channels: {
        email: {
          accounts: {
            assistant: {
              address: "assistant@example.com",
              filters: { allowFrom: ["owner@example.com"] },
            },
          },
        },
      },
    } as unknown as PlayerOneConfig;

    const ctx = {
      Provider: "email",
      Surface: "email",
      OriginatingChannel: "email",
      AccountId: "assistant",
      From: "owner@example.com",
      SenderId: "owner@example.com",
      To: "assistant@example.com",
      ChatType: "direct",
      CommandAuthorized: true,
      SessionOwnerAuthority: true,
    } as MsgContext;

    const auth = resolveCommandAuthorization({ ctx, cfg, commandAuthorized: true });
    expect(auth.senderIsOwner).toBe(false);
    expect(auth.ownerAuthoritySource).toBe("none");
    expect(auth.isAuthorizedSender).toBe(false);

    const origin = resolveEntryOrigin({
      senderIsOwner: auth.senderIsOwner,
      ownerAuthoritySource: auth.ownerAuthoritySource,
      externalChannel: true,
      chatType: "direct",
    });
    expect(origin).toBe("direct");
    expect(turnOriginHasOwnerFlag({ origin, passedOn: false })).toBe(false);
  });

  it("preserves owner authority for non-email ingress turns that only deliver to email (P2-1 probes)", () => {
    const cfg = {
      commands: {
        ownerAllowFrom: ["telegram:555000123"],
      },
      tools: {
        elevated: {
          enabled: true,
          allowFrom: { webchat: ["*"] },
        },
      },
    } as unknown as PlayerOneConfig;

    // Probe A (sentry-runner.ts): scheduled owner cron job whose delivery target is email.
    const cronDeliverToEmailCtx = {
      Provider: "cron-event",
      TrustedRunAuthority: "owner" as const,
      OriginatingChannel: "email",
      OriginatingTo: "owner@example.com",
      From: "owner@example.com",
      To: "owner@example.com",
      SessionKey: "agent:main:main",
    } as MsgContext;
    const cronAuth = resolveCommandAuthorization({
      ctx: cronDeliverToEmailCtx,
      cfg,
      commandAuthorized: false,
    });
    expect(cronAuth.senderIsOwner).toBe(true);
    expect(cronAuth.ownerAuthoritySource).toBe("trusted_run");

    // Probe B (chat.send deliver:true): operator's own webchat/CLI turn into an email-scoped chat.
    const webchatDeliverToEmailCtx = {
      Provider: "webchat",
      Surface: "webchat",
      OriginatingChannel: "email",
      OriginatingTo: "owner@example.com",
      ExplicitDeliverRoute: true,
      GatewayClientScopes: ["operator.admin"],
      From: "webchat:operator",
      To: "owner@example.com",
      ChatType: "direct",
      CommandAuthorized: true,
      SessionKey: "agent:main:email:assistant:direct:owner@example.com",
    } as MsgContext;
    const webchatAuth = resolveCommandAuthorization({
      ctx: webchatDeliverToEmailCtx,
      cfg,
      commandAuthorized: true,
    });
    expect(webchatAuth.senderIsOwner).toBe(true);
    expect(webchatAuth.ownerAuthoritySource).toBe("connection");
    expect(webchatAuth.isAuthorizedSender).toBe(true);

    // Elevated exec is also keyed on ingress, not OriginatingChannel.
    const elevated = resolveElevatedPermissions({
      cfg,
      agentId: "main",
      ctx: webchatDeliverToEmailCtx,
      provider: "webchat",
    });
    expect(elevated.allowed).toBe(true);
  });

  it("resolveElevatedPermissions refuses email even when tools.elevated.allowFrom.email allows the sender", () => {
    const cfg = {
      tools: {
        elevated: {
          enabled: true,
          allowFrom: { email: ["*", "owner@example.com"] },
        },
      },
    } as unknown as PlayerOneConfig;

    const ctx = {
      Provider: "email",
      Surface: "email",
      OriginatingChannel: "email",
      From: "owner@example.com",
      SenderId: "owner@example.com",
    } as MsgContext;

    const result = resolveElevatedPermissions({ cfg, agentId: "main", ctx, provider: "email" });
    expect(result.allowed).toBe(false);
    expect(result.failures).toContainEqual({ gate: "provider", key: "email.never_owner" });
  });

  it("refuses /approve over email even when the sender matches the operator contact card", async () => {
    setupTempDb();
    const cfg = {
      commands: { ownerAllowFrom: ["email:owner@example.com"] },
    } as unknown as PlayerOneConfig;

    const result = await handleApproveCommand(
      {
        cfg,
        ctx: {
          Provider: "email",
          Surface: "email",
          OriginatingChannel: "email",
          AccountId: "assistant",
          SenderId: "owner@example.com",
        } as MsgContext,
        command: {
          channel: "email",
          senderId: "owner@example.com",
          senderIsOwner: false,
          ownerAuthoritySource: "none",
          isAuthorizedSender: true,
          commandBodyNormalized: "/approve req-1 allow-once",
        },
      } as never,
      true,
    );

    expect(result).toEqual({
      shouldContinue: false,
      reply: { text: NOT_OPERATOR_REPLY },
    });
  });

  it("operator contact card & exec-approval gates refuse email while keeping telegram working", () => {
    setupTempDb();
    const cfg = {
      commands: { ownerAllowFrom: ["email:owner@example.com", "telegram:555000123"] },
    } as unknown as PlayerOneConfig;
    const readConfig = () => ({
      channels: {
        email: [{ address: "owner@example.com", account: "assistant" }],
        telegram: [{ chat_id: "555000123", account: "main" }],
      },
      routing: {},
    });

    expect(
      isOperatorChannelConfigSender({
        channel: "email",
        accountId: "assistant",
        senderId: "owner@example.com",
        readConfig,
      }),
    ).toBe(false);
    expect(
      isChannelOwnerByIdentity({
        cfg,
        channel: "email",
        accountId: "assistant",
        senderId: "owner@example.com",
        isGroup: false,
      }),
    ).toBe(false);
    expect(
      isExecApprovalChatOperatorSender({
        cfg,
        channel: "email",
        accountId: "assistant",
        senderId: "owner@example.com",
        isGroup: false,
        readConfig,
      }),
    ).toBe(false);
    expect(
      isConfiguredOperatorChannelTarget({
        channel: "email",
        accountId: "assistant",
        conversationId: "owner@example.com",
      }),
    ).toBe(false);

    // Control: Telegram still passes.
    expect(
      isOperatorChannelConfigSender({
        channel: "telegram",
        accountId: "main",
        senderId: "555000123",
        readConfig,
      }),
    ).toBe(true);
    expect(
      isConfiguredOperatorChannelTarget({
        channel: "telegram",
        accountId: "main",
        conversationId: "555000123",
      }),
    ).toBe(true);
  });

  it("omits email deliveries from open operator questions and refuses answerOperatorRequestFromConversation for email", async () => {
    setupTempDb();
    const asked = await askOperator({
      question: "Ship release?",
      options: ["Yes", "No"],
      source: { kind: "agent", agentId: "main" },
      channels: ["email", "telegram"],
    });

    const emailSessionKey = "agent:main:email:assistant:direct:owner@example.com";
    const tgSessionKey = "agent:main:telegram:main:direct:555000123";
    recordOperatorRequestDelivery({
      requestId: asked.requestId,
      channel: "email",
      accountId: "assistant",
      conversationId: "owner@example.com",
      messageId: "msg-email-1",
      sessionKey: emailSessionKey,
    });
    recordOperatorRequestDelivery({
      requestId: asked.requestId,
      channel: "telegram",
      accountId: "main",
      conversationId: "555000123",
      messageId: "msg-tg-1",
      sessionKey: tgSessionKey,
    });

    expect(listOpenOperatorQuestionsDeliveredTo(emailSessionKey)).toEqual([]);
    const emailAnswer = await answerOperatorRequestFromConversation({
      requestId: asked.requestId,
      answer: "Yes",
      sessionKey: emailSessionKey,
    });
    expect(emailAnswer).toEqual({
      ok: false,
      sourceHandled: false,
      error: "email_not_operator_channel",
    });

    // Control: Telegram delivery still lists and answers the question.
    expect(listOpenOperatorQuestionsDeliveredTo(tgSessionKey).map((r) => r.id)).toEqual([asked.requestId]);
    const tgAnswer = await answerOperatorRequestFromConversation({
      requestId: asked.requestId,
      answer: "Yes",
      sessionKey: tgSessionKey,
    });
    expect(tgAnswer.ok).toBe(true);
  });
});
