/**
 * The origin of the turn a message entering the reply pipeline starts, read from its context: the session, the
 * provenance its ingress declared, the owner verdict its command authorization gave, and the channel it came in on
 * (`agents/turn-origin.ts`, `readTurnOrigin`). One build of that input, so the door that delivers a message to a coding
 * harness (`dispatch-acp.ts`) and the gate that lets a sender act on one (`commands-acp/gate.ts`) read the same turn
 * (re-check of #207, A-1125-15).
 */

import { type ReadTurnOrigin, readTurnOrigin } from "../../agents/turn-origin.js";
import type { MsgContext } from "../templating.js";

type MessageTurnContext = Pick<MsgContext, "InputProvenance" | "OriginatingChannel" | "Surface" | "Provider">;

/** The channel a message came in on, as its turn reads it. */
export function messageTurnChannel(ctx: Omit<MessageTurnContext, "InputProvenance">): string | undefined {
  return ctx.OriginatingChannel ?? ctx.Surface ?? ctx.Provider;
}

/** The turn's origin, for a message with this context sent into `sessionKey` by this sender. */
export function readMessageTurnOrigin(params: {
  sessionKey: string;
  ctx: MessageTurnContext;
  sender: { senderIsOwner?: boolean; ownerAuthoritySource?: string };
}): ReadTurnOrigin {
  return readTurnOrigin({
    sessionKey: params.sessionKey,
    inputProvenance: params.ctx.InputProvenance,
    senderIsOwner: params.sender.senderIsOwner,
    ownerAuthoritySource: params.sender.ownerAuthoritySource,
    messageChannel: messageTurnChannel(params.ctx),
  });
}
