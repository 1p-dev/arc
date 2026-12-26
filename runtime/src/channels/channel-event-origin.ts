/**
 * Whose event a channel reports (a reaction, a button, a pin, a join): the origin its system event is stamped with.
 *
 * The one owner of this decision for every channel extension, which reaches it through `plugin-sdk/command-auth`. It is
 * `operator` only for the operator's own id in a chat known to be direct. An owner who acts in a group is a member of
 * that group, and a chat whose type is not known, or a check that fails, is never the operator's.
 */

import { resolveCommandAuthorization } from "../auto-reply/command-auth.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { ChatType } from "./chat-type.js";

export type ChannelEventOrigin = "operator" | "contact" | "direct" | "group";

export type ChannelOwnerSenderParams = {
  cfg?: PlayerOneConfig;
  /** The channel's id. */
  channel: string;
  accountId?: string;
  senderId?: string;
  /** The sender's address, when it is not `<channel>:<senderId>`. */
  from?: string;
  senderE164?: string;
};

export type ChannelEventOriginParams = ChannelOwnerSenderParams & {
  /** Left out when the channel cannot tell. */
  chatType?: ChatType;
  sessionKey: string;
};

/** Whether the sender of a direct chat is the operator, by their own id on the channel; false when it cannot be told. */
export function isChannelOwnerSender(params: ChannelOwnerSenderParams): boolean {
  const senderId = params.senderId?.trim();
  if (!senderId || !params.cfg) {
    return false;
  }
  try {
    const auth = resolveCommandAuthorization({
      ctx: {
        Provider: params.channel,
        Surface: params.channel,
        OriginatingChannel: params.channel,
        AccountId: params.accountId,
        ChatType: "direct",
        From: params.from ?? `${params.channel}:${senderId}`,
        SenderId: senderId,
        ...(params.senderE164 ? { SenderE164: params.senderE164 } : {}),
      },
      cfg: params.cfg,
      commandAuthorized: true,
    });
    return auth.senderIsOwner && auth.ownerAuthoritySource !== "none";
  } catch {
    return false;
  }
}

/** The origin of an event a channel reports into `sessionKey`. */
export function resolveChannelEventOrigin(params: ChannelEventOriginParams): ChannelEventOrigin {
  if (params.chatType === "group" || params.chatType === "channel") {
    return "group";
  }
  const isDirect = params.chatType === "direct";
  if (isDirect && isChannelOwnerSender(params)) {
    return "operator";
  }
  const tokens = new Set(params.sessionKey.trim().toLowerCase().split(":").filter(Boolean));
  if (tokens.has("group") || tokens.has("channel")) {
    return "group";
  }
  return isDirect && (tokens.has("direct") || tokens.has("dm")) ? "direct" : "contact";
}
