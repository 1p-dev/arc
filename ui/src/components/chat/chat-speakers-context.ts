// Who each speaker in this chat who is not the operator is, as a contact, for
// the cards that draw them: by `remoteSpeakerKey`, read with
// `session.participants.get` (`hooks/useSessionSpeakers`).
//
// Any chat, not only a shared one: a coding harness the operator connected
// over MCP writes into the operator's own chats, and is drawn by its contact's
// name and face there too. A shared chat's view carries its own read
// (`HostedChatView.speakerContacts`), which wins, so the two never disagree.
import { createContext, useContext } from "react";

import { useHostedChat } from "@/components/chat/hosted-chat-context";
import type { RemoteSpeakerContact } from "@/lib/remoteContacts";

const NO_SPEAKERS: ReadonlyMap<string, RemoteSpeakerContact> = new Map();

export const ChatSpeakerContactsContext = createContext<ReadonlyMap<string, RemoteSpeakerContact>>(NO_SPEAKERS);

export function useChatSpeakerContacts(): ReadonlyMap<string, RemoteSpeakerContact> {
  const hosted = useHostedChat();
  const speakers = useContext(ChatSpeakerContactsContext);
  return hosted ? hosted.speakerContacts : speakers;
}
