import { useEffect, useMemo, useRef, useState } from "react";

import type { HostedChatView } from "@/components/chat/hosted-chat-context";
import { a2aPeerList } from "@/gateway/a2aApi";
import { sessionParticipantsGet } from "@/gateway/contactsApi";
import { useGateway } from "@/gateway/hooks";
import { a2aSharedChatPeerId, peerHosts, peerName } from "@/lib/a2a-connections";
import type { RawChatMessage } from "@/lib/message-converter";
import { remoteSpeakerKey, speakerContactIndex, type RemoteSpeakerContact } from "@/lib/remoteContacts";

const NO_LABELS: ReadonlyMap<string, string> = new Map();
const NO_SPEAKERS: ReadonlyMap<string, RemoteSpeakerContact> = new Map();

/** Joins speaker keys into one string; a key's own parts are joined by NUL. */
const KEY_JOIN = "\u0001";

/**
 * Every remote speaker the transcript names, as one string of keys: the
 * senders of the other side's rows and the recipients of the agent's sends to
 * them. A string so a streamed word, which makes a new `messages` array,
 * rebuilds nothing below.
 */
function transcriptSpeakerKeys(messages: readonly RawChatMessage[]): string {
  const keys = new Set<string>();
  for (const message of messages) {
    for (const author of [message.remotePeer?.author, message.teamChat?.remoteAuthor, message.teamChat?.remoteRecipient]) {
      if (author && author.kind !== "notice") keys.add(remoteSpeakerKey(author));
    }
  }
  return [...keys].sort().join(KEY_JOIN);
}

type SpeakerRead = {
  sessionKey: string;
  contacts: ReadonlyMap<string, RemoteSpeakerContact>;
  /** Every speaker the chat has a participant for, with a contact or not. */
  known: ReadonlySet<string>;
  /** How many conversations those speakers are in: the chat's other sides. */
  otherSides: number;
};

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
 * WHO EACH SPEAKER IS, AS A CONTACT, IS READ HERE TOO: `session.participants.get`
 * joins the chat's participants with their contacts' current names, so a
 * person renamed on the Contacts page is drawn by the new name. Once when the
 * chat opens, and again only when the transcript names a speaker the chat had
 * no participant for and that was not already on screen when the last read
 * went out: somebody new spoke, or history arrived after the read; and when the
 * runtime says the chat's participants changed (`session.participants.changed`,
 * somebody joined a team room). Never a poll and never per message.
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
  const [speakers, setSpeakers] = useState<SpeakerRead | null>(null);
  const speakerKeys = useMemo(() => (hostedChat ? transcriptSpeakerKeys(messages) : ""), [hostedChat, messages]);
  // The newest transcript keys, for a read to note what was on screen when it
  // went out, without the read effect depending on every new row.
  const speakerKeysRef = useRef(speakerKeys);
  speakerKeysRef.current = speakerKeys;
  const asked = useRef<{ sessionKey: string; keys: Set<string>; inFlight: boolean }>({
    sessionKey: "",
    keys: new Set(),
    inFlight: false,
  });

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

  // The participants, joined with their contacts: once per chat open, and once
  // more for a speaker nobody asked about yet (below).
  const [speakerReadSeq, setSpeakerReadSeq] = useState(0);
  useEffect(() => {
    if (!hostedChat) return;
    let cancelled = false;
    if (asked.current.sessionKey !== sessionKey) {
      asked.current = { sessionKey, keys: new Set(), inFlight: false };
    }
    const read = () => {
      if (gateway.status !== "connected") return;
      const state = asked.current;
      for (const key of speakerKeysRef.current.split(KEY_JOIN)) if (key) state.keys.add(key);
      state.inFlight = true;
      sessionParticipantsGet(gateway, sessionKey)
        .then((participants) => {
          if (cancelled) return;
          const index = speakerContactIndex(participants);
          setSpeakers({ sessionKey, contacts: index.contacts, known: index.keys, otherSides: index.otherSides });
        })
        .catch(() => {
          // The names stand as their rows were stored.
          if (!cancelled) setSpeakers({ sessionKey, contacts: NO_SPEAKERS, known: new Set(), otherSides: 0 });
        })
        .finally(() => {
          if (asked.current === state) state.inFlight = false;
        });
    };
    read();
    // Only the first read waits for the socket; a later one is asked for by a new speaker.
    const unsubscribe =
      speakerReadSeq === 0
        ? gateway.onStatus((status) => {
            if (status === "connected") read();
          })
        : () => {};
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [gateway, hostedChat, sessionKey, speakerReadSeq]);

  // Who is in the chat changed on the runtime (somebody joined the room, or a
  // speaker's contact changed): `session.participants.changed`, sent to this
  // chat's own subscribers when the participants are written. One more read.
  useEffect(() => {
    if (!hostedChat) return;
    return gateway.on("session.participants.changed", (raw: unknown) => {
      if ((raw as { sessionKey?: unknown } | null)?.sessionKey !== sessionKey) return;
      setSpeakerReadSeq((seq) => seq + 1);
    });
  }, [gateway, hostedChat, sessionKey]);

  // A speaker the chat has no participant for, and nobody asked about.
  useEffect(() => {
    if (!hostedChat || !speakers || speakers.sessionKey !== sessionKey) return;
    const state = asked.current;
    if (state.sessionKey !== sessionKey || state.inFlight) return;
    const unknown = speakerKeys
      .split(KEY_JOIN)
      .some((key) => key && !speakers.known.has(key) && !state.keys.has(key));
    if (unknown) setSpeakerReadSeq((seq) => seq + 1);
  }, [hostedChat, sessionKey, speakers, speakerKeys]);

  const speakerContacts = speakers && speakers.sessionKey === sessionKey ? speakers.contacts : NO_SPEAKERS;
  // One other side until the participants say more: nobody unread is a room.
  const otherSideCount = Math.max(1, speakers && speakers.sessionKey === sessionKey ? speakers.otherSides : 0);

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
