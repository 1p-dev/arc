/**
 * The contacts of the people and agents who reach this installation's agents
 * from outside: over a connection to another installation, or on a public link.
 *
 * The runtime files each one when they first speak
 * (`runtime/src/a2a/conversation/speaker-contact.ts`): a contact in the
 * `Connections` list with one channel row whose address is the stable id they
 * arrived with, `a2a` for a connected installation and `open-link` for a public
 * link. This module is the page's reading of that, so no component parses a
 * channel address or a contact's metadata.
 *
 * COPIES ACROSS THE WIRE, PINNED. The list id and the two channel names are the
 * runtime's (`CONNECTIONS_LIST_ID` in `flowdown/runtime/contacts.ts`,
 * `A2A_CONTACT_CHANNEL` and `OPEN_LINK_CONTACT_CHANNEL` in
 * `speaker-contact.ts`); the UI cannot import them, so
 * `test/remote-contacts.test.ts` reads those files and fails when a copy
 * drifts.
 */

import { isLocalAvatarRef } from "./localAvatarRef";

/** The list remote parties are filed in. */
export const CONNECTIONS_CONTACT_LIST_ID = "list_connections";

/** A person or an agent on a connected installation: `<peer key id>/<subject>`. */
export const A2A_CONTACT_CHANNEL = "a2a";

/** A caller on a public link: `<publication id>/<visitor>`. */
export const OPEN_LINK_CONTACT_CHANNEL = "open-link";

/**
 * A coding harness the operator connected over MCP (Claude Code, Codex,
 * Cursor): an agent contact whose address is its API key's id. Its messages in
 * a chat carry the peer id `mcp:<key id>`. Both are the runtime's
 * (`MCP_CHANNEL_ID` in `canon/channel-ids.ts` and `MCP_HARNESS_PEER_ID_PREFIX`
 * in `sessions/remote-author.ts`), pinned by the same test as the names above.
 */
export const MCP_CONTACT_CHANNEL = "mcp";
export const MCP_PEER_ID_PREFIX = "mcp:";

/** Is this speaker a coding harness rather than somebody on another installation? */
export function isMcpHarnessPeerId(peerId: string | undefined | null): boolean {
  return typeof peerId === "string" && peerId.startsWith(MCP_PEER_ID_PREFIX) && peerId.length > MCP_PEER_ID_PREFIX.length;
}

export type UiContactChannel = {
  id: string;
  channel: string;
  address: string;
  verified: boolean;
  verifiedBy?: string | null;
  verifiedAt?: string | null;
};

/** The contact row as `contacts.list` sends it, as far as these pages read it. */
/**
 * Who filed a contact's picture: a peer (the connection showed it), the
 * operator (uploaded here, and only theirs to remove), or the platform (an
 * agent's built-in picture, which follows its shipped asset). The runtime's
 * `ContactAvatarSource`.
 */
export type ContactAvatarSource = "peer" | "operator" | "platform";

export type UiContact = {
  id: string;
  listId: string;
  displayName: string;
  /**
   * The contact's short stable handle (`c-7kq2`), the one id of a remote party
   * a person or a model is shown. Optional: an older runtime has none, and
   * then nothing is drawn in its place (never a peer, subject or session id).
   */
  handle?: string | null;
  isAgent: boolean;
  /**
   * Present on an agent's own card, local or imported: the agent whose name,
   * picture and emoji it holds (`lib/agentCard`). Such a card is never deleted
   * or merged by hand.
   */
  agentId?: string | null;
  /** An agent card's emoji, shown beside its name. Absent when it has none. */
  emoji?: string | null;
  /**
   * The contact's picture, as a bare path this instance serves. Absent on a
   * contact nobody has a picture of, and on an older runtime.
   */
  avatarRef?: string | null;
  /** Who filed the picture, present with it (`ContactAvatarSource`). */
  avatarSource?: ContactAvatarSource;
  metadata: Record<string, unknown> | null;
  tags: string[];
  channels: UiContactChannel[];
  createdAt?: string;
  updatedAt?: string;
  /**
   * When the contact was last heard from (ISO 8601), kept to the minute by the
   * runtime. Absent for somebody never heard from, and on an older runtime.
   */
  lastSeenAt?: string | null;
};

/**
 * Where the Contacts page opens one contact: its list, with its editor open.
 * Everything the People & agents tab and a chat do not do themselves (tags,
 * channels, verifying) is done there.
 */
export function contactPagePath(contact: { id: string; listId: string }): string {
  const params = new URLSearchParams({ list: contact.listId, contact: contact.id });
  return `/manage/contacts?${params.toString()}`;
}

/**
 * Whether anybody vouched for this contact: any channel row verified, by the
 * platform (a signed connection), the operator or an agent.
 */
export function hasVerifiedChannel(contact: { channels?: readonly { verified: boolean }[] }): boolean {
  return (contact.channels ?? []).some((channel) => channel.verified);
}

/**
 * The connection a contact arrived over, as the runtime recorded it when it
 * filed them (`metadata.connection`). `name` is what this installation called
 * the connection then; the page prefers the connection's current name when it
 * has the connection loaded.
 */
export type ContactConnection =
  | { channel: typeof A2A_CONTACT_CHANNEL; peerId: string; name?: string }
  | { channel: typeof OPEN_LINK_CONTACT_CHANNEL; publicationId: string; name?: string };

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function readContactConnection(metadata: Record<string, unknown> | null | undefined): ContactConnection | undefined {
  const raw = metadata?.connection;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const row = raw as Record<string, unknown>;
  const name = text(row.name);
  if (row.channel === A2A_CONTACT_CHANNEL) {
    const peerId = text(row.peerId);
    return peerId ? { channel: A2A_CONTACT_CHANNEL, peerId, ...(name ? { name } : {}) } : undefined;
  }
  if (row.channel === OPEN_LINK_CONTACT_CHANNEL) {
    const publicationId = text(row.publicationId);
    return publicationId
      ? { channel: OPEN_LINK_CONTACT_CHANNEL, publicationId, ...(name ? { name } : {}) }
      : undefined;
  }
  return undefined;
}

/**
 * How a channel row of a remote party reads: which kind of connection it is
 * and, when the contact was filed with it, the connection's name. Never the
 * address, which is an internal key (`<peer key id>/<subject>`,
 * `<publication id>/<visitor>`, a harness's API key id) nobody reading the page
 * acts on. Undefined for any other channel, whose address is the thing to show.
 */
export function remoteChannelLabel(
  channel: { channel: string },
  metadata: Record<string, unknown> | null | undefined,
): { kind: string; name?: string } | undefined {
  const kind =
    channel.channel === A2A_CONTACT_CHANNEL
      ? "Connected instance"
      : channel.channel === OPEN_LINK_CONTACT_CHANNEL
        ? "Public link"
        : channel.channel === MCP_CONTACT_CHANNEL
          ? "Harness (MCP)"
          : undefined;
  if (!kind) return undefined;
  const connection = readContactConnection(metadata);
  const name = connection && connection.channel === channel.channel ? connection.name : undefined;
  return { kind, ...(name ? { name } : {}) };
}

/**
 * Who vouched for a verified channel, and when, as one line: "Verified by
 * operator, 23 Sep 2026, 10:00". `verifiedBy` is the runtime's own record
 * (`operator`, `platform`, `agent:<id>`), shown as recorded. Undefined for a
 * channel nobody verified.
 */
export function channelVerifiedLabel(channel: {
  verified: boolean;
  verifiedBy?: string | null;
  verifiedAt?: string | null;
}): string | undefined {
  if (!channel.verified) return undefined;
  const by = text(channel.verifiedBy);
  const at = channel.verifiedAt ? new Date(channel.verifiedAt) : undefined;
  const when =
    at && !Number.isNaN(at.getTime())
      ? at.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
      : undefined;
  return [by ? `Verified by ${by}` : "Verified", when].filter(Boolean).join(", ");
}

/**
 * What the contact calls themselves, when it differs from the name they are
 * filed under: the name a remote party arrived with (`metadata.claimedName`),
 * after the operator or the runtime named them something else.
 */
export function contactClaimedName(contact: {
  displayName: string;
  metadata: Record<string, unknown> | null | undefined;
}): string | undefined {
  const claimed = text(contact.metadata?.claimedName);
  return claimed && claimed !== contact.displayName.trim() ? claimed : undefined;
}

/**
 * A filter on the connection a contact arrived over, as the `contacts.list`
 * parameters that express it: every contact with a channel of that type, or
 * only those whose address starts with one connection's id.
 */
export type ContactConnectionFilter = { channel: string; channelAddressPrefix?: string };

/** One connected installation: every speaker whose address starts with its key id. */
export function peerConnectionFilter(keyId: string): ContactConnectionFilter {
  return { channel: A2A_CONTACT_CHANNEL, channelAddressPrefix: `${keyId}/` };
}

/** One public link: every caller whose address starts with its publication id. */
export function publicLinkConnectionFilter(publicationId: string): ContactConnectionFilter {
  return { channel: OPEN_LINK_CONTACT_CHANNEL, channelAddressPrefix: `${publicationId}/` };
}

/** A contact's handle when it has a usable one. */
export function contactHandle(contact: { handle?: string | null } | null | undefined): string | undefined {
  return text(contact?.handle);
}

/**
 * A remote speaker's contact as `session.participants.get` joins it: what a
 * shared chat draws for them. The name is the contact's CURRENT one, so a
 * rename anywhere reaches the chat; `verified` is any of its channels.
 */
export type RemoteSpeakerContact = {
  id: string;
  listId: string;
  displayName: string;
  handle?: string;
  isAgent: boolean;
  verified: boolean;
  /** The contact's picture, a bare path this instance serves. Absent when there is none. */
  avatarRef?: string;
};

/**
 * Which participant a chat row's author is: the stored attribution both carry
 * (the connection, the kind and the name they arrived with). A row whose author
 * the chat has no participant for keeps the name it was stored with.
 */
export function remoteSpeakerKey(author: { peerId: string; kind: string; displayName: string }): string {
  return `${author.peerId}\u0000${author.kind}\u0000${author.displayName}`;
}

/**
 * A speaker by the contact itself, for a row that names the contact that wrote
 * it. Never collides with `remoteSpeakerKey`, which starts with a peer id.
 */
export function contactSpeakerKey(contactId: string): string {
  return `\u0000contact\u0000${contactId}`;
}

/**
 * The contact a row's author is drawn by: the contact the row names when the
 * chat has it, else the author key, as it was before rows named one. Two
 * people on one connection with the same kind and name share an author key,
 * which draws neither; the contact on the row draws each of them.
 */
export function lookupSpeakerContact<T>(
  contacts: ReadonlyMap<string, T>,
  author: { peerId: string; kind: string; displayName: string; contactId?: string },
): T | undefined {
  return (author.contactId ? contacts.get(contactSpeakerKey(author.contactId)) : undefined) ??
    contacts.get(remoteSpeakerKey(author));
}

function readSpeakerContact(value: unknown): RemoteSpeakerContact | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  const id = text(row.id);
  const listId = text(row.listId);
  const displayName = text(row.displayName);
  if (!id || !listId || !displayName) return undefined;
  const handle = text(row.handle);
  // Only a path of ours: anything else would be a request to another host.
  const avatarRef = typeof row.avatarRef === "string" && isLocalAvatarRef(row.avatarRef) ? row.avatarRef : undefined;
  return {
    id,
    listId,
    displayName,
    ...(handle ? { handle } : {}),
    isAgent: row.isAgent === true,
    verified: row.verified === true,
    ...(avatarRef ? { avatarRef } : {}),
  };
}

/**
 * The speakers a shared chat can name by contact, by `remoteSpeakerKey` and by
 * `contactSpeakerKey` (read both with `lookupSpeakerContact`), every
 * key the chat has a participant for (with a contact or without one), and how
 * many other sides it has. Rows that will not read are dropped, never guessed
 * at.
 *
 * ONE ENTRY PER SPEAKER PER CONVERSATION arrives (the runtime's
 * `a2a/conversation/participants.ts`), so each voice in a conversation is named
 * by its own contact. Two entries with one key and DIFFERENT contacts (two
 * people on one connection who arrived with the same kind and name) are not
 * guessed between: the key draws the stored name, as the model's tag does.
 * The other sides are the distinct conversations the entries name; speakers
 * sharing one are one side, and a coding harness is none.
 */
export function speakerContactIndex(participants: readonly unknown[]): {
  contacts: Map<string, RemoteSpeakerContact>;
  keys: Set<string>;
  otherSides: number;
} {
  const contacts = new Map<string, RemoteSpeakerContact>();
  const conflicted = new Set<string>();
  const keys = new Set<string>();
  const conversations = new Set<string>();
  for (const value of participants) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const row = value as Record<string, unknown>;
    const peerId = text(row.peerId);
    const displayName = text(row.displayName);
    const kind = row.kind === "agent" || row.kind === "human" || row.kind === "visitor" ? row.kind : undefined;
    if (!peerId || !displayName || !kind) continue;
    const key = remoteSpeakerKey({ peerId, kind, displayName });
    keys.add(key);
    // A coding harness is drawn by its contact but is no other side: it is the
    // operator's own tool, and a chat it wrote in is shared with nobody.
    const conversation = text(row.conversation);
    if (conversation && !isMcpHarnessPeerId(peerId)) conversations.add(conversation);
    const contact = readSpeakerContact(row.contact);
    if (!contact) continue;
    const held = contacts.get(key);
    if (held && held.id !== contact.id) conflicted.add(key);
    contacts.set(key, contact);
    // And by the contact itself, which no namesake shares.
    contacts.set(contactSpeakerKey(contact.id), contact);
  }
  for (const key of conflicted) contacts.delete(key);
  return { contacts, keys, otherSides: conversations.size };
}
