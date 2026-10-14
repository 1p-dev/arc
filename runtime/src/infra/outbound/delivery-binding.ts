import { listDeliveryBindings } from "../../config/bindings.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  type DeliverableMessageChannel,
  isDeliverableMessageChannel,
  normalizeMessageChannel,
} from "../../utils/message-channel.js";

/**
 * A destination an operator pinned to one session through a `delivery` binding.
 *
 * This is the only durable answer to "where does this chat send?". The session's
 * own `lastChannel`/`lastTo` fields record whoever wrote most recently, which
 * cannot be trusted as authority: in a session more than one person could have
 * written to, replying to the last writer can deliver one sender's reply to
 * another (#437). A binding carries authority because only an explicit operator
 * config write can create it, and no delivery path ever writes config.
 */
export type BoundDeliveryDestination = {
  channel: DeliverableMessageChannel;
  to: string;
  accountId?: string;
  threadId?: string | number;
};

/**
 * Resolves the destination pinned to `sessionKey`, or undefined when there is no
 * binding, when several disagree, or when the binding names a channel that
 * cannot be delivered to. Every failure is undefined rather than a throw or a
 * guess, so the caller falls back to its existing behaviour.
 */
export function resolveBoundDeliveryDestination(params: {
  cfg: PlayerOneConfig;
  sessionKey?: string | null;
}): BoundDeliveryDestination | undefined {
  const sessionKey = (params.sessionKey ?? "").trim().toLowerCase();
  if (!sessionKey) {
    return undefined;
  }
  const matches = listDeliveryBindings(params.cfg).filter(
    (binding) => binding.sessionKey.trim().toLowerCase() === sessionKey,
  );
  // Two bindings for one session is a config mistake with no safe winner, and
  // picking one would be the kind of inference this type exists to avoid.
  if (matches.length !== 1) {
    return undefined;
  }
  const destination = matches[0]?.destination;
  const to = destination?.to?.trim();
  if (!destination || !to) {
    return undefined;
  }
  const channel = normalizeMessageChannel(destination.channel);
  if (!channel || !isDeliverableMessageChannel(channel)) {
    return undefined;
  }
  const accountId = destination.accountId?.trim();
  return {
    channel,
    to,
    ...(accountId ? { accountId } : {}),
    ...(destination.threadId != null ? { threadId: destination.threadId } : {}),
  };
}
