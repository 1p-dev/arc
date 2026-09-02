// Email direct-message identity projection.
//
// RFC thread roots and List-Id values describe a conversation, not its sender.
// They stay on NormalisedInboundEmail for reply threading, but they must never
// replace the parsed From mailbox as transcript authority.

import { randomUUID } from "node:crypto";
import { normaliseAddress } from "../accounts.js";
import type { NormalisedInboundEmail, ResolvedEmailAccount } from "../types.js";

export type SessionPeer = { kind: "dm"; id: string; address: string };

export function derivePeer(
  msg: NormalisedInboundEmail,
  account: ResolvedEmailAccount,
): SessionPeer {
  const address = normaliseAddress(msg.from.address, {
    preserveSubaddress: account.preserveSubaddress ?? false,
  });
  return {
    kind: "dm",
    id: address || `unidentified-${randomUUID()}`,
    address,
  };
}
