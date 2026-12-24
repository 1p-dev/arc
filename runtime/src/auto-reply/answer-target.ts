/**
 * Where the answer of a run nobody typed goes (a scheduled job's, a heartbeat's, and a helper's of either), and whether
 * the owner alone reads it there. A run a person's message starts answers in its own chat and has no such target.
 */

import type { PlayerOneConfig } from "../config/config.js";
import { inferChatTypeFromTarget } from "../infra/outbound/targets.js";
import { isDeliverableMessageChannel } from "../utils/message-channel.js";
import { resolveCommandAuthorization } from "./command-auth.js";

export type AnswerTarget = { channel?: string; to?: string; accountId?: string };

/** False for a group or channel, for anyone else's direct chat, and for a target that can't be told. */
export function answerReachesOwnerAlone(cfg: PlayerOneConfig, target: AnswerTarget): boolean {
  const { channel, accountId } = target;
  const to = target.to?.trim();
  if (!channel || !to || !isDeliverableMessageChannel(channel)) {
    return false;
  }
  try {
    if (inferChatTypeFromTarget({ channel, to }) !== "direct") {
      return false;
    }
    const recipient = to.replace(/^user:/i, "");
    return resolveCommandAuthorization({
      ctx: {
        Provider: channel,
        Surface: channel,
        OriginatingChannel: channel,
        AccountId: accountId,
        ChatType: "direct",
        From: `${channel}:${recipient}`,
        SenderId: recipient,
      },
      cfg,
      commandAuthorized: true,
    }).senderIsOwner;
  } catch {
    return false;
  }
}
