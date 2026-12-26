import type { PlayerOneConfig } from "../config/config.js";
import { resolveBoundDeliveryDestination } from "../infra/outbound/delivery-binding.js";
import { type DeliveryContext, normalizeDeliveryContext } from "../utils/delivery-context.js";
import { isDeliverableMessageChannel, isInternalMessageChannel } from "../utils/message-channel.js";

export type AnnounceRoute = { deliver: boolean; channel?: string; accountId?: string; to?: string; threadId?: string };

/**
 * Where the answer to a helper's result goes, for the queued and the direct announce alike: out on the channel the
 * requesting chat is on, or on the one a `delivery` binding pins it to. An answer for any other chat, a web chat
 * among them, stays in the chat.
 */
export function resolveAnnounceRoute(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  requesterIsSubagent: boolean;
  origin?: DeliveryContext;
  /** A completion message goes out only to a channel and recipient the announce itself names. */
  requireRecipient?: boolean;
}): AnnounceRoute {
  const origin = normalizeDeliveryContext(params.origin);
  const channel = origin?.channel;
  if (params.requesterIsSubagent) {
    return { deliver: false };
  }
  if (params.requireRecipient && !(channel && isDeliverableMessageChannel(channel) && origin?.to)) {
    return { deliver: false };
  }
  if (origin && channel && !isInternalMessageChannel(channel)) {
    const threadId = origin.threadId != null ? String(origin.threadId) : undefined;
    return { deliver: true, channel, accountId: origin.accountId, to: origin.to, threadId };
  }
  // The gateway takes a binding whole, so nothing of the web chat's own origin goes with it.
  return { deliver: resolveBoundDeliveryDestination(params) !== undefined };
}
