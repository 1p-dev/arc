/**
 * The Trusted switch of a contact card: a person the operator lets write to one of the operator's own chats, and answer
 * a question one of the operator's chats asked them (`agents/team-chat/trusted-contact.ts`).
 *
 * TRUSTED IS NOT THE OPERATOR. The switch opens those two message paths and nothing else: a trusted person's turns
 * stay outside turns, by the same rules as any contact's (`sessions/message-origin.ts`).
 *
 * WHO IT IS comes from the channel's own fixed id, never from a name or from anything said in a chat. The grant pins
 * the exact channel row, address and account the operator turned it on for. Every use reads the card again
 * (`readLiveContactTrust`), so a row that was moved, unverified, verified by somebody else or merged away opens
 * nothing, and switching off holds from the next use.
 *
 * WHO SETS IT is the caller's to check (`contacts.trust.set`, the owner's own connection). The grant has its own table
 * rather than a column on the contact, so no contact edit, tool or restored contact list can carry one in.
 */

import { getOrchestrationDb, sqlParams } from "../../player-one-db/orchestration-store.js";
import { emitContactsChanged } from "./contact-events.js";
import { getContact, OPERATOR_VERIFIER } from "./contacts.js";
import type { Contact, ContactChannel } from "./types.js";

/** The channels whose sender id is fixed and proven by the channel itself, and which the switch may name. */
const TRUSTABLE_CHANNELS: ReadonlySet<string> = new Set(["telegram"]);

/** Whether a channel kind can back a contact's Trusted switch. */
export function isTrustableChannelKind(channel: string): boolean {
  return TRUSTABLE_CHANNELS.has(channel.trim().toLowerCase());
}

/** A person's own numeric id. A username can change hands, and a group's id is negative. */
const PERSON_ID = /^[1-9]\d{0,19}$/;

/** The switch as stored: whom it names, by which channel row, and the chat their messages reach. */
export type ContactTrust = {
  contactId: string;
  channelId: string;
  channel: string;
  address: string;
  account: string | null;
  /** The operator's own chat a new message of theirs goes to. */
  messageSessionKey: string;
  grantedAt: string;
};

/** A grant that holds right now, with the name the operator gave the person. */
export type LiveContactTrust = ContactTrust & { displayName: string };

export type ContactTrustRefusal = "not_found" | "not_a_person" | "no_verified_direct_chat";

type TrustRow = Record<keyof ContactTrust, string | null>;

function rowToTrust(row: TrustRow): ContactTrust {
  return {
    contactId: String(row.contactId),
    channelId: String(row.channelId),
    channel: String(row.channel),
    address: String(row.address),
    account: row.account ?? null,
    messageSessionKey: String(row.messageSessionKey),
    grantedAt: String(row.grantedAt),
  };
}

function isTrustablePerson(contact: Contact): boolean {
  return !contact.isAgent && !contact.agentId && !contact.operatorCard && contact.kind !== "operator";
}

/** A direct chat the operator verified themselves, named by the person's fixed id on that channel. */
function isTrustableChannel(channel: ContactChannel): boolean {
  return (
    TRUSTABLE_CHANNELS.has(channel.channel) &&
    PERSON_ID.test(channel.address) &&
    channel.verified &&
    channel.verifiedBy === OPERATOR_VERIFIER
  );
}

/** The channel row the switch would name on this card, or undefined while the card has none. */
export function trustableChannelOf(contact: Contact): ContactChannel | undefined {
  return isTrustablePerson(contact) ? contact.channels.find(isTrustableChannel) : undefined;
}

/** The switch as stored, whether or not it still holds. */
export function readContactTrust(contactId: string): ContactTrust | undefined {
  const row = getOrchestrationDb().prepare("SELECT * FROM contact_trust WHERE contactId = ?").get(contactId) as
    | TrustRow
    | undefined;
  return row ? rowToTrust(row) : undefined;
}

/** The grant with its person's name when the card still shows exactly what the operator turned it on for. */
function liveTrust(trust: ContactTrust): LiveContactTrust | undefined {
  const contact = getContact(trust.contactId);
  // A merged contact's id answers the contact it went into, which nobody turned the switch on for.
  if (!contact || contact.id !== trust.contactId || !isTrustablePerson(contact)) {
    return undefined;
  }
  const channel = contact.channels.find((row) => row.id === trust.channelId);
  if (
    !channel ||
    !isTrustableChannel(channel) ||
    channel.channel !== trust.channel ||
    channel.address !== trust.address ||
    channel.account !== trust.account
  ) {
    return undefined;
  }
  return { ...trust, displayName: contact.displayName };
}

/** The switch on this contact when it holds right now. */
export function readLiveContactTrust(contactId: string): LiveContactTrust | undefined {
  const trust = readContactTrust(contactId);
  return trust ? liveTrust(trust) : undefined;
}

/**
 * The trusted person behind a direct chat, by the channel's own id for its sender. An address may sit on cards in
 * several lists; two that both hold name nobody, so neither is used.
 */
export function findLiveContactTrust(sender: {
  channel: string;
  accountId?: string;
  peerId: string;
}): LiveContactTrust | undefined {
  if (!TRUSTABLE_CHANNELS.has(sender.channel) || !PERSON_ID.test(sender.peerId)) {
    return undefined;
  }
  const rows = getOrchestrationDb()
    .prepare("SELECT * FROM contact_trust WHERE channel = ? AND address = ?")
    .all(sender.channel, sender.peerId) as TrustRow[];
  const account = sender.accountId?.trim().toLowerCase();
  const live = rows
    .map((row) => liveTrust(rowToTrust(row)))
    .filter((trust): trust is LiveContactTrust => trust !== undefined)
    // A row that names one of our accounts is that account's chat with them, and no other's.
    .filter((trust) => trust.account === null || trust.account.trim().toLowerCase() === account);
  return live.length === 1 ? live[0] : undefined;
}

/**
 * Turn the switch on, or point it at another chat. The caller has checked that the owner asks and that
 * `messageSessionKey` is one of the operator's own chats.
 */
export function grantContactTrust(params: {
  contactId: string;
  messageSessionKey: string;
}): { ok: true; trust: LiveContactTrust } | { ok: false; error: ContactTrustRefusal } {
  const contact = getContact(params.contactId);
  if (!contact) {
    return { ok: false, error: "not_found" };
  }
  if (!isTrustablePerson(contact)) {
    return { ok: false, error: "not_a_person" };
  }
  const channel = trustableChannelOf(contact);
  if (!channel) {
    return { ok: false, error: "no_verified_direct_chat" };
  }
  const trust: ContactTrust = {
    contactId: contact.id,
    channelId: channel.id,
    channel: channel.channel,
    address: channel.address,
    account: channel.account,
    messageSessionKey: params.messageSessionKey,
    grantedAt: new Date().toISOString(),
  };
  getOrchestrationDb()
    .prepare(
      `INSERT INTO contact_trust (contactId, channelId, channel, address, account, messageSessionKey, grantedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(contactId) DO UPDATE SET
         channelId = excluded.channelId, channel = excluded.channel, address = excluded.address,
         account = excluded.account, messageSessionKey = excluded.messageSessionKey, grantedAt = excluded.grantedAt`,
    )
    .run(
      ...sqlParams(
        trust.contactId,
        trust.channelId,
        trust.channel,
        trust.address,
        trust.account,
        trust.messageSessionKey,
        trust.grantedAt,
      ),
    );
  emitContactsChanged([contact.id]);
  return { ok: true, trust: { ...trust, displayName: contact.displayName } };
}

/** Turn the switch off. Answers whether it was on. */
export function revokeContactTrust(contactId: string): boolean {
  const result = getOrchestrationDb().prepare("DELETE FROM contact_trust WHERE contactId = ?").run(contactId);
  const revoked = Number(result.changes) > 0;
  if (revoked) {
    emitContactsChanged([contactId]);
  }
  return revoked;
}
