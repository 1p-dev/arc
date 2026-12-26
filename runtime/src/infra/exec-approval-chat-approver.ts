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
import { arrivedWithoutOperatorAuthority, channelCanAnswerAsOperator } from "../channels/operator/inbound-authority.js";
import { readOperatorChannelConfig } from "../channels/operator/store.js";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import { deriveSessionChatType } from "../sessions/session-key-utils.js";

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
  readConfig?: () => { channels?: unknown };
}): boolean {
  // Inbound email and IRC never count as the operator (D-1211): their rows on
  // the operator card receive outbound alerts only, never approve actions.
  if (!channelCanAnswerAsOperator(params.channel)) {
    return false;
  }
  let document: { channels?: unknown };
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
  if (!channelCanAnswerAsOperator(params.channel)) {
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
  readConfig?: () => { channels?: unknown };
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
 * Best-effort group/shared-conversation shape check for channels whose group IDs
 * have a distinct format, used as defence-in-depth alongside `event.isGroup` so
 * a group chat cannot bypass sender-identity verification if `isGroup` is omitted.
 */
export function isGroupChannelConversation(channel: string, conversationId: string | undefined): boolean {
  const id = conversationId?.trim();
  if (!id) {
    return false;
  }
  const ch = channel.trim().toLowerCase();
  if (ch === "telegram") {
    return id.startsWith("-");
  }
  if (ch === "slack") {
    return /^[CG][A-Z0-9]+$/i.test(id);
  }
  if (ch === "discord") {
    return id.toLowerCase().startsWith("channel:");
  }
  if (ch === "whatsapp") {
    return id.toLowerCase().endsWith("@g.us");
  }
  return false;
}

/**
 * True when an inbound event or session is a group/channel conversation:
 * from the event's `isGroup` flag, from `deriveSessionChatType(sessionKey)`
 * (covering Google Chat spaces, Twitch, Zalo, and any channel whose inbound
 * omits `GroupSubject`/`GroupChannel`), or from known group-id shapes.
 */
export function isGroupOperatorContext(params: {
  channel: string;
  conversationId?: string;
  sessionKey?: string;
  isGroup?: boolean;
}): boolean {
  if (params.isGroup === true) {
    return true;
  }
  const chatType = deriveSessionChatType(params.sessionKey);
  if (chatType === "group" || chatType === "channel") {
    return true;
  }
  return isGroupChannelConversation(params.channel, params.conversationId);
}

/**
 * The one owner-identity check shared by `/approve` (#1059), channel approval
 * buttons, `operator_answer`, and operator-question channel replies/buttons
 * (T-1207).
 *
 * Returns true only when the sender is the operator by identity:
 * - never inbound email or IRC (D-1211), decided from ingress (`provider`/`surface`)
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
  readConfig?: () => { channels?: unknown };
}): boolean {
  const provider = params.provider?.trim().toLowerCase();
  const surface = params.surface?.trim().toLowerCase();
  const channel = params.channel.trim().toLowerCase();
  if (
    arrivedWithoutOperatorAuthority({ provider, surface }) ||
    (!provider && !surface && channel && !channelCanAnswerAsOperator(channel))
  ) {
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
