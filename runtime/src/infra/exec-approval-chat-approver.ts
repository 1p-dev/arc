/**
 * Who may press an approval button in a channel chat: the operator's identity
 * on that channel (infra/exec-approval-chat.ts).
 *
 * Two sources, either enough:
 * - the operator's own entry for that channel on their primary contact card
 *   (via `readOperatorChannelConfig`, the address `operator_ask` reaches them
 *   at: a Telegram `chat_id`, a Discord or Slack `user_id`), for the same
 *   account or none;
 * - the owner verdict the channel's commands already use, by identity alone
 *   (`resolveCommandAuthorization`): `commands.ownerAllowFrom`, or the paired
 *   owner the channel's allow list names.
 *
 * Kept apart from exec-approval-chat.ts so the exec path that asks "would
 * this be presented?" does not load the command stack.
 */

import { resolveCommandAuthorization } from "../auto-reply/command-auth.js";
import type { MsgContext } from "../auto-reply/templating.js";
import { readOperatorChannelConfig } from "../channels/operator/store.js";
import type { PlayerOneConfig } from "../config/types.player-one.js";

const OPERATOR_ADDRESS_FIELDS = ["chat_id", "user_id", "to", "jid", "phone", "address"] as const;

function normalizeId(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** The sender is the operator's own address for this channel in the operator channel config. */
export function isOperatorChannelConfigSender(params: {
  channel: string;
  accountId?: string;
  senderId: string;
  readConfig?: typeof readOperatorChannelConfig;
}): boolean {
  // Inbound email never counts as the operator (D-1211): verified email rows on
  // the operator card receive outbound alerts only, never approve actions.
  if (params.channel.trim().toLowerCase() === "email") {
    return false;
  }
  let document: ReturnType<typeof readOperatorChannelConfig>;
  try {
    document = (params.readConfig ?? readOperatorChannelConfig)();
  } catch {
    return false;
  }
  const raw = (document.channels as Record<string, unknown> | undefined)?.[params.channel];
  const targets = (Array.isArray(raw) ? raw : raw ? [raw] : []).filter(
    (target): target is Record<string, unknown> => Boolean(target) && typeof target === "object",
  );
  const account = params.accountId ?? "default";
  return targets.some((target) => {
    const targetAccount = normalizeId(target.account) ?? normalizeId(target.accountId);
    if (targetAccount && targetAccount !== account) {
      return false;
    }
    return OPERATOR_ADDRESS_FIELDS.some((field) => normalizeId(target[field]) === params.senderId);
  });
}

/** The sender is the channel's owner by identity, as its commands judge it. */
export function isChannelOwnerByIdentity(params: {
  cfg: PlayerOneConfig;
  channel: string;
  accountId?: string;
  senderId: string;
  isGroup: boolean;
}): boolean {
  if (params.channel.trim().toLowerCase() === "email") {
    return false;
  }
  try {
    const ctx = {
      Provider: params.channel,
      Surface: params.channel,
      AccountId: params.accountId,
      SenderId: params.senderId,
      ChatType: params.isGroup ? "group" : "direct",
    } as MsgContext;
    return resolveCommandAuthorization({ ctx, cfg: params.cfg, commandAuthorized: true }).senderIsOwner;
  } catch {
    return false;
  }
}

export function isExecApprovalChatOperatorSender(params: {
  cfg: PlayerOneConfig;
  channel: string;
  accountId?: string;
  senderId: string;
  isGroup: boolean;
  readConfig?: typeof readOperatorChannelConfig;
}): boolean {
  return isChannelOperatorIdentity({
    cfg: params.cfg,
    channel: params.channel,
    accountId: params.accountId,
    senderId: params.senderId,
    isGroup: params.isGroup,
    readConfig: params.readConfig,
  });
}

/**
 * The one owner-identity check shared by `/approve` (#1059), channel approval
 * buttons, `operator_answer`, and operator-question channel replies/buttons
 * (T-1207).
 *
 * Returns true only when the sender is the operator by identity:
 * - never inbound email (D-1211), decided from ingress (`provider`/`surface`)
 *   when present rather than `OriginatingChannel`;
 * - never an unverified sender (`senderIdentityUnverified === true`);
 * - never a group's own conversation ID masquerading as `senderId` in a group;
 * - otherwise `senderIsOwner === true`, or a `senderId` matching the operator's
 *   contact-card channel address or channel owner identity (`commands.ownerAllowFrom`
 *   / paired owner).
 */
export function isChannelOperatorIdentity(params: {
  channel: string;
  provider?: string;
  surface?: string;
  accountId?: string;
  senderId?: string;
  senderIsOwner?: boolean;
  senderIdentityUnverified?: boolean;
  isGroup?: boolean;
  conversationId?: string;
  cfg?: PlayerOneConfig;
  readConfig?: typeof readOperatorChannelConfig;
}): boolean {
  const provider = params.provider?.trim().toLowerCase();
  const surface = params.surface?.trim().toLowerCase();
  const channel = params.channel.trim().toLowerCase();
  if (provider === "email" || surface === "email" || (!provider && !surface && channel === "email")) {
    return false;
  }
  if (params.senderIdentityUnverified === true) {
    return false;
  }
  if (params.senderIsOwner === true) {
    return true;
  }
  const senderId = params.senderId?.trim();
  if (!senderId || !channel) {
    return false;
  }
  const groupConversationId = params.isGroup === true ? params.conversationId?.trim() : undefined;
  if (groupConversationId && senderId === groupConversationId) {
    return false;
  }
  if (
    isOperatorChannelConfigSender({
      channel: params.channel,
      accountId: params.accountId,
      senderId,
      readConfig: params.readConfig,
    })
  ) {
    return true;
  }
  if (params.cfg) {
    return isChannelOwnerByIdentity({
      cfg: params.cfg,
      channel: params.channel,
      accountId: params.accountId,
      senderId,
      isGroup: params.isGroup === true,
    });
  }
  return false;
}
