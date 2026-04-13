// Session key derivation for email.
//
// SPEC shapes:
//   1:1 thread:     agent:<id>:email:dm:<normalised-address>
//   Threaded:       agent:<id>:email:thread:<root-message-id>
//   Mailing list:   agent:<id>:email:list:<list-id>
//
// Rules:
// - A message with a References/In-Reply-To chain (i.e. resolveThreadRoot
//   returned something other than the current Message-ID) is THREADED and
//   keys by thread root.
// - A mailing list header (List-Id) takes precedence over DM for list mail.
// - Otherwise it's a 1:1 DM and keys by the normalised From address.

import { normaliseAddress } from "../accounts.js";
import type { NormalisedInboundEmail, ResolvedEmailAccount } from "../types.js";

export type SessionPeer =
  | { kind: "dm"; id: string; address: string }
  | { kind: "thread"; id: string; root: string }
  | { kind: "list"; id: string };

export type SessionKeyOptions = {
  agentId: string;
};

export function derivePeer(
  msg: NormalisedInboundEmail,
  account: ResolvedEmailAccount,
): SessionPeer {
  const listId = extractListId(msg.headers["list-id"] ?? null);
  if (listId) {
    return { kind: "list", id: listId };
  }

  // A chain exists when the root differs from the message id, or when
  // References/In-Reply-To are set. mailparser synthesises message ids for
  // malformed mail; treat those as fresh DMs.
  const hasChain =
    msg.threadRoot !== msg.messageId ||
    msg.references.length > 0 ||
    msg.inReplyTo !== null;

  if (hasChain) {
    return { kind: "thread", id: msg.threadRoot, root: msg.threadRoot };
  }

  const addr = normaliseAddress(msg.from.address, {
    preserveSubaddress: account.preserveSubaddress ?? false,
  });
  return { kind: "dm", id: addr, address: addr };
}

export function buildSessionKey(peer: SessionPeer, opts: SessionKeyOptions): string {
  switch (peer.kind) {
    case "dm":
      return `agent:${opts.agentId}:email:dm:${peer.id}`;
    case "thread":
      return `agent:${opts.agentId}:email:thread:${peer.id}`;
    case "list":
      return `agent:${opts.agentId}:email:list:${peer.id}`;
  }
}

function extractListId(raw: string | null): string | null {
  if (!raw) return null;
  // RFC 2919: List-Id may be "<list-id-host>" with optional preceding
  // description text. Take the last angle-bracketed token.
  const match = raw.match(/<([^>]+)>/);
  if (match) return match[1]!.toLowerCase();
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}
