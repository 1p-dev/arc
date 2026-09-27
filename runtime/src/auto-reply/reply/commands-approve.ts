import {
  isTelegramExecApprovalApprover,
  isTelegramExecApprovalClientEnabled,
} from "../../../extensions/telegram/api.js";
import { callGateway } from "../../gateway/call.js";
import { logVerbose } from "../../globals.js";
import { resolveChannelExecApprovalsEnabled } from "../../infra/exec-approval-chat.js";
import { EXEC_APPROVAL_ALWAYS_NOT_KEPT_MESSAGE } from "../../infra/exec-approval-reply.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../../utils/message-channel.js";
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

  if (!parsed.ok) {
    return { shouldContinue: false, reply: { text: parsed.error } };
  }

  // With no explicit `execApprovals` for the account, the operator answers
  // from their own chat (infra/exec-approval-chat.ts), so the owner may type
  // /approve there too; an explicit block keeps its own approver list.
  const telegramDefault =
    params.command.channel === "telegram" &&
    resolveChannelExecApprovalsEnabled(params.cfg, "telegram", params.ctx.AccountId) === undefined;
  if (telegramDefault && !params.command.senderIsOwner) {
    return {
      shouldContinue: false,
      reply: { text: "❌ You are not authorized to approve exec requests on Telegram." },
    };
  }
  if (params.command.channel === "telegram" && !telegramDefault) {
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
  try {
    await callGateway({
      method: "exec.approval.resolve",
      params: { id: parsed.id, decision: parsed.decision },
      clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
      clientDisplayName: `Chat approval (${resolvedBy})`,
      mode: GATEWAY_CLIENT_MODES.BACKEND,
    });
  } catch (err) {
    // Always where it would not be kept is refused and the approval stays
    // open: say that, and how to answer, rather than "failed".
    if (err instanceof Error && err.message.includes(EXEC_APPROVAL_ALWAYS_NOT_KEPT_MESSAGE)) {
      return { shouldContinue: false, reply: { text: `⚠️ ${EXEC_APPROVAL_ALWAYS_NOT_KEPT_MESSAGE}` } };
    }
    return {
      shouldContinue: false,
      reply: {
        text: `❌ Failed to submit approval: ${String(err)}`,
      },
    };
  }

  return {
    shouldContinue: false,
    reply: { text: DECISION_REPLIES[parsed.decision] },
  };
};
