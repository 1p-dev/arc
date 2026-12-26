/**
 * WHO MAY ACT ON A CODING HARNESS'S SESSION WITH /acp. One rule for every action that names a session (cancel, steer,
 * close, status, set-mode, set, cwd, permissions, timeout, model, reset-options), in two halves at the two places every
 * such action passes through:
 *
 * - `acpSessionActionScopeBlock`, asked by `commands-acp.ts` before any action runs: operator.admin on every channel,
 *   with client scopes counted only on the internal channel (`command-gates.ts`, `requireGatewayClientScope`). A
 *   contact `commands.allowFrom` lets send commands, and the operator on a messaging channel, are refused: a harness
 *   runs on the host with full access to its folder, and these actions change its permissions, approval policy,
 *   folder and model, or bring its runtime up (`manager.core.ts`, `ensureRuntimeHandle`, which runs none of
 *   `start.ts`'s guards) (Frank, 23 Nov 2026, for steer; T-591419145405 for the rest).
 * - `acpSessionTargetRefusal`, asked by `targets.ts` for every session an action resolves: the check a message to a
 *   harness meets at the send (`agents/harness-permissions/drive.ts`, `harnessTargetRefusal`), on the sending turn's
 *   origin, read as `dispatch-acp.ts` reads a message's. A session that is no harness is left to the other checks.
 *
 * `/stop` and the abort words (`abort.ts`, `commands-session-abort.ts`) cancel a harness's running turn, so on a harness's
 * session they meet the target half (`acpSessionStopRefusal`): the inside rule, as a message to the harness does. They
 * do not meet the admin half: stopping a harness is less than driving it, and the operator's own direct message on a
 * channel may drive one under the inside rule (A-1125-10, after #208). A contact, a group chat and every other outside
 * sender are still refused. An allowed sender's stop on any other session is left as it was (T-9d01c3c8537d). The
 * gateway's own stop doors (`chat.abort`, and `chat.send` with a stop word, in `gateway/server-methods/chat.ts`) have no
 * turn to read an origin from, so they ask the connection (`acpSessionStopAdminRefusal`): operator.admin, or one of
 * this installation's apps that acts as the owner (`apps/permissions/access.ts`, `appActsAsOwner`), which the inside
 * rule already lets drive the harness (Frank, 24 Nov 2026, 23:02-23:03; review of #219).
 */

import { harnessTargetRefusal, isHarnessSession } from "../../../agents/harness-permissions/index.js";
import { appMessageIsOutside, isOwnerAppProvenance } from "../../../apps/permissions/index.js";
import { normalizeChatType } from "../../../channels/chat-type.js";
import { arrivedWithoutOperatorAuthority } from "../../../channels/operator/inbound-authority.js";
import { logVerbose } from "../../../globals.js";
import { isChannelOperatorIdentity, isGroupOperatorContext } from "../../../infra/exec-approval-chat-approver.js";
import { redactIdentifier } from "../../../logging/redact-identifier.js";
import { isInternalMessageChannel } from "../../../utils/message-channel.js";
import { requireGatewayClientScope } from "../command-gates.js";
import type { CommandHandlerResult, HandleCommandsParams } from "../commands-types.js";
import { readMessageTurnOrigin } from "../message-turn-origin.js";
import type { AcpAction } from "./shared.js";

/** The actions that act on a session, and so on a harness when the session is one. */
export const ACP_SESSION_ACTIONS: ReadonlySet<AcpAction> = new Set<AcpAction>([
  "cancel",
  "steer",
  "close",
  "status",
  "set-mode",
  "set",
  "cwd",
  "permissions",
  "timeout",
  "model",
  "reset-options",
]);

/** Diagnostic and setup actions available only to the operator on the dashboard or in their own direct message chat. */
export const ACP_DIAGNOSTIC_ACTIONS: ReadonlySet<AcpAction> = new Set<AcpAction>(["sessions", "doctor", "install"]);

/**
 * What the gate reads of a command: the command layer's params, or the same fields the fast abort builds from its
 * message (`abort.ts`, `tryFastAbortFromMessage`).
 */
export type AcpSessionGateParams = {
  cfg: HandleCommandsParams["cfg"];
  sessionKey: string;
  ctx: Pick<
    HandleCommandsParams["ctx"],
    "GatewayClientScopes" | "InputProvenance" | "OriginatingChannel" | "Surface" | "Provider"
  >;
  command: Pick<HandleCommandsParams["command"], "channel" | "senderIsOwner" | "ownerAuthoritySource">;
};

/** How to fix a refusal, said first in it so a sender on any other channel knows where to go. */
const ACP_SESSION_FIX =
  "/acp session commands work from the dashboard: open it, sign in as the operator and send the command there.";

/** The refusal for a sender without operator.admin, or null when the action may go on to resolve its session. */
export function acpSessionActionScopeBlock(
  params: AcpSessionGateParams,
  action: AcpAction,
): CommandHandlerResult | null {
  return requireGatewayClientScope(params, {
    label: `/acp ${action}`,
    allowedScopes: ["operator.admin"],
    missingText: `${ACP_SESSION_FIX} /acp ${action} acts on a coding harness, so it requires operator.admin, which no messaging channel carries.`,
  });
}

const ACP_DIAGNOSTIC_REFUSAL =
  "/acp sessions, doctor, and install are available only to the operator from the dashboard or their own direct message chat.";

function normalizeConversationId(channel: string, raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) {
    return undefined;
  }
  const prefix = `${channel.trim().toLowerCase()}:`;
  return value.toLowerCase().startsWith(prefix) ? value.slice(prefix.length).trim() || undefined : value;
}

function isDirectChannelChat(params: HandleCommandsParams): boolean {
  if (params.isGroup === true) {
    return false;
  }
  const chatType = normalizeChatType(params.ctx.ChatType);
  if (chatType && chatType !== "direct") {
    return false;
  }
  const channel = params.command.channel;
  const conversationId =
    normalizeConversationId(channel, params.ctx.OriginatingTo) ??
    normalizeConversationId(channel, params.ctx.To) ??
    normalizeConversationId(channel, params.ctx.From);
  return !isGroupOperatorContext({
    channel,
    conversationId,
    sessionKey: params.sessionKey,
    isGroup: params.isGroup,
  });
}

/**
 * Allows `/acp sessions`, `/acp doctor`, and `/acp install` for the operator on the dashboard (including owner apps)
 * and in the operator's own direct message chat on a channel; refuses non-owners and group or channel chats.
 */
export function acpDiagnosticActionBlock(params: HandleCommandsParams, action: AcpAction): CommandHandlerResult | null {
  const reject = (): CommandHandlerResult => {
    logVerbose(
      `Ignoring /acp ${action} from non-operator or non-direct chat: ${redactIdentifier(params.command.senderId)}`,
    );
    return {
      shouldContinue: false,
      reply: { text: ACP_DIAGNOSTIC_REFUSAL },
    };
  };

  if (
    appMessageIsOutside(params.ctx) ||
    params.ctx.SenderIsSoftware === true ||
    params.ctx.SenderIdentityUnverified === true ||
    arrivedWithoutOperatorAuthority({ provider: params.ctx.Provider, surface: params.ctx.Surface }) ||
    (params.ctx.InputProvenance !== undefined && params.ctx.InputProvenance.kind !== "external_user")
  ) {
    return reject();
  }

  if (isInternalMessageChannel(params.command.channel)) {
    if (params.command.senderIsOwner === true || isOwnerAppProvenance(params.ctx.InputProvenance)) {
      return null;
    }
    return reject();
  }

  if (!isDirectChannelChat(params)) {
    return reject();
  }

  const isOperator = isChannelOperatorIdentity({
    channel: params.command.channel,
    provider: params.ctx.Provider,
    surface: params.ctx.Surface,
    accountId: params.ctx.AccountId,
    senderId: params.ctx.SenderId ?? params.command.senderId,
    senderIsOwner: params.command.senderIsOwner,
    senderIdentityUnverified: false,
    isGroup: false,
  });
  return isOperator ? null : reject();
}

/** Why the turn that sent this command may not act on the session it names, or undefined when it may. */
export async function acpSessionTargetRefusal(
  params: AcpSessionGateParams,
  targetSessionKey: string,
): Promise<string | undefined> {
  // The same turn the delivering door reads (`dispatch-acp.ts`), from the same build of its input.
  const origin = readMessageTurnOrigin({ sessionKey: params.sessionKey, ctx: params.ctx, sender: params.command });
  return await harnessTargetRefusal({
    cfg: params.cfg,
    targetSessionKey,
    // Whether the sending session is sandboxed is read inside, from its key.
    sender: { sessionKey: params.sessionKey, sandboxed: false, origin },
  });
}

/** How to stop a harness's turn when a stop here is refused, said first in the refusal. */
const ACP_STOP_FIX =
  "To stop a coding harness's turn, open its chat on the dashboard, signed in as the operator, and press Stop or send /stop there.";

/** The refusal for a gateway stop on a harness from a connection that is not the operator's. */
const ACP_STOP_ADMIN_REFUSAL = `${ACP_STOP_FIX} Stopping a coding harness here requires operator.admin, or an app the operator opened, so the harness is still running.`;

/**
 * For the gateway's stop doors: why the stop may not cancel the turn on `targetSessionKey`, or undefined when the
 * connection is the operator's or the session is no harness. `connectionIsOperator` is read by `chat.ts`
 * (`connectionStopsAsOperator`): the connection holds operator.admin, or is an app that acts as the owner.
 */
export function acpSessionStopAdminRefusal(
  cfg: AcpSessionGateParams["cfg"],
  targetSessionKey: string,
  connectionIsOperator: boolean,
): string | undefined {
  if (connectionIsOperator || !isHarnessSession(cfg, targetSessionKey)) {
    return undefined;
  }
  return ACP_STOP_ADMIN_REFUSAL;
}

/**
 * Why this sender's stop may not cancel the turn on `targetSessionKey`, or undefined when it may or the session is no
 * harness. The target half above, the inside rule a message to the harness meets; a check that cannot answer refuses.
 */
export async function acpSessionStopRefusal(
  params: AcpSessionGateParams,
  targetSessionKey: string,
): Promise<string | undefined> {
  if (!isHarnessSession(params.cfg, targetSessionKey)) {
    return undefined;
  }
  try {
    const refused = await acpSessionTargetRefusal(params, targetSessionKey);
    return refused ? `${ACP_STOP_FIX} ${refused}` : undefined;
  } catch {
    return `${ACP_STOP_FIX} Could not check who may stop ${targetSessionKey}, so it is still running.`;
  }
}
