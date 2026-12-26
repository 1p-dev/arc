// The Trusted switch of a contact card (`flowdown/runtime/contact-trust.ts`).
//
//   contacts.trust.get - { contactId } -> { trusted, available, messageSessionKey?, suggestedSessionKey?, chats }
//   contacts.trust.set - { contactId, trusted, messageSessionKey? } -> the same
//
// THE OPERATOR'S OWN PAGE ONLY, both of them: their chat UI, directly (`isDirectOperatorChatConnection`), with the
// owner's admin scope (`isOwnerOperatorCaller`). The switch decides who may write into the operator's own chats, and the
// read lists those chats, so an app, a command line, a backend and an agent's tool are all refused.

import { resolveDefaultAgentId } from "../../../agents/registry/agent-workspace.js";
import { type ChatReader, isOperatorsOwnChat } from "../../../agents/team-chat/trusted-contact.js";
import { sessionIndexList, type SessionIndexRow } from "../../../chat-catalog/session-index.js";
import { loadConfig } from "../../../config/config.js";
import {
  type ContactTrustRefusal,
  grantContactTrust,
  readLiveContactTrust,
  revokeContactTrust,
  trustableChannelOf,
} from "../../../flowdown/runtime/contact-trust.js";
import { getContact } from "../../../flowdown/runtime/contacts.js";
import type { Contact } from "../../../flowdown/runtime/types.js";
import { isDirectOperatorChatConnection } from "../../operator-chat-connection.js";
import { isOwnerOperatorCaller } from "../../server-methods/agent-config-writer.js";
import type { GatewayClient } from "../../server-methods/types.js";
import { loadSessionEntry } from "../../session-utils.lookup.js";

type Respond = (ok: boolean, data: Record<string, unknown>) => void;
type Handler = (ctx: { params: unknown; respond: Respond; client?: GatewayClient | null }) => void;

/** One of the operator's own chats, as the card's picker shows it. */
type TrustChat = { sessionKey: string; agentId: string; title: string | null };

/** Pinned and recent chats looked through for the picker, each, and the most it is given. */
const CHATS_READ = 200;
const CHATS_SHOWN = 50;

const REFUSALS: Record<ContactTrustRefusal, string> = {
  not_found: "That contact is not here any more.",
  not_a_person: "Only a person's card can be trusted, not an agent's or your own.",
  no_verified_direct_chat: "Add this person's Telegram, by its number, and verify it first.",
};

function chatReader(): ChatReader {
  return { cfg: loadConfig(), loadSessionEntry };
}

/** The chats the card lists, and whether they are all there are: a long list is cut. */
function operatorsChats(read: ChatReader, chosen: string | undefined): { chats: TrustChat[]; complete: boolean } {
  const newest = (isPinned?: true) =>
    sessionIndexList({
      helpers: "exclude",
      isArchived: false,
      dashboardKeysOnly: true,
      isPinned,
      orderBy: "updatedAt",
      limit: CHATS_READ,
    });
  // The pinned ones first, so one stays in the list however long ago it was used.
  const pinned = newest(true);
  const recent = newest();
  const rows = new Map([...pinned, ...recent].map((row) => [row.sessionKey, row]));
  const chats: TrustChat[] = [];
  const add = (row: SessionIndexRow) => {
    if (isOperatorsOwnChat(row.sessionKey, read)) {
      chats.push({ sessionKey: row.sessionKey, agentId: row.agentId, title: row.title ?? null });
    }
  };
  for (const row of rows.values()) {
    if (chats.length >= CHATS_SHOWN) {
      break;
    }
    add(row);
  }
  // So does the chat already chosen.
  if (chosen && !chats.some((chat) => chat.sessionKey === chosen)) {
    sessionIndexList({ sessionKeys: [chosen], limit: 1 }).forEach(add);
  }
  return { chats, complete: recent.length < CHATS_READ && chats.length < CHATS_SHOWN };
}

/**
 * The chat the card has chosen beforehand: the operator's chat with their main agent, when there is only one. Among
 * several the operator chooses, since a guess could send a person's messages to the wrong one.
 */
function suggestedChat(chats: readonly TrustChat[], read: ChatReader): string | undefined {
  const mainAgentId = resolveDefaultAgentId(read.cfg);
  const withMainAgent = chats.filter((chat) => chat.agentId === mainAgentId);
  return withMainAgent.length === 1 ? withMainAgent[0].sessionKey : undefined;
}

function trustState(contact: Contact, read: ChatReader): Record<string, unknown> {
  const trust = readLiveContactTrust(contact.id);
  const { chats, complete } = operatorsChats(read, trust?.messageSessionKey);
  const suggested = complete ? suggestedChat(chats, read) : undefined;
  return {
    contactId: contact.id,
    trusted: trust !== undefined,
    available: trustableChannelOf(contact) !== undefined,
    ...(trust ? { messageSessionKey: trust.messageSessionKey } : {}),
    ...(suggested ? { suggestedSessionKey: suggested } : {}),
    chats,
  };
}

function textField(params: unknown, key: string): string {
  const value = (params as Record<string, unknown> | null | undefined)?.[key];
  return typeof value === "string" ? value.trim() : "";
}

function fail(respond: Respond, error: string, message: string): void {
  respond(false, { error, message });
}

/** The live contact a request names, or undefined once it has been refused. */
function askedContact(ctx: Parameters<Handler>[0]): Contact | undefined {
  if (!isOwnerOperatorCaller(ctx.client) || !isDirectOperatorChatConnection(ctx.client)) {
    fail(ctx.respond, "owner_only", "Only the owner's own connection can read or change who is trusted.");
    return undefined;
  }
  const contactId = textField(ctx.params, "contactId");
  const contact = contactId ? getContact(contactId) : null;
  if (!contact) {
    fail(ctx.respond, "not_found", REFUSALS.not_found);
    return undefined;
  }
  return contact;
}

export function registerContactsTrustGateway(register: (method: string, handler: Handler) => void): void {
  register("contacts.trust.get", (ctx) => {
    const contact = askedContact(ctx);
    if (contact) {
      ctx.respond(true, trustState(contact, chatReader()));
    }
  });

  register("contacts.trust.set", (ctx) => {
    const contact = askedContact(ctx);
    if (!contact) {
      return;
    }
    const trusted = (ctx.params as Record<string, unknown>).trusted;
    if (typeof trusted !== "boolean") {
      fail(ctx.respond, "invalid_params", "trusted is true or false.");
      return;
    }
    const read = chatReader();
    if (!trusted) {
      revokeContactTrust(contact.id);
      ctx.respond(true, trustState(contact, read));
      return;
    }
    const messageSessionKey = textField(ctx.params, "messageSessionKey").toLowerCase();
    if (!messageSessionKey || !isOperatorsOwnChat(messageSessionKey, read)) {
      fail(ctx.respond, "invalid_chat", "Choose one of your own chats for their messages to reach.");
      return;
    }
    const granted = grantContactTrust({ contactId: contact.id, messageSessionKey });
    if (!granted.ok) {
      fail(ctx.respond, granted.error, REFUSALS[granted.error]);
      return;
    }
    ctx.respond(true, trustState(contact, read));
  });
}
