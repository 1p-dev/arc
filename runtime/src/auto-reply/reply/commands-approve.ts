import {
  isTelegramExecApprovalApprover,
  isTelegramExecApprovalClientEnabled,
} from "../../../extensions/telegram/api.js";
import { callGateway } from "../../gateway/call.js";
import { grantDirectOperatorApproval } from "../../gateway/server-methods/operator-exec-approval.js";
import { logVerbose } from "../../globals.js";
import { isChannelOperatorIdentity } from "../../infra/exec-approval-chat-approver.js";
import { resolveChannelExecApprovalsEnabled } from "../../infra/exec-approval-chat.js";
import {
  EXEC_APPROVAL_ALWAYS_NOT_KEPT_MESSAGE,
  EXEC_APPROVAL_APP_CANNOT_APPROVE_MESSAGE,
} from "../../infra/exec-approval-reply.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES, isInternalMessageChannel } from "../../utils/message-channel.js";
import { requireGatewayClientScopeForInternalChannel } from "./command-gates.js";
import type { CommandHandler } from "./commands-types.js";

const COMMAND_REGEX = /^\/approve(?:\s|$)/i;
const FOREIGN_COMMAND_MENTION_REGEX = /^\/approve@([^\s]+)(?:\s|$)/i;

// Once, Always and No are the answers the card and the buttons give; the older
// spellings keep working for anybody who learnt them.
const DECISION_ALIASES: Record<string, "allow-once" | "allow-always" | "deny"> = {
  once: "allow-once",
  allow: "allow-once",
  "allow-once": "allow-once",
  allowonce: "allow-once",
  always: "allow-always",
  "allow-always": "allow-always",
  allowalways: "allow-always",
  no: "deny",
  deny: "deny",
  reject: "deny",
  block: "deny",
};

const USAGE = "Usage: /approve <id> once|always|no";

/**
 * What each answer did, in the words the card uses. Always is the program, with
 * any arguments, for good; No is "not this time", and blocking a program for
 * good is done on the agent's Permissions tab.
 */
const DECISION_REPLIES: Record<"allow-once" | "allow-always" | "deny", string> = {
  "allow-once": "✅ Once: it runs this time only.",
  "allow-always": "✅ Always: the agent can use that program from now on, with any arguments.",
  deny: "✅ No: not this time.",
};

type ParsedApproveCommand =
  | { ok: true; id: string; decision: "allow-once" | "allow-always" | "deny" }
  | { ok: false; error: string };

function parseApproveCommand(raw: string): ParsedApproveCommand | null {
  const trimmed = raw.trim();
  if (FOREIGN_COMMAND_MENTION_REGEX.test(trimmed)) {
    return { ok: false, error: "❌ This /approve command targets a different Telegram bot." };
  }
  const commandMatch = trimmed.match(COMMAND_REGEX);
  if (!commandMatch) {
    return null;
  }
  const rest = trimmed.slice(commandMatch[0].length).trim();
  if (!rest) {
    return { ok: false, error: USAGE };
  }
  const tokens = rest.split(/\s+/).filter(Boolean);
  if (tokens.length < 2) {
    return { ok: false, error: USAGE };
  }

  const first = tokens[0].toLowerCase();
  const second = tokens[1].toLowerCase();

  if (DECISION_ALIASES[first]) {
    return {
      ok: true,
      decision: DECISION_ALIASES[first],
      id: tokens.slice(1).join(" ").trim(),
    };
  }
  if (DECISION_ALIASES[second]) {
    return {
      ok: true,
      decision: DECISION_ALIASES[second],
      id: tokens[0],
    };
  }
  return { ok: false, error: USAGE };
}

/** One line for every sender who is not the operator, whether or not the id names a card. */
export const NOT_OPERATOR_REPLY = "❌ Only the operator can answer approval cards. Answer it in the app.";

/**
 * The operator on this channel: the owner verdict `command-auth.ts` gave this
 * message (`commands.ownerAllowFrom`, or the app's own session authority), or
 * the operator's own address for the channel on their contact card. The same
 * two sources the channel's approval buttons accept
 * (`isExecApprovalChatOperatorSender`). A sender whose identity the channel
 * could not verify matches neither.
 */
function isApprovalOperator(params: Parameters<CommandHandler>[0]): boolean {
  return isChannelOperatorIdentity({
    channel: params.command.channel,
    provider: params.ctx.Provider,
    surface: params.ctx.Surface,
    accountId: params.ctx.AccountId,
    senderId: params.ctx.SenderId,
    senderIsOwner: params.command.senderIsOwner,
    senderIdentityUnverified: params.ctx.SenderIdentityUnverified === true,
  });
}

function buildResolvedByLabel(params: Parameters<CommandHandler>[0]): string {
  const channel = params.command.channel;
  const sender = params.command.senderId ?? "unknown";
  return `${channel}:${sender}`;
}

export const handleApproveCommand: CommandHandler = async (params, allowTextCommands) => {
  if (!allowTextCommands) {
    return null;
  }
  const normalized = params.command.commandBodyNormalized;
  const parsed = parseApproveCommand(normalized);
  if (!parsed) {
    return null;
  }
  if (!params.command.isAuthorizedSender) {
    logVerbose(`Ignoring /approve from unauthorized sender: ${params.command.senderId || "<unknown>"}`);
    return { shouldContinue: false };
  }

  // Answering an approval card is the operator's alone (T-1207). On a
  // messaging channel that means the operator by identity, by the rule the
  // channel's approval buttons already use; an explicit Telegram
  // `execApprovals` block keeps its own approver list, and the app's own
  // channel goes by the client's scopes below, as the web card does. This
  // comes before the usage check and any id lookup, so a contact learns
  // nothing about which cards exist.
  const telegramExplicit =
    params.command.channel === "telegram" &&
    resolveChannelExecApprovalsEnabled(params.cfg, "telegram", params.ctx.AccountId) !== undefined;
  if (!isInternalMessageChannel(params.command.channel) && !telegramExplicit && !isApprovalOperator(params)) {
    logVerbose(`Ignoring /approve from a sender who is not the operator: ${params.command.senderId || "<unknown>"}`);
    return { shouldContinue: false, reply: { text: NOT_OPERATOR_REPLY } };
  }

  if (!parsed.ok) {
    return { shouldContinue: false, reply: { text: parsed.error } };
  }

  if (telegramExplicit) {
    if (!isTelegramExecApprovalClientEnabled({ cfg: params.cfg, accountId: params.ctx.AccountId })) {
      return {
        shouldContinue: false,
        reply: { text: "❌ Telegram exec approvals are not enabled for this bot account." },
      };
    }
    if (
      !isTelegramExecApprovalApprover({
        cfg: params.cfg,
        accountId: params.ctx.AccountId,
        senderId: params.command.senderId,
      })
    ) {
      return {
        shouldContinue: false,
        reply: { text: "❌ You are not authorized to approve exec requests on Telegram." },
      };
    }
  }

  const missingScope = requireGatewayClientScopeForInternalChannel(params, {
    label: "/approve",
    allowedScopes: ["operator.approvals", "operator.admin"],
    missingText: "❌ /approve requires operator.approvals for gateway clients.",
  });
  if (missingScope) {
    return missingScope;
  }

  const resolvedBy = buildResolvedByLabel(params);
  const clientDisplayName = `Chat approval (${resolvedBy})`;
  const isDirectOperator = isInternalMessageChannel(params.command.channel)
    ? params.ctx.GatewayClientIsDirectOwnerOperator === true && !params.ctx.GatewayClientIsApp
    : isApprovalOperator(params);
  const revokeGrant =
    isDirectOperator && parsed.decision !== "deny"
      ? grantDirectOperatorApproval({ id: parsed.id, decision: parsed.decision, displayName: clientDisplayName })
      : undefined;
  try {
    await callGateway({
      method: "exec.approval.resolve",
      params: {
        id: parsed.id,
        decision: parsed.decision,
        ...(params.ctx.GatewayClientIsApp ? { viaApp: true } : {}),
      },
      clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
      clientDisplayName,
      mode: GATEWAY_CLIENT_MODES.BACKEND,
    });
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    // Always where it would not be kept is refused and the approval stays
    // open: say that, and how to answer, rather than "failed".
    if (errorMessage.includes(EXEC_APPROVAL_ALWAYS_NOT_KEPT_MESSAGE)) {
      return { shouldContinue: false, reply: { text: `⚠️ ${EXEC_APPROVAL_ALWAYS_NOT_KEPT_MESSAGE}` } };
    }
    if (errorMessage.includes(EXEC_APPROVAL_APP_CANNOT_APPROVE_MESSAGE)) {
      return { shouldContinue: false, reply: { text: EXEC_APPROVAL_APP_CANNOT_APPROVE_MESSAGE } };
    }
    return {
      shouldContinue: false,
      reply: {
        text: `❌ Failed to submit approval: ${String(err)}`,
      },
    };
  } finally {
    revokeGrant?.();
  }

  return {
    shouldContinue: false,
    reply: { text: DECISION_REPLIES[parsed.decision] },
  };
};
