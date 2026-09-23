import { useEffect, useMemo, useState } from "react";

import type { HostedChatView } from "@/components/chat/hosted-chat-context";
import { a2aPeerList } from "@/gateway/a2aApi";
import { useGateway } from "@/gateway/hooks";
import { useSessionSpeakers } from "@/hooks/useSessionSpeakers";
import { a2aSharedChatPeerId, peerHosts, peerName } from "@/lib/a2a-connections";
import type { RawChatMessage } from "@/lib/message-converter";

const NO_LABELS: ReadonlyMap<string, string> = new Map();

/**
 * The shared chat's view for the thread and the composer, or null when this
 * chat is not one.
 *
 * THE CONNECTION'S LABEL IS READ HERE, ONCE PER CHAT. A peer's row carries its
 * `peerId` and the name its person claims, and two people on two instances can
 * claim the same one. What tells them apart is what THIS instance calls the
 * connection, which only this instance knows: the peer list the Connections
 * page reads, named by that page's own rule (`peerName`: the label somebody
 * gave it, else the host its grant calls back, else the start of its key). The
 * host comes off the same read, and it is usually what names the other side:
 * an instance that opened a chat here sends no name for itself. One read when a
 * shared chat opens and no poll: a label changes when a person renames a
 * connection, not while they chat. A failed read costs the label and nothing
 * else.
 *
 * THE OTHER SIDE OF THE CHAT is the peer its rows came from. The agent's send
 * to them carries no author from their instance, so the card that draws it and
 * the line above the composer both take the name from here. A peer this
 * instance has no row for is "Another installation", by the same rule: the page
 * never builds a name out of an id the Connections page would not show. A team
 * room has more than one other side, counted from the participants read below
 * (their distinct conversations), and the line above the composer then names
 * none of them.
 *
 * WHO EACH SPEAKER IS, AS A CONTACT, IS READ HERE TOO, through the one reader
 * every chat uses (`useSessionSpeakers`): a shared chat reads its participants
 * when it opens, whoever has spoken yet.
 */
export function useHostedChatView(params: {
  hostedChat: boolean;
  /** The chat's session key: whose participants to read. */
  sessionKey: string;
  messages: readonly RawChatMessage[];
  agentName: string;
  agentSandboxed: boolean;
  ownerRefusal: string | null;
}): HostedChatView | null {
  const { hostedChat, sessionKey, messages, agentName, agentSandboxed, ownerRefusal } = params;
  const gateway = useGateway();
  const [connectionLabels, setConnectionLabels] = useState<ReadonlyMap<string, string>>(NO_LABELS);
  const speakers = useSessionSpeakers({ enabled: hostedChat, sessionKey, messages, readOnOpen: true });

  useEffect(() => {
    // Nothing of the gateway is touched for a chat that is not shared.
    if (!hostedChat) return;
    let cancelled = false;
    const read = () => {
      if (gateway.status !== "connected") return;
      a2aPeerList(gateway)
        .then(({ peers, grants }) => {
          if (cancelled) return;
          const hosts = peerHosts([], [], grants ?? []);
          setConnectionLabels(
            new Map(
              peers
                .filter((peer) => !peer.isSelf)
                .map((peer) => [peer.peerId, peerName(peer, hosts.get(peer.peerId))]),
            ),
          );
        })
        .catch(() => {
          // See above: the names stand without a label.
        });
    };
    read();
    // A chat opened before the socket was up reads once it is.
    const unsubscribe = gateway.onStatus((status) => {
      if (status === "connected") read();
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [gateway, hostedChat]);

  const speakerContacts = speakers.contacts;
  // One other side until the participants say more: nobody unread is a room.
  const otherSideCount = Math.max(1, speakers.otherSides);

  // A string, so a streamed word (a new `messages` array) rebuilds nothing below.
  const peerId = useMemo(() => (hostedChat ? a2aSharedChatPeerId(messages) : null), [hostedChat, messages]);
  return useMemo(() => {
    if (!hostedChat) return null;
    const otherSideName = (peerId ? connectionLabels.get(peerId) : undefined) ?? peerName(undefined);
    return {
      agentName,
      otherSideName,
      otherSideCount,
      connectionLabels,
      speakerContacts,
      agentSandboxed,
      ownerRefusal,
    };
  }, [hostedChat, peerId, connectionLabels, speakerContacts, otherSideCount, agentName, agentSandboxed, ownerRefusal]);
}
