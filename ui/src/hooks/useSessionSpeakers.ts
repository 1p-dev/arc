import { useEffect, useMemo, useRef, useState } from "react";

import { onContactsChanged, sessionParticipantsGet } from "@/gateway/contactsApi";
import { useGateway } from "@/gateway/hooks";
import type { RawChatMessage } from "@/lib/message-converter";
import { remoteSpeakerKey, speakerContactIndex, type RemoteSpeakerContact } from "@/lib/remoteContacts";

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

export type SessionSpeakers = {
  /** Each speaker's contact, by `remoteSpeakerKey`. Empty until read, and for a speaker with none. */
  contacts: ReadonlyMap<string, RemoteSpeakerContact>;
  /** The chat's other sides, from the participants' conversations. Zero until read. */
  otherSides: number;
};

/**
 * Who each speaker in a chat who is not the operator is, as a contact.
 *
 * `session.participants.get` joins the chat's participants with their
 * contacts' current names, so a person renamed on the Contacts page is drawn
 * by the new name. Once when it starts reading, and again only when the
 * transcript names a speaker the chat had no participant for and that was not
 * already on screen when the last read went out: somebody new spoke, or
 * history arrived after the read; and when the runtime says the chat's
 * participants changed (`session.participants.changed`, somebody joined a
 * team room); and when a contact the chat draws changed
 * (`contacts.changed` naming one of them: renamed on the Contacts page, a new
 * face, merged into somebody else). Never a poll and never per message.
 *
 * WHEN IT READS. A chat another instance started reads when it opens
 * (`readOnOpen`), because it is shared whoever has spoken yet. Any other chat
 * reads once its transcript names somebody who is not the operator: a coding
 * harness the operator connected over MCP writing into their own chat, so the
 * harness shows its own face and name. A chat nobody else has spoken in asks
 * the gateway nothing.
 */
export function useSessionSpeakers(params: {
  enabled: boolean;
  sessionKey: string;
  messages: readonly RawChatMessage[];
  readOnOpen: boolean;
}): SessionSpeakers {
  const { enabled, sessionKey, messages, readOnOpen } = params;
  const gateway = useGateway();
  const [speakers, setSpeakers] = useState<SpeakerRead | null>(null);
  const speakerKeys = useMemo(() => (enabled ? transcriptSpeakerKeys(messages) : ""), [enabled, messages]);
  const active = enabled && (readOnOpen || speakerKeys !== "");
  // The newest transcript keys, for a read to note what was on screen when it
  // went out, without the read effect depending on every new row.
  const speakerKeysRef = useRef(speakerKeys);
  speakerKeysRef.current = speakerKeys;
  const asked = useRef<{ sessionKey: string; keys: Set<string>; inFlight: boolean }>({
    sessionKey: "",
    keys: new Set(),
    inFlight: false,
  });

  // The participants, joined with their contacts: once when reading starts,
  // and once more for a speaker nobody asked about yet (below).
  const [speakerReadSeq, setSpeakerReadSeq] = useState(0);
  useEffect(() => {
    if (!active) return;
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
  }, [gateway, active, sessionKey, speakerReadSeq]);

  // Who is in the chat changed on the runtime (somebody joined the room, or a
  // speaker's contact changed): `session.participants.changed`, sent to this
  // chat's own subscribers when the participants are written. One more read.
  useEffect(() => {
    if (!active) return;
    return gateway.on("session.participants.changed", (raw: unknown) => {
      if ((raw as { sessionKey?: unknown } | null)?.sessionKey !== sessionKey) return;
      setSpeakerReadSeq((seq) => seq + 1);
    });
  }, [gateway, active, sessionKey]);

  // A contact this chat draws changed anywhere (`contacts.changed`, ids only):
  // one more read, so a rename shows without a reload. A change to anybody
  // else's contact costs this chat nothing.
  const drawnRef = useRef<ReadonlyMap<string, RemoteSpeakerContact>>(NO_SPEAKERS);
  drawnRef.current = speakers && speakers.sessionKey === sessionKey ? speakers.contacts : NO_SPEAKERS;
  useEffect(() => {
    if (!active) return;
    return onContactsChanged(gateway, (ids) => {
      for (const contact of drawnRef.current.values()) {
        if (ids.has(contact.id)) {
          setSpeakerReadSeq((seq) => seq + 1);
          return;
        }
      }
    });
  }, [gateway, active]);

  // A speaker the chat has no participant for, and nobody asked about.
  useEffect(() => {
    if (!active || !speakers || speakers.sessionKey !== sessionKey) return;
    const state = asked.current;
    if (state.sessionKey !== sessionKey || state.inFlight) return;
    const unknown = speakerKeys
      .split(KEY_JOIN)
      .some((key) => key && !speakers.known.has(key) && !state.keys.has(key));
    if (unknown) setSpeakerReadSeq((seq) => seq + 1);
  }, [active, sessionKey, speakers, speakerKeys]);

  const current = speakers && speakers.sessionKey === sessionKey ? speakers : null;
  const contacts = current?.contacts ?? NO_SPEAKERS;
  const otherSides = current?.otherSides ?? 0;
  return useMemo(() => ({ contacts, otherSides }), [contacts, otherSides]);
}
