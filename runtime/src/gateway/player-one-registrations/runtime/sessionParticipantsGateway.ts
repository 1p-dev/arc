// `session.participants.get`: who a shared chat's other side is, as contacts.
//
// A shared chat's session entry keeps one participant per speaker per
// conversation it holds with another instance or a public link
// (`a2a/conversation/participants.ts`), each with the contact the ingress
// filed them under. The
// page draws a remote speaker by that contact's CURRENT name, so a rename on
// the Contacts page or by an agent reaches every chat. This is the one read
// that gives it: the chat page asks once when a shared chat opens, and again
// only when a speaker it does not know appears. Never projected into
// `sessions.list`, which is read for every chat in the sidebar.
//
// What it answers is what the page draws and nothing else: the stored
// attribution the chat's rows carry (to match them), and the contact's name,
// handle, picture, agent-or-person and whether any of its channels is verified,
// and which conversation each speaker is in as an opaque ref (so the page can
// count the other sides). The conversation's context key and the contact's
// channel addresses stay here.

import { a2aConversationRef } from "../../../a2a/conversation/hosted-session-key.js";
import { getContact } from "../../../flowdown/runtime/contacts.js";
import type { Contact } from "../../../flowdown/runtime/types.js";
import type { PlayerOnePluginApi } from "../../../plugins/types.js";
import { loadSessionEntry } from "../../session-utils.lookup.js";

type Respond = (ok: boolean, data: Record<string, unknown>) => void;
type GatewayMethodHandler = (ctx: { params: unknown; respond: Respond }) => Promise<void> | void;

export const SESSION_PARTICIPANTS_GET_METHOD = "session.participants.get";

export type SessionParticipantContactView = {
  id: string;
  listId: string;
  displayName: string;
  /** The contact's short handle, when the directory has given it one. */
  handle?: string;
  isAgent: boolean;
  /** Any of the contact's channels is verified. */
  verified: boolean;
  /** The contact's picture, a bare path this instance serves. Absent when there is none. */
  avatarRef?: string;
};

export type SessionParticipantView = {
  kind: "agent" | "human" | "visitor";
  /** The name the speaker arrived with, as the chat's rows carry it. */
  displayName: string;
  /** This instance's id for the connection, as the chat's rows carry it. */
  peerId: string;
  /**
   * The conversation they speak in, as the opaque ref a transcript row may
   * carry (`a2aConversationRef`): speakers sharing one are one other side.
   */
  conversation: string;
  /** Absent on a row written before contacts, or whose contact was deleted. */
  contact?: SessionParticipantContactView;
};

/** The handle, read without depending on when the column arrived. */
function contactHandle(contact: Contact): string | undefined {
  const value = (contact as Contact & { handle?: unknown }).handle;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function contactView(contactId: string | undefined): SessionParticipantContactView | undefined {
  if (!contactId) {
    return undefined;
  }
  const contact = getContact(contactId);
  if (!contact) {
    return undefined;
  }
  const handle = contactHandle(contact);
  return {
    id: contact.id,
    listId: contact.listId,
    displayName: contact.displayName,
    ...(handle ? { handle } : {}),
    isAgent: contact.isAgent,
    verified: contact.channels.some((channel) => channel.verified),
    ...(contact.avatarRef ? { avatarRef: contact.avatarRef } : {}),
  };
}

/** The participants of one chat, joined with their contacts. Empty for a chat that has none. */
export function readSessionParticipants(sessionKey: string): SessionParticipantView[] {
  const participants = loadSessionEntry(sessionKey).entry?.participants ?? [];
  return participants.map((participant) => {
    const contact = contactView(participant.contactId);
    return {
      kind: participant.kind,
      displayName: participant.displayName,
      peerId: participant.peerId,
      conversation: a2aConversationRef(participant.id),
      ...(contact ? { contact } : {}),
    };
  });
}

export function registerSessionParticipantsGateway(api: PlayerOnePluginApi): void {
  const register = (
    api as unknown as { registerGatewayMethod: (m: string, h: GatewayMethodHandler) => void }
  ).registerGatewayMethod.bind(api);

  register(SESSION_PARTICIPANTS_GET_METHOD, ({ params, respond }) => {
    const raw = (params as { sessionKey?: unknown } | null | undefined)?.sessionKey;
    const sessionKey = typeof raw === "string" ? raw.trim() : "";
    if (!sessionKey) {
      respond(false, { error: "missing_field", message: "sessionKey is required" });
      return;
    }
    respond(true, { sessionKey, participants: readSessionParticipants(sessionKey) });
  });
}
