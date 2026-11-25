/**
 * The external messaging channel's direct chat a session key names, if it names one
 * (`agent:<id>:<channel>[:<account>]:direct:<peer>`, `routing/session-key.ts`, `buildAgentPeerSessionKey`): the chat
 * whose other side is that peer, not the dashboard. Limit: an extension channel's DM is recognised only once its
 * plugin has registered the channel (`isDeliverableMessageChannel`); before that its key reads as no channel chat. The inside rule reads it to keep a contact's own chat from
 * driving harnesses and the paired computer, whoever writes into it (`agents/tools/policy/operator-devices.ts`).
 */
import { isDeliverableMessageChannel, normalizeMessageChannel } from "../utils/message-channel.js";
import { parseAgentSessionKey } from "./session-key-utils.js";

export type ExternalDirectChat = { channel: string; accountId?: string; peerId: string };

/** Pure. The channel, account and peer of a session key's external direct chat, or undefined for any other key. */
export function externalDirectChatOf(sessionKey: string): ExternalDirectChat | undefined {
  const rest = parseAgentSessionKey(sessionKey.trim().toLowerCase())?.rest;
  if (!rest) {
    return undefined;
  }
  const tokens = rest.split(":");
  const at = tokens.findIndex((token) => token === "direct" || token === "dm");
  if (at < 1 || at === tokens.length - 1) {
    return undefined;
  }
  const channel = normalizeMessageChannel(tokens[0]);
  if (!channel || !isDeliverableMessageChannel(channel)) {
    return undefined;
  }
  const accountId = at >= 2 ? tokens.slice(1, at).join(":") : undefined;
  // A thread in the chat (`<peer>:thread:<id>`) is the same peer's chat: the peer is what comes before it.
  const peerParts = tokens.slice(at + 1);
  const thread = peerParts.indexOf("thread");
  const peerId = (thread > 0 ? peerParts.slice(0, thread) : peerParts).join(":");
  return peerId ? { channel, ...(accountId ? { accountId } : {}), peerId } : undefined;
}
