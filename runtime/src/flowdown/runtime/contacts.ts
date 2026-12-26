// Contacts directory — CRUD + lookups.
//
// Backs target resolution for `ask_human` / `notify_human` and the
// agent-facing contact_* tools. The schema lives in the runtime's
// player-one-db/orchestration-schema.ts (tables `contacts` + `contact_channels`);
// this module is the only
// place that writes or reads those tables outside of the schema
// migration itself. See private-repo/1p/plans/runtime/sections/08-contacts.md § 2.
//
// Design notes:
//   - Stored per-workspace via `workspaceId`. The orchestration DB is
//     per-workspace already, but contacts also tag the row so a future
//     multi-workspace DB still partitions cleanly.
//   - `kind: "operator" | "team" | "customer" | "external"`. At most
//     one `(workspaceId, kind)` row may have `isPrimary = 1` —
//     enforced by a partial unique index.
//   - Channel rows are owned (ON DELETE CASCADE) by contacts; the
//     `notifyVia` FK is nullable and SET NULL on parent delete so a
//     dangling auto-mint row degrades to "must specify notifyVia"
//     instead of orphaning the contact.
//   - `address` grammar is validated client-side (the agent tool) so
//     the operator/agent sees a clear error; this module only does
//     structural validation.

import { createHash, randomUUID } from "node:crypto";
import { removeA2aSharedAvatar } from "../../a2a/profile/avatar-store.js";
import { checkIanaTimeZone } from "../../infra/iana-time-zone.js";
import { checkSpeechLanguage } from "../../infra/speech-language.js";
import {
  checkTeamChatDisplayMode,
  isTeamChatDisplayMode,
  type TeamChatDisplayMode,
} from "../../infra/team-chat-display.js";
import {
  buildContactCardChannelRows,
  getNotificationChannel,
  isSelfRegisteredCardRowId,
  LEGACY_PRIMARY_ADDRESS_KEYS,
  listNotificationChannelDeclarations,
  normalizeTargetMetadata,
  parseSelfRegisteredCardRowId,
  SELF_REGISTERED_CHANNEL_ADDRESS,
  type ContactChannelCardRow,
  type NotificationChannelDeclaration,
} from "../../notifications/index.js";
import {
  getOrchestrationDb as getDb,
  runOrchestrationWrite,
  sqlParams,
} from "../../player-one-db/orchestration-store.js";
import { ensureProjectEntityLinked } from "../../projects/entity-links.js";
import { deleteLinksForEntity } from "../../projects/store.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import { checkAgentCardEmoji, readAgentCardEmoji } from "./agent-card-emoji.js";
import {
  AGENT_CARD_CHANNEL,
  AGENT_CARD_PICTURE_DIGEST_KEY,
  AGENT_CARD_PICTURE_ENCODING_KEY,
} from "./agent-card-names.js";
import { contactAvatarKey } from "./contact-avatar-key.js";
import { CONTACTS_CHANGED_MAX_IDS, emitContactsChanged } from "./contact-events.js";
import { CONTACT_HANDLE_PATTERN, issueContactHandle } from "./contact-handle.js";
import {
  type Contact,
  type ContactAvatarSource,
  type ContactChannel,
  type ContactKind,
  type ContactList,
  type ContactRef,
} from "./types.js";

/**
 * v1 single-tenant workspace identifier.
 *
 * Kept for backwards compatibility with callers + stored rows. The
 * directory's primary partition is now `listId` (see contact_lists
 * table); workspaceId remains as a denormalised tag on contact rows
 * but new code should use listId for scoping.
 *
 * When multi-tenant tenancy lands, callers thread a real workspaceId
 * through. Today everything writes "default" here.
 */
export const DEFAULT_CONTACTS_WORKSPACE_ID = "default";

/**
 * The seeded "main" contact list. Auto-created by the schema migration
 * in db.ts. Every contact created without an explicit listId lands
 * here.
 */
export const MAIN_LIST_ID = "list_main";

/**
 * The list remote parties land in when they first reach an agent here: people
 * and agents on connected instances, and visitors on public links. Created on
 * the first such contact rather than seeded, so an instance that never shares
 * an agent never shows it. See `ensureChannelContact`.
 */
export const CONNECTIONS_LIST_ID = "list_connections";

/** The list's name, unless an operator already has a list called that. */
export const CONNECTIONS_LIST_NAME = "Connections";

/**
 * Who set or cleared a channel's `verified`, as `verifiedBy` records it. The
 * platform, when it proved the address itself; the operator, from the
 * Contacts page; an agent, through `contacts_manage`, by its id from the
 * trusted tool context. Never taken from an argument.
 */
export const PLATFORM_VERIFIER = "platform";
export const OPERATOR_VERIFIER = "operator";
export function agentVerifier(agentId: string | undefined): string {
  return `agent:${agentId?.trim() || "unknown"}`;
}

// ---------------------------------------------------------------------------
// Row marshalling
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

/** Bounds a stored picture path; a served one is well under this. */
const CONTACT_AVATAR_REF_MAX_LENGTH = 512;

/**
 * A contact picture reference, or null when it is not one this instance may
 * hold: a bare path on this instance's own origin (`/__avatars__/...`).
 *
 * A URL is refused, and so is a path a browser would read as another host:
 * `//host/...`, and `/\host/...`, which browsers normalise to the same thing.
 * The picture in the column is what an `<img>` in the operator's browser asks
 * for, so anything but our own path would be a request to somebody else.
 * Applied on write and again on read, because a restored bundle writes the
 * row as it came.
 */
export function localContactAvatarRef(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) {
    return null;
  }
  // Printable ASCII only: a served path is percent-encoded, so a space, a
  // control character or anything wider is not one of ours.
  if (value.length > CONTACT_AVATAR_REF_MAX_LENGTH || !/^[\x21-\x7e]+$/.test(value)) {
    return null;
  }
  return value;
}

/**
 * Who filed the picture on a row that has one. Only an explicit `operator` is
 * the operator's: a row filed before the column existed, or by the ingress,
 * is the peer's, so nothing old is ever protected from a newer peer picture.
 * `platform` is a picture the runtime chose for one of its own agents (a
 * built-in asset, a pack's), which a newer one may replace.
 */
function readAvatarSource(value: unknown): ContactAvatarSource {
  return value === "operator" || value === "platform" ? value : "peer";
}

// The key lives in a leaf so the light card readers can compute it; it is
// re-exported here for the callers that already import the contacts module.
export { contactAvatarKey };

/** Bounds a contact's description line; it is one line under a name. */
export const CONTACT_DESCRIPTION_MAX_LENGTH = 200;

/**
 * A description as stored: trimmed, one line, bounded, or null when empty.
 * Applied on write and on read, because a restored bundle writes rows as they
 * came.
 */
export function readContactDescription(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const line = value.replace(/\s+/g, " ").trim().slice(0, CONTACT_DESCRIPTION_MAX_LENGTH).trim();
  return line || null;
}

/**
 * The most the operator card's notes for agents may hold, in UTF-8 bytes. The
 * notes reach every non-sandboxed agent's prompt on every turn, so they are
 * bounded like the instruction files beside them.
 */
export const OPERATOR_AGENT_NOTES_MAX_BYTES = 32 * 1024;

/** Notes as stored: the Markdown exactly as written, or null when blank. */
export function readAgentNotes(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/**
 * The revision of a card's notes: a digest of their text, so a writer that
 * read one revision cannot overwrite a newer one (`revision_conflict`). Empty
 * notes have a revision too, so the first write can be checked like any other.
 */
export function agentNotesRevision(notes: string | null | undefined): string {
  return createHash("sha256")
    .update(notes ?? "")
    .digest("hex")
    .slice(0, 16);
}

/** The codes a write of the operator card's own fields is refused with. */
export type OperatorCardFieldRefusalCode =
  | "invalid_params"
  | "invalid_timezone"
  | "invalid_language"
  | "invalid_display_mode"
  | "notes_too_long"
  | "revision_conflict";

/**
 * Refused: a write of the card's notes for agents, its time zone, its
 * language or its team message display. Thrown before anything is stored, so
 * a refusal changes nothing. `details` rides the refusal to the caller
 * (`expected` and `suggestions` for a time zone or a language, `expected` for
 * a display mode, the limit for notes, the current revision for a
 * conflict).
 */
export class OperatorCardFieldRefusal extends Error {
  constructor(
    readonly code: OperatorCardFieldRefusalCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "OperatorCardFieldRefusal";
  }
}

/**
 * THE OPERATOR'S CARD: the primary `operator` contact in the main list. The one
 * rule, read by the store's own guards below and by `operator-card.ts`, which
 * keeps exactly one in existence. It holds the operator's own name, description
 * and picture, so it can be edited but never deleted, demoted, re-kinded or
 * moved out of the main list (`OperatorCardProtectedError`).
 */
export function isOperatorCardShape(contact: { listId: string; kind: string; isPrimary: boolean }): boolean {
  return contact.listId === MAIN_LIST_ID && contact.kind === "operator" && contact.isPrimary;
}

/**
 * Refused: a card something else depends on (the operator's, or an agent's)
 * was asked to go away or stop being that card. Every surface catches this
 * one class and answers with its `code`.
 */
export class ContactCardProtectedError extends Error {
  readonly code: "operator_card_protected" | "agent_card_protected";
  constructor(code: ContactCardProtectedError["code"], message: string) {
    super(message);
    this.code = code;
    this.name = "ContactCardProtectedError";
  }
}

/** Refused: the operator's card cannot be deleted, demoted, re-kinded or moved. */
export class OperatorCardProtectedError extends ContactCardProtectedError {
  constructor(action: "delete" | "change") {
    super(
      "operator_card_protected",
      action === "delete"
        ? "This is the operator's own contact card; it cannot be deleted. Edit its name, description or picture instead."
        : "This is the operator's own contact card; it stays the primary operator in the main list. Edit its name, description or picture instead.",
    );
    this.name = "OperatorCardProtectedError";
  }
}

/**
 * An agent's own card: an agent contact in the main list holding the `agent`
 * channel row that links it to its agent (`agent-card-names.ts`). Its name is
 * the agent's name; the card goes when the agent is deleted, and never before.
 */
function agentIdOfCard(listId: string, isAgent: boolean, channels: ContactChannel[]): string | undefined {
  if (listId !== MAIN_LIST_ID || !isAgent) {
    return undefined;
  }
  return channels.find((channel) => channel.channel === AGENT_CARD_CHANNEL)?.address;
}

/** Refused: an agent's card stays while its agent does, and only the runtime writes its link. */
export class AgentCardProtectedError extends ContactCardProtectedError {
  constructor(action: "delete" | "change" | "link") {
    super(
      "agent_card_protected",
      action === "delete"
        ? "This is an agent's own contact card; it goes when the agent is deleted. Rename the agent by editing the card's name."
        : action === "change"
          ? "This is an agent's own contact card; it stays an agent in the main list. Edit its name, description or picture instead."
          : `The '${AGENT_CARD_CHANNEL}' channel links a card to its agent; only Arc writes it.`,
    );
    this.name = "AgentCardProtectedError";
  }
}

/**
 * Refused: a write of an agent card's own field, its emoji, that is not one
 * emoji, or an emoji on a contact that is not an agent's card. Thrown before
 * anything is stored.
 */
export class AgentCardFieldRefusal extends Error {
  constructor(
    readonly code: "invalid_emoji" | "invalid_params",
    message: string,
  ) {
    super(message);
    this.name = "AgentCardFieldRefusal";
  }
}

/** The emoji an update writes, checked before anything is stored, or undefined when it names none. */
function resolveAgentCardEmojiWrite(current: Contact, patch: { emoji?: string | null }): string | null | undefined {
  if (patch.emoji === undefined) {
    return undefined;
  }
  if (!current.agentId) {
    throw new AgentCardFieldRefusal(
      "invalid_params",
      "An emoji belongs to an agent's own card only; this contact is not one.",
    );
  }
  const check = checkAgentCardEmoji(patch.emoji);
  if (!check.ok) {
    throw new AgentCardFieldRefusal(check.code, check.message);
  }
  return check.emoji;
}

function rowToContact(row: Row, channels: ContactChannel[]): Contact {
  const parsedMeta = row.metadata == null ? null : safeJson(row.metadata);
  const tagsParsed = safeJson(row.tags);
  const tags = Array.isArray(tagsParsed) ? tagsParsed.filter((v): v is string => typeof v === "string") : [];
  const avatarRef = localContactAvatarRef(row.avatarRef);
  const description = readContactDescription(row.description);
  const listId = (row.listId as string | null) ?? MAIN_LIST_ID;
  const kind = String(row.kind) as ContactKind;
  const isPrimary = Number(row.isPrimary) === 1;
  const operatorCard = isOperatorCardShape({ listId, kind, isPrimary });
  const isAgent = Number(row.isAgent) === 1;
  const agentId = agentIdOfCard(listId, isAgent, channels);
  // Only an agent's card has an emoji (`agent-card-emoji.ts`).
  const emoji = agentId ? readAgentCardEmoji(row.emoji) : undefined;
  return {
    id: String(row.id),
    handle: handleOf(row),
    listId,
    workspaceId: textFromUnknown(row.workspaceId ?? DEFAULT_CONTACTS_WORKSPACE_ID),
    displayName: String(row.displayName),
    kind,
    isAgent,
    ...(agentId ? { agentId } : {}),
    ...(emoji ? { emoji } : {}),
    ...(avatarRef ? { avatarRef, avatarSource: readAvatarSource(row.avatarSource) } : {}),
    ...(description ? { description } : {}),
    isPrimary,
    ...(operatorCard
      ? {
          operatorCard: true as const,
          ...operatorCardTimeZone(row),
          ...operatorCardLanguage(row),
          ...operatorCardTeamChatDisplay(row),
          ...(row.gravatar === 1 ? { gravatar: true as const } : {}),
        }
      : {}),
    metadata: parsedMeta && !Array.isArray(parsedMeta) ? parsedMeta : null,
    tags,
    channels,
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt),
    ...(typeof row.lastSeenAt === "string" && row.lastSeenAt ? { lastSeenAt: row.lastSeenAt } : {}),
  };
}

/**
 * The operator card's time zone, read from its row. A zone this runtime no
 * longer accepts (a restored bundle, another ICU) reads as unset rather than
 * reaching a prompt.
 */
function operatorCardTimeZone(row: Row): Pick<Contact, "timezone"> {
  const check = typeof row.timezone === "string" ? checkIanaTimeZone(row.timezone) : undefined;
  return check?.ok ? { timezone: check.timeZone } : {};
}

/**
 * The operator card's language, read from its row. A code this runtime no
 * longer accepts reads as unset, so the transcriber is never handed one it
 * would refuse.
 */
function operatorCardLanguage(row: Row): Pick<Contact, "language"> {
  const check = typeof row.language === "string" ? checkSpeechLanguage(row.language) : undefined;
  return check?.ok ? { language: check.language } : {};
}

/**
 * How the operator's chats draw messages between agents, read from the card's
 * row. Absent when never set or no longer a known mode: both read as the
 * default (`infra/team-chat-display.ts`).
 */
function operatorCardTeamChatDisplay(row: Row): Pick<Contact, "teamChatDisplay"> {
  return isTeamChatDisplayMode(row.teamChatDisplay) ? { teamChatDisplay: row.teamChatDisplay } : {};
}

/** The operator card's notes for agents and their revision. */
export type OperatorCardNotes = { agentNotes: string | null; agentNotesRevision: string };

/**
 * The notes for agents on the card `contactId` names, or null when that is
 * not the operator card. NOT part of an ordinary contact read: every list,
 * lookup and agent tool that shows a contact leaves the notes out, and only
 * the readers that are for them (the card's own RPCs, `operator_notes`, the
 * prompt of a non-sandboxed agent) ask here.
 */
export function readOperatorCardNotes(contactId: string): OperatorCardNotes | null {
  const row = readLiveContactRow(contactId);
  if (
    !row ||
    !isOperatorCardShape({
      listId: (row.listId as string | null) ?? MAIN_LIST_ID,
      kind: String(row.kind),
      isPrimary: Number(row.isPrimary) === 1,
    })
  ) {
    return null;
  }
  const agentNotes = readAgentNotes(row.agentNotes);
  return { agentNotes, agentNotesRevision: agentNotesRevision(agentNotes) };
}

/**
 * The row's handle, issuing one the first time a row without one is read: a
 * contact from before handles existed, or restored from a bundle that did not
 * carry one. One write per such row, ever; a writer that lost the race reads
 * the winner's.
 */
function handleOf(row: Row): string {
  if (typeof row.handle === "string" && row.handle) {
    return row.handle;
  }
  const db = getDb();
  const id = String(row.id);
  const issued = db
    .prepare("UPDATE contacts SET handle = ? WHERE id = ? AND handle IS NULL")
    .run(issueContactHandle(db), id);
  const stored = db.prepare("SELECT handle FROM contacts WHERE id = ?").get(id) as { handle?: unknown } | undefined;
  if (Number(issued.changes) > 0) {
    // Only the reader that issued it: a page that shows the contact shows the handle.
    emitContactsChanged([id]);
  }
  return typeof stored?.handle === "string" ? stored.handle : "";
}

function rowToChannel(row: Row): ContactChannel {
  const urgencies = (() => {
    const parsed = safeJson(row.urgencies);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  })();
  const channel = String(row.channel);
  const address = String(row.address);
  const label = typeof row.label === "string" && row.label.trim() ? row.label.trim() : null;
  const targetMetadata = normalizeTargetMetadata(safeJson(row.targetMetadata)) ?? null;
  const position = row.position == null || !Number.isFinite(Number(row.position)) ? 0 : Number(row.position);
  const selfRegistered = address === SELF_REGISTERED_CHANNEL_ADDRESS;
  return {
    id: String(row.id),
    contactId: String(row.contactId),
    listId: (row.listId as string | null) ?? MAIN_LIST_ID,
    channel,
    account: (row.account as string | null) ?? null,
    address,
    label,
    targetMetadata,
    position,
    ...(selfRegistered ? { selfRegistered: true } : {}),
    urgencies,
    priority: Number(row.priority ?? 0),
    verified: Number(row.verified) === 1,
    verifiedBy: (row.verifiedBy as string | null) ?? null,
    verifiedAt: (row.verifiedAt as string | null) ?? null,
    notifyVia: (row.notifyVia as string | null) ?? null,
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt),
  };
}

function rowToList(row: Row): ContactList {
  return {
    id: String(row.id),
    name: String(row.name),
    description: (row.description as string | null) ?? null,
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt),
  };
}

function safeJson(value: unknown): Record<string, unknown> | unknown[] | null {
  if (value == null) {
    return null;
  }
  try {
    return JSON.parse(textFromUnknown(value));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Contacts: create / update / delete
// ---------------------------------------------------------------------------

export interface CreateContactInput {
  id?: string;
  /** Defaults to MAIN_LIST_ID when omitted. */
  listId?: string;
  workspaceId?: string;
  displayName: string;
  kind: ContactKind;
  /** An agent rather than a person. Defaults to false. */
  isAgent?: boolean;
  isPrimary?: boolean;
  /** One line about who this is; see `readContactDescription`. */
  description?: string | null;
  metadata?: Record<string, unknown> | null;
  tags?: string[];
}

export function createContact(input: CreateContactInput): Contact {
  const id = input.id?.trim() || `contact_${ulid()}`;
  const listId = input.listId?.trim() || MAIN_LIST_ID;
  const workspaceId = input.workspaceId?.trim() || DEFAULT_CONTACTS_WORKSPACE_ID;
  const now = nowIso();
  const db = getDb();
  db.prepare(
    `INSERT INTO contacts (id, handle, listId, workspaceId, displayName, kind, isAgent, isPrimary, description, metadata, tags, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    ...sqlParams(
      id,
      issueContactHandle(db, now),
      listId,
      workspaceId,
      input.displayName,
      input.kind,
      input.isAgent ? 1 : 0,
      input.isPrimary ? 1 : 0,
      readContactDescription(input.description),
      input.metadata == null ? null : JSON.stringify(input.metadata),
      JSON.stringify(input.tags ?? []),
      now,
      now,
    ),
  );
  const created = getContact(id);
  if (!created) {
    throw new Error(`createContact: row ${id} not visible after insert`);
  }
  emitContactsChanged([id]);
  return created;
}

/**
 * An agent's card and the row linking it to the agent, in one transaction, so
 * no crash leaves a card without its link: the one writer of an `agent`
 * channel row, for `agent-card.ts`. The link is verified by the platform,
 * since the runtime made it. Returns the card that holds the link afterwards,
 * which is an earlier writer's when one got there first.
 *
 * `kind` is the relationship, as on every contact: `team` for one of this
 * installation's own agents, `external` for an agent another instance shares
 * with it. `emoji` must already have passed `checkAgentCardEmoji`.
 */
export function insertAgentCard(input: {
  agentId: string;
  displayName: string;
  kind: "team" | "external";
  emoji?: string | null;
  /**
   * The caller holds the transaction this card belongs to (a backup import
   * applies every entity in one, `backup/import-run.ts`): the card goes in a
   * savepoint, so a ROLLBACK here undoes only the card. Said by the caller,
   * never guessed from `db.isTransaction`: the process shares one connection,
   * so an unrelated create while an import is open would otherwise fold its
   * card into the import and lose it if the import failed (review,
   * 2026-10-27). Any other caller inside an open transaction fails loudly, as
   * before.
   */
  withinCallerTransaction?: boolean;
}): Contact {
  const db = getDb();
  // A card that already holds the link is the answer, with no transaction:
  // looked up by the link alone, as below, so a card whose name reads as
  // empty (`readAgentCardName` skips one) never sends a caller inside an open
  // import into a BEGIN that throws (review, 2026-10-27).
  const linked = db
    .prepare("SELECT contactId FROM contact_channels WHERE listId = ? AND channel = ? AND address = ? LIMIT 1")
    .get(...sqlParams(MAIN_LIST_ID, AGENT_CARD_CHANNEL, input.agentId)) as { contactId?: string } | undefined;
  const linkedCard = linked?.contactId ? getContact(linked.contactId) : null;
  if (linkedCard) {
    return linkedCard;
  }
  const now = nowIso();
  const contactId = `contact_${ulid()}`;
  let heldBy: string | undefined;
  const nested = input.withinCallerTransaction === true;
  if (nested && !db.isTransaction) {
    throw new Error("insertAgentCard: the caller's transaction is not open");
  }
  db.exec(nested ? "SAVEPOINT insert_agent_card" : "BEGIN IMMEDIATE");
  try {
    const held = db
      .prepare("SELECT contactId FROM contact_channels WHERE listId = ? AND channel = ? AND address = ? LIMIT 1")
      .get(...sqlParams(MAIN_LIST_ID, AGENT_CARD_CHANNEL, input.agentId)) as { contactId?: string } | undefined;
    heldBy = held?.contactId;
    if (!heldBy) {
      db.prepare(
        `INSERT INTO contacts (id, handle, listId, workspaceId, displayName, kind, isAgent, isPrimary, emoji, metadata, tags, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, NULL, '[]', ?, ?)`,
      ).run(
        ...sqlParams(
          contactId,
          issueContactHandle(db, now),
          MAIN_LIST_ID,
          DEFAULT_CONTACTS_WORKSPACE_ID,
          input.displayName,
          input.kind,
          readAgentCardEmoji(input.emoji) ?? null,
          now,
          now,
        ),
      );
      db.prepare(
        `INSERT INTO contact_channels
           (id, contactId, listId, channel, account, address, urgencies, priority, verified, verifiedBy, verifiedAt, notifyVia, position, label, targetMetadata, createdAt, updatedAt)
           VALUES (?, ?, ?, ?, NULL, ?, '[]', 0, 1, ?, ?, NULL, 0, NULL, NULL, ?, ?)`,
      ).run(
        ...sqlParams(
          `cch_${ulid()}`,
          contactId,
          MAIN_LIST_ID,
          AGENT_CARD_CHANNEL,
          input.agentId,
          PLATFORM_VERIFIER,
          now,
          now,
          now,
        ),
      );
    }
    db.exec(nested ? "RELEASE SAVEPOINT insert_agent_card" : "COMMIT");
  } catch (error) {
    db.exec(nested ? "ROLLBACK TO SAVEPOINT insert_agent_card; RELEASE SAVEPOINT insert_agent_card" : "ROLLBACK");
    throw error;
  }
  const id = heldBy ?? contactId;
  const card = getContact(id);
  if (!card) {
    throw new Error(`insertAgentCard: row ${id} not visible after insert`);
  }
  if (!heldBy) {
    emitContactsChanged([id]);
  }
  return card;
}

export interface UpdateContactInput {
  displayName?: string;
  kind?: ContactKind;
  isAgent?: boolean;
  isPrimary?: boolean;
  /** One line about who this is; null or empty clears it. */
  description?: string | null;
  /**
   * An agent card's emoji, one emoji (`checkAgentCardEmoji`); null or empty
   * clears it. An agent's card only (`AgentCardFieldRefusal`).
   */
  emoji?: string | null;
  metadata?: Record<string, unknown> | null;
  tags?: string[];
  /** Move the contact (and its channels) to a different list. */
  listId?: string;
  /**
   * The operator card's notes for agents (Markdown, at most
   * `OPERATOR_AGENT_NOTES_MAX_BYTES`); null or blank clears them. The
   * operator card only.
   */
  agentNotes?: string | null;
  /**
   * The notes revision the writer last read. When given and no longer current,
   * the whole update is refused (`revision_conflict`).
   */
  agentNotesRevision?: string;
  /**
   * The operator card's time zone, a name `checkIanaTimeZone` accepts; null or
   * empty clears it. The operator card only.
   */
  timezone?: string | null;
  /**
   * The operator card's language, a code `checkSpeechLanguage` accepts; null
   * or empty clears it. The operator card only.
   */
  language?: string | null;
  /**
   * How the operator's chats draw messages between agents
   * (`infra/team-chat-display.ts`); null or empty clears it back to the
   * default. The operator card only.
   */
  teamChatDisplay?: string | null;
  /** Whether the app may fetch the operator's Gravatar; false or null turns it off. The operator card only. */
  gravatar?: boolean | null;
}

/** The card's own columns an update writes; a column left out is not touched. */
type OperatorCardFieldWrite = {
  agentNotes?: string | null;
  timezone?: string | null;
  language?: string | null;
  teamChatDisplay?: string | null;
  gravatar?: 1 | null;
};

/**
 * Check a write of the card's own fields before anything is stored, and
 * answer the values to store. Throws `OperatorCardFieldRefusal`.
 */
function resolveOperatorCardFieldWrite(current: Contact, patch: UpdateContactInput): OperatorCardFieldWrite {
  const touches =
    patch.agentNotes !== undefined ||
    patch.timezone !== undefined ||
    patch.language !== undefined ||
    patch.teamChatDisplay !== undefined ||
    patch.gravatar !== undefined ||
    patch.agentNotesRevision !== undefined;
  if (!touches) {
    return {};
  }
  if (!current.operatorCard) {
    throw new OperatorCardFieldRefusal(
      "invalid_params",
      "Notes for agents, a time zone, a language, the team message display and the Gravatar switch belong to the operator's own card only; this contact is not it.",
    );
  }
  const write: OperatorCardFieldWrite = {};
  if (patch.timezone !== undefined) {
    if (patch.timezone === null || patch.timezone === "") {
      write.timezone = null;
    } else {
      const check = checkIanaTimeZone(patch.timezone);
      if (!check.ok) {
        throw new OperatorCardFieldRefusal(check.code, check.message, {
          expected: check.expected,
          suggestions: check.suggestions,
        });
      }
      write.timezone = check.timeZone;
    }
  }
  if (patch.language !== undefined) {
    if (patch.language === null || patch.language === "") {
      write.language = null;
    } else {
      const check = checkSpeechLanguage(patch.language);
      if (!check.ok) {
        throw new OperatorCardFieldRefusal(check.code, check.message, {
          expected: check.expected,
          suggestions: check.suggestions,
        });
      }
      write.language = check.language;
    }
  }
  if (patch.teamChatDisplay !== undefined) {
    if (patch.teamChatDisplay === null || patch.teamChatDisplay === "") {
      write.teamChatDisplay = null;
    } else {
      const check = checkTeamChatDisplayMode(patch.teamChatDisplay);
      if (!check.ok) {
        throw new OperatorCardFieldRefusal(check.code, check.message, { expected: check.expected });
      }
      write.teamChatDisplay = check.mode;
    }
  }
  if (patch.gravatar !== undefined) {
    write.gravatar = patch.gravatar === true ? 1 : null;
  }
  if (patch.agentNotes !== undefined) {
    const notes = readAgentNotes(patch.agentNotes);
    const bytes = notes === null ? 0 : Buffer.byteLength(notes, "utf8");
    if (bytes > OPERATOR_AGENT_NOTES_MAX_BYTES) {
      throw new OperatorCardFieldRefusal(
        "notes_too_long",
        `The notes for agents would be ${bytes} bytes; the most they may hold is ${OPERATOR_AGENT_NOTES_MAX_BYTES}. Shorten or summarise them and try again.`,
        { bytes, maxBytes: OPERATOR_AGENT_NOTES_MAX_BYTES },
      );
    }
    write.agentNotes = notes;
  }
  if (patch.agentNotesRevision !== undefined) {
    const stored = readOperatorCardNotes(current.id);
    if (stored && patch.agentNotesRevision !== stored.agentNotesRevision) {
      throw new OperatorCardFieldRefusal(
        "revision_conflict",
        "The notes for agents changed since they were read. Read them again, reapply the change, and write with the new revision.",
        { agentNotesRevision: stored.agentNotesRevision },
      );
    }
  }
  return write;
}

export function updateContact(id: string, patch: UpdateContactInput): Contact | null {
  const current = getContact(id);
  if (!current) {
    return null;
  }
  const cardWrite = resolveOperatorCardFieldWrite(current, patch);
  const emojiWrite = resolveAgentCardEmojiWrite(current, patch);
  const next: Required<Pick<Contact, "displayName" | "kind" | "isAgent" | "isPrimary" | "listId" | "tags">> & {
    metadata: Record<string, unknown> | unknown[] | null;
  } = {
    displayName: patch.displayName ?? current.displayName,
    kind: patch.kind ?? current.kind,
    isAgent: patch.isAgent ?? current.isAgent,
    isPrimary: patch.isPrimary ?? current.isPrimary,
    listId: patch.listId ?? current.listId,
    tags: patch.tags ?? current.tags,
    metadata: patch.metadata === undefined ? current.metadata : patch.metadata,
  };
  if (current.operatorCard && !isOperatorCardShape(next)) {
    throw new OperatorCardProtectedError("change");
  }
  if (current.agentId && (next.listId !== MAIN_LIST_ID || !next.isAgent)) {
    throw new AgentCardProtectedError("change");
  }
  // The live row: `id` may name a contact merged into this one.
  const liveId = current.id;
  const description =
    patch.description === undefined ? (current.description ?? null) : readContactDescription(patch.description);
  const now = nowIso();
  // The card's own columns are written only when the patch names them, so a
  // name or description edit never touches the notes.
  const cardColumns = [
    ...(cardWrite.agentNotes !== undefined ? [["agentNotes", cardWrite.agentNotes] as const] : []),
    ...(cardWrite.timezone !== undefined ? [["timezone", cardWrite.timezone] as const] : []),
    ...(cardWrite.language !== undefined ? [["language", cardWrite.language] as const] : []),
    ...(cardWrite.teamChatDisplay !== undefined ? [["teamChatDisplay", cardWrite.teamChatDisplay] as const] : []),
    ...(cardWrite.gravatar !== undefined ? [["gravatar", cardWrite.gravatar] as const] : []),
    ...(emojiWrite !== undefined ? [["emoji", emojiWrite] as const] : []),
  ];
  getDb()
    .prepare(
      `UPDATE contacts
         SET listId = ?, displayName = ?, kind = ?, isAgent = ?, isPrimary = ?, description = ?, metadata = ?, tags = ?, updatedAt = ?${cardColumns.map(([column]) => `, ${column} = ?`).join("")}
         WHERE id = ?`,
    )
    .run(
      ...sqlParams(
        next.listId,
        next.displayName,
        next.kind,
        next.isAgent ? 1 : 0,
        next.isPrimary ? 1 : 0,
        description,
        next.metadata == null ? null : JSON.stringify(next.metadata),
        JSON.stringify(next.tags),
        now,
        ...cardColumns.map(([, value]) => value),
        liveId,
      ),
    );
  // If the contact's list changed, sync child channel rows so the
  // UNIQUE(listId, channel, address) constraint applies in the new
  // partition, and take the contacts merged into it along: a tombstone lives
  // in its target's list, so a list is never kept from deletion by a row
  // nobody can see.
  if (next.listId !== current.listId) {
    getDb()
      .prepare(`UPDATE contact_channels SET listId = ?, updatedAt = ? WHERE contactId = ?`)
      .run(...sqlParams(next.listId, now, liveId));
    getDb()
      .prepare(`UPDATE contacts SET listId = ? WHERE mergedInto = ?`)
      .run(...sqlParams(next.listId, liveId));
  }
  emitContactsChanged([liveId]);
  return getContact(liveId);
}

/**
 * Delete a contact: the live one `id` names (a merged contact's id names the
 * contact it went into), with its channels and the contacts merged into it,
 * whose only purpose was to resolve to it.
 */
export function deleteContact(id: string, options: { agentCard?: boolean } = {}): boolean {
  const held = readLiveContactRow(id);
  if (!held) {
    return false;
  }
  if (
    isOperatorCardShape({
      listId: (held.listId as string | null) ?? MAIN_LIST_ID,
      kind: String(held.kind),
      isPrimary: Number(held.isPrimary) === 1,
    })
  ) {
    throw new OperatorCardProtectedError("delete");
  }
  const liveId = String(held.id);
  const db = getDb();
  // Only the agent's own deletion (`agent-card.ts`) takes its card away.
  if (!options.agentCard && rowIsAgentCard(held)) {
    throw new AgentCardProtectedError("delete");
  }
  const tombstones = db.prepare("SELECT id, avatarSource FROM contacts WHERE mergedInto = ?").all(liveId) as Row[];
  // Channel rows cascade via ON DELETE CASCADE. The tombstones go after the
  // contact: one left behind by a failure between the two points at nothing
  // and resolves to nothing, which is what a deleted contact does.
  const result = db.prepare("DELETE FROM contacts WHERE id = ?").run(liveId);
  const removed = Number(result.changes) > 0;
  if (removed && tombstones.length > 0) {
    db.prepare("DELETE FROM contacts WHERE mergedInto = ?").run(liveId);
  }
  if (removed) {
    // The operator's upload is this contact's alone, so it goes with the row,
    // as does one a merged contact brought (kept under that contact's key),
    // and so does an agent card's picture, whoever filed it: it is kept under
    // the card's own key too. After the delete and never in its way: a file
    // left behind is only disk.
    const uploaded = [held, ...tombstones].filter(
      (row) => row.avatarSource === "operator" || (options.agentCard && row === held),
    );
    for (const row of uploaded) {
      void removeA2aSharedAvatar(contactAvatarKey(String(row.id))).catch(() => undefined);
    }
    emitContactsChanged([liveId, ...tombstones.map((row) => String(row.id))]);
  }
  return removed;
}

// ---------------------------------------------------------------------------
// Handles
// ---------------------------------------------------------------------------

/**
 * The contact id a handle (`c-7kq2`) or an id names, or null when nobody has
 * it. The one place a handle is turned back into a row: every surface that
 * takes a contact accepts either. One indexed read.
 */
export function resolveContactRef(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  // A merged contact's id or handle names the contact it went into: one hop,
  // because merges collapse chains, and nothing when that contact is gone.
  const column = CONTACT_HANDLE_PATTERN.test(trimmed) ? "handle" : "id";
  const row = getDb()
    .prepare(
      `SELECT CASE WHEN c.mergedInto IS NULL THEN c.id ELSE t.id END AS id
         FROM contacts c LEFT JOIN contacts t ON t.id = c.mergedInto AND t.mergedInto IS NULL
        WHERE c.${column} = ?`,
    )
    .get(trimmed) as Row | undefined;
  return typeof row?.id === "string" ? row.id : null;
}

/**
 * The handle a restored contact may keep: its own from the bundle when no
 * other contact here holds it (recorded as issued, so it is never drawn for
 * anyone else), otherwise null and a fresh one is issued on first read. A
 * restore writes rows with INSERT OR REPLACE, so a colliding handle kept as
 * it came would silently replace the contact that holds it.
 */
export function adoptRestoredContactHandle(value: unknown): string | null {
  if (typeof value !== "string" || !CONTACT_HANDLE_PATTERN.test(value)) {
    return null;
  }
  const db = getDb();
  if (db.prepare("SELECT 1 FROM contacts WHERE handle = ?").get(value)) {
    return null;
  }
  db.prepare("INSERT OR IGNORE INTO contact_handles (handle, issuedAt) VALUES (?, ?)").run(value, nowIso());
  return value;
}

/** What a shared chat's tag says about one speaker, read by primary key. */
export type ContactModelLabel = {
  handle: string;
  displayName: string;
  isAgent: boolean;
  /** The named channel is verified; false when no channel was named or it is gone. */
  verified: boolean;
};

/**
 * One contact's handle, name, agent-or-person and one channel's trust bit, in
 * one point read. For the per-turn tag resolver, which asks once per speaker.
 * A merged contact's id reads the contact it went into, so a chat's old
 * participant rows show the merged name with no rewrite.
 */
export function readContactModelLabel(contactId: string, channelId?: string): ContactModelLabel | null {
  const row = getDb()
    .prepare(
      `SELECT c.id AS id, c.handle AS handle, c.displayName AS displayName, c.isAgent AS isAgent,
              ch.verified AS verified
         FROM contacts s
         JOIN contacts c ON c.id = COALESCE(s.mergedInto, s.id) AND c.mergedInto IS NULL
         LEFT JOIN contact_channels ch ON ch.id = ? AND ch.contactId = c.id
        WHERE s.id = ?`,
    )
    .get(...sqlParams(channelId ?? null, contactId)) as Row | undefined;
  if (!row) {
    return null;
  }
  return {
    handle: handleOf(row),
    displayName: String(row.displayName),
    isAgent: Number(row.isAgent) === 1,
    verified: Number(row.verified) === 1,
  };
}

// ---------------------------------------------------------------------------
// Contacts: read
// ---------------------------------------------------------------------------

/**
 * The live row `id` names. A contact merged into another is a tombstone whose
 * `mergedInto` names the contact it went into; merges collapse chains, so one
 * hop always reaches a live row, and a pointer at nothing (its target deleted)
 * reads as nothing. One point read for a live id, two for a merged one.
 */
function readLiveContactRow(id: string): Row | undefined {
  const row = getDb().prepare("SELECT * FROM contacts WHERE id = ?").get(id) as Row | undefined;
  if (!row || row.mergedInto == null) {
    return row;
  }
  return getDb()
    .prepare("SELECT * FROM contacts WHERE id = ? AND mergedInto IS NULL")
    .get(textFromUnknown(row.mergedInto)) as Row | undefined;
}

/** The contact `id` names; a merged contact's id answers the contact it went into. */
export function getContact(id: string): Contact | null {
  const row = readLiveContactRow(id);
  if (!row) {
    return null;
  }
  const channels = listChannelsForContact(String(row.id));
  return rowToContact(row, channels);
}

export interface ListContactsFilter {
  /** Filter to a specific list. Defaults to MAIN_LIST_ID. */
  listId?: string;
  /**
   * @deprecated Accepted for back-compat with older callers; ignored.
   * Workspace scoping was removed from contacts 2026-05-17 -- a contact
   * is identified by its `id` and grouped by `listId` only. The same
   * human can be the primary operator regardless of which workspace a
   * flow runs in.
   */
  workspaceId?: string;
  kind?: ContactKind;
  /** Agents only (true) or people only (false). Indexed with listId. */
  isAgent?: boolean;
  /** Substring match on displayName (case-insensitive). */
  query?: string;
  /** Match contacts that carry ALL of the named tags. */
  tags?: string[];
  /**
   * Contacts with at least one channel row of this type (`a2a`, `open-link`,
   * `email`, ...). With `channelAddressPrefix`, only a row whose address starts
   * with it: `<peer key id>/` is everybody who spoke over one connection,
   * `<publication id>/` everybody on one public link.
   */
  channel?: string;
  channelAddressPrefix?: string;
  /** Contacts with (true) or without (false) a verified channel row. */
  verified?: boolean;
  /**
   * Only these contacts (row ids), still subject to every other filter: how a
   * page reads again just the contacts `contacts.changed` named. A merged or
   * deleted id matches nothing, which is how the page learns to drop it.
   */
  ids?: readonly string[];
  /**
   * `name` (the default): primary first, then by name. `updated`: the contact
   * changed most recently first. There is no last-seen column: a speaker's
   * later messages read the directory and write nothing, so `updated` is when
   * the contact row itself was created or last edited (a rename, a tag). A
   * channel change (a re-key, a verification) does not move it. `lastSeen`:
   * the contact heard from most recently first (`lastSeenAt`, kept to the
   * minute), then everybody never heard from, by name.
   */
  sort?: "name" | "updated" | "lastSeen";
  limit?: number;
  offset?: number;
}

/** The most ids one `ids` filter reads: what one `contacts.changed` frame names. */
export const CONTACT_IDS_FILTER_MAX = CONTACTS_CHANGED_MAX_IDS;

/**
 * Build the shared WHERE clause for listContacts / countContacts so the
 * page and its total are computed over the SAME predicate. Tags are NOT
 * included here — they are a post-query filter (see note on listContacts)
 * and so are deliberately excluded from server-side paging/count.
 */
function contactWhere(filter: ListContactsFilter): { clauses: string[]; args: unknown[] } {
  const clauses: string[] = [];
  const args: unknown[] = [];
  // listId is now the only scoping filter; workspaceId param is
  // accepted-and-ignored for back-compat with callers that still
  // pass it (e.g. flowdown CLI, older skill recipes).
  clauses.push("listId = ?");
  args.push(filter.listId || MAIN_LIST_ID);
  // A merged contact is a tombstone kept only so its id and handle resolve.
  clauses.push("mergedInto IS NULL");
  if (filter.kind) {
    clauses.push("kind = ?");
    args.push(filter.kind);
  }
  if (filter.isAgent !== undefined) {
    clauses.push("isAgent = ?");
    args.push(filter.isAgent ? 1 : 0);
  }
  if (filter.query?.trim()) {
    // Name OR tag: one search box covers both, so an operator who remembers a
    // contact by what they are ("supplier") finds them without knowing that
    // tags are filtered separately. `tags` is a JSON array column, so this is a
    // substring match over the serialised form -- deliberately loose, the same
    // way the name match is. An exact, all-of-these-tags filter is still the
    // `tags` parameter, which is unchanged.
    // A handle (`c-7kq2`) finds its contact exactly, so a picker can be given
    // the id a chat label shows.
    const lowered = filter.query.toLowerCase().trim();
    const needle = `%${lowered}%`;
    clauses.push("(LOWER(displayName) LIKE ? OR LOWER(tags) LIKE ? OR handle = ?)");
    args.push(needle, needle, lowered);
  }
  if (filter.channel) {
    // A prefix compared with substr rather than LIKE, so an address carrying
    // `_` or `%` (a key id may) is never read as a pattern.
    const prefix = filter.channelAddressPrefix ?? "";
    clauses.push(
      prefix
        ? "EXISTS (SELECT 1 FROM contact_channels cc WHERE cc.contactId = contacts.id AND cc.channel = ? AND substr(cc.address, 1, ?) = ?)"
        : "EXISTS (SELECT 1 FROM contact_channels cc WHERE cc.contactId = contacts.id AND cc.channel = ?)",
    );
    args.push(filter.channel, ...(prefix ? [prefix.length, prefix] : []));
  }
  if (filter.verified !== undefined) {
    clauses.push(
      `${filter.verified ? "" : "NOT "}EXISTS (SELECT 1 FROM contact_channels cv WHERE cv.contactId = contacts.id AND cv.verified = 1)`,
    );
  }
  if (filter.ids) {
    // Bounded by the caller (`contacts.list` takes at most a page); an empty
    // list matches nothing rather than everything.
    const ids = [...new Set(filter.ids)].slice(0, CONTACT_IDS_FILTER_MAX);
    clauses.push(ids.length ? `id IN (${ids.map(() => "?").join(", ")})` : "0");
    args.push(...ids);
  }
  return { clauses, args };
}

function contactOrder(filter: ListContactsFilter): string {
  if (filter.sort === "updated") {
    return "updatedAt DESC, id ASC";
  }
  if (filter.sort === "lastSeen") {
    return "lastSeenAt IS NULL, lastSeenAt DESC, displayName ASC, id ASC";
  }
  return "isPrimary DESC, displayName ASC";
}

export function listContacts(filter: ListContactsFilter): Contact[] {
  const { clauses, args } = contactWhere(filter);
  const hasTagFilter = !!(filter.tags && filter.tags.length > 0);
  const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
  const offset = Math.max(filter.offset ?? 0, 0);
  // When a tag filter is present we must apply it BEFORE slicing, or the
  // page is wrong (tags are a JS-side post-filter, see below). So fetch
  // the full predicate set, filter by tags, then slice in JS. Without a
  // tag filter, slice in SQL as before (the common, cheap path).
  const sql = hasTagFilter
    ? `SELECT * FROM contacts WHERE ${clauses.join(" AND ")} ORDER BY ${contactOrder(filter)}`
    : `SELECT * FROM contacts WHERE ${clauses.join(" AND ")} ORDER BY ${contactOrder(filter)} LIMIT ${limit} OFFSET ${offset}`;
  const rows = getDb()
    .prepare(sql)
    .all(...sqlParams(...args)) as Row[];
  // Hydrate channels in one extra query each — N+1 is fine at "thousands"
  // scale and we always want them inline. If profiling shows this hurts
  // we'll switch to a single JOIN.
  let contacts = rows.map((r) => rowToContact(r, listChannelsForContact(String(r.id))));
  if (hasTagFilter) {
    const required = new Set(filter.tags);
    contacts = contacts.filter((c) => {
      const have = new Set(c.tags);
      for (const t of required) {
        if (!have.has(t)) {
          return false;
        }
      }
      return true;
    });
    // Slice AFTER the tag filter so pagination over tagged results is correct.
    contacts = contacts.slice(offset, offset + limit);
  }
  return contacts;
}

/**
 * Count contacts matching the same predicate listContacts uses (listId,
 * kind, isAgent, query, channel, verified). Lets a paged caller know the total so it can tell when
 * it has read every member. Tags are excluded (post-query filter) — when
 * a tag filter is in play, count over the un-tagged predicate is an upper
 * bound only; callers that page with tags should rely on the returned
 * page length instead.
 */
export function countContacts(filter: ListContactsFilter): number {
  const { clauses, args } = contactWhere(filter);
  const row = getDb()
    .prepare(`SELECT COUNT(*) AS n FROM contacts WHERE ${clauses.join(" AND ")}`)
    .get(...sqlParams(...args)) as { n?: number } | undefined;
  return row?.n ?? 0;
}

/**
 * Read EVERY contact matching the filter, paging through the DB in chunks
 * internally. This is the primitive a flow should use to "reach everyone
 * on a list" — it never silently truncates the way a single capped
 * find() does. Capped at `max` (default 10k) as a runaway guard; if a
 * list is larger than that the caller should page explicitly.
 */
export function listAllContacts(filter: Omit<ListContactsFilter, "limit" | "offset">, max = 10_000): Contact[] {
  const pageSize = 500;
  const out: Contact[] = [];
  for (let offset = 0; offset < max; offset += pageSize) {
    const page = listContacts({ ...filter, limit: pageSize, offset });
    out.push(...page);
    if (page.length < pageSize) {
      break;
    }
  }
  return out.length > max ? out.slice(0, max) : out;
}

/**
 * Get the primary operator (or other-kind primary) for a list.
 * Looks up the seeded MAIN_LIST_ID by default.
 *
 * @param scope.workspaceId - deprecated; accepted-and-ignored for
 *   back-compat with older callers. Contacts are list-scoped only
 *   since 2026-05-17.
 */
export function getPrimaryContact(scope: { listId?: string; workspaceId?: string }, kind: ContactKind): Contact | null {
  const listId = scope.listId ?? MAIN_LIST_ID;
  const row = getDb()
    .prepare(
      `SELECT * FROM contacts
         WHERE listId = ? AND kind = ? AND isPrimary = 1 AND mergedInto IS NULL
         LIMIT 1`,
    )
    .get(...sqlParams(listId, kind)) as Row | undefined;
  if (!row) {
    return null;
  }
  return rowToContact(row, listChannelsForContact(String(row.id)));
}

/**
 * Read the primary operator contact's `teamChatDisplay` column in one point
 * query without loading contact channels or creating a card.
 */
export function peekPrimaryOperatorTeamChatDisplay(): TeamChatDisplayMode | undefined {
  const row = getDb()
    .prepare(
      `SELECT teamChatDisplay FROM contacts
         WHERE listId = ? AND kind = 'operator' AND isPrimary = 1 AND mergedInto IS NULL
         LIMIT 1`,
    )
    .get(...sqlParams(MAIN_LIST_ID)) as { teamChatDisplay?: unknown } | undefined;
  return isTeamChatDisplayMode(row?.teamChatDisplay) ? row.teamChatDisplay : undefined;
}

/** Compact form for UI / agent tools where channels aren't needed. */
export function listContactRefs(filter: ListContactsFilter): ContactRef[] {
  return listContacts(filter).map((c) => ({
    id: c.id,
    displayName: c.displayName,
    kind: c.kind,
    listId: c.listId,
  }));
}

// ---------------------------------------------------------------------------
// Channel rows
// ---------------------------------------------------------------------------

/** Refused: self-registered channel rows (`in-app`, `push`, etc.) are managed by the device/browser and cannot be added, edited, or deleted manually. Reordering is allowed. */
export class SelfRegisteredChannelError extends Error {
  readonly code = "self_registered_channel_managed_by_device" as const;
  readonly channel: string;
  constructor(action: "add" | "update" | "delete", channel: string) {
    super(
      action === "add"
        ? `Channel '${channel}' is self-registered by the device or browser and cannot be added manually.`
        : action === "update"
          ? `Channel '${channel}' is self-registered by the device or browser; its address cannot be edited manually (reordering is allowed).`
          : `Channel '${channel}' is self-registered by the device or browser and cannot be deleted manually.`,
    );
    this.name = "SelfRegisteredChannelError";
    this.channel = channel;
  }
}

/** Refused: invalid row id list supplied to `reorderChannels`. */
export class InvalidChannelReorderError extends Error {
  readonly code: "invalid_params" | "not_found";
  constructor(code: "invalid_params" | "not_found", message: string) {
    super(message);
    this.name = "InvalidChannelReorderError";
    this.code = code;
  }
}

function readStaticChannelCapabilities(channel: string) {
  const registered = getNotificationChannel(channel);
  if (!registered) {
    return null;
  }
  try {
    return registered.declare();
  } catch {
    return null;
  }
}

function isSelfRegisteredChannel(channel: string, address?: string): boolean {
  if (address === SELF_REGISTERED_CHANNEL_ADDRESS) {
    return true;
  }
  return readStaticChannelCapabilities(channel)?.addressing.kind === "self-registered";
}

function serializeTargetMetadata(meta: Record<string, string> | null | undefined): string | null {
  const cleaned = normalizeTargetMetadata(meta);
  return cleaned ? JSON.stringify(cleaned) : null;
}

function sameTargetMetadata(
  a: Record<string, string> | null | undefined,
  b: Record<string, string> | null | undefined,
): boolean {
  const normA = normalizeTargetMetadata(a) ?? null;
  const normB = normalizeTargetMetadata(b) ?? null;
  if (normA === normB) {
    return true;
  }
  if (!normA || !normB) {
    return false;
  }
  const keysA = Object.keys(normA);
  const keysB = Object.keys(normB);
  if (keysA.length !== keysB.length) {
    return false;
  }
  return keysA.every((k) => normA[k] === normB[k]);
}

function nextChannelPosition(contactId: string): number {
  const row = getDb()
    .prepare("SELECT COALESCE(MAX(position), -1) + 1 AS nextPos FROM contact_channels WHERE contactId = ?")
    .get(contactId) as { nextPos?: number } | undefined;
  return typeof row?.nextPos === "number" && Number.isFinite(row.nextPos) ? row.nextPos : 0;
}

export interface AddChannelInput {
  id?: string;
  contactId: string;
  channel: string;
  account?: string | null;
  address: string;
  label?: string | null;
  targetMetadata?: Record<string, string> | null;
  position?: number;
  /** Rollback-only legacy field; new rows always store `'[]'` (D10). */
  urgencies?: string[];
  /** Rollback-only legacy field; new rows always store `0` (D10). */
  priority?: number;
  verified?: boolean;
  /**
   * Who vouched for `verified`: `platform`, `operator` or `agent:<id>`.
   * Recorded, with the time, only when `verified` is true; an unverified row
   * starts with nobody having decided.
   */
  verifiedBy?: string | null;
  notifyVia?: string | null;
}

/**
 * Error type thrown when the per-list address-uniqueness constraint
 * trips. Carries the colliding contactId so callers can format a
 * helpful "this address already belongs to <name>" error.
 */
export class ContactChannelAddressInUseError extends Error {
  readonly listId: string;
  readonly channel: string;
  readonly address: string;
  readonly existingContactId: string | null;
  constructor(listId: string, channel: string, address: string, existingContactId: string | null) {
    super(`Address '${address}' on channel '${channel}' is already used by another contact in list '${listId}'.`);
    this.name = "ContactChannelAddressInUseError";
    this.listId = listId;
    this.channel = channel;
    this.address = address;
    this.existingContactId = existingContactId;
  }
}

export function addChannel(input: AddChannelInput): ContactChannel {
  const channel = input.channel.trim();
  // `insertAgentCard` is the one writer of an agent's link row.
  if (channel === AGENT_CARD_CHANNEL) {
    throw new AgentCardProtectedError("link");
  }
  if (isSelfRegisteredChannel(channel, input.address)) {
    throw new SelfRegisteredChannelError("add", channel);
  }
  const id = input.id?.trim() || `cch_${ulid()}`;
  const now = nowIso();
  // Look up the parent contact's listId so we can denormalise it onto
  // the channel row (UNIQUE(listId, channel, address) lives on the
  // channels table).
  // A merged contact's id names the contact it went into, so the channel lands
  // on the live one.
  const parentRow = readLiveContactRow(input.contactId);
  if (!parentRow) {
    throw new Error(`addChannel: parent contact '${input.contactId}' not found`);
  }
  const contactId = String(parentRow.id);
  const listId = (parentRow.listId as string | null) ?? MAIN_LIST_ID;
  const position =
    typeof input.position === "number" && Number.isFinite(input.position)
      ? Math.trunc(input.position)
      : nextChannelPosition(contactId);
  const label = typeof input.label === "string" && input.label.trim() ? input.label.trim() : null;
  const targetMetadataJson = serializeTargetMetadata(input.targetMetadata);
  try {
    getDb()
      .prepare(
        `INSERT INTO contact_channels
           (id, contactId, listId, channel, account, address, urgencies, priority, verified, verifiedBy, verifiedAt, notifyVia, position, label, targetMetadata, createdAt, updatedAt)
           VALUES (?, ?, ?, ?, ?, ?, '[]', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ...sqlParams(
          id,
          contactId,
          listId,
          channel,
          input.account ?? null,
          input.address,
          input.verified ? 1 : 0,
          input.verified ? (input.verifiedBy ?? null) : null,
          input.verified ? now : null,
          input.notifyVia ?? null,
          position,
          label,
          targetMetadataJson,
          now,
          now,
        ),
      );
  } catch (err) {
    // Detect the per-list uniqueness violation and surface a friendlier
    // error with the existing contact id attached.
    const msg = err instanceof Error ? err.message : String(err);
    if (/UNIQUE constraint failed.*contact_channels/i.test(msg)) {
      const existing = getDb()
        .prepare("SELECT contactId FROM contact_channels WHERE listId = ? AND channel = ? AND address = ? LIMIT 1")
        .get(...sqlParams(listId, channel, input.address)) as { contactId?: string } | undefined;
      throw new ContactChannelAddressInUseError(listId, channel, input.address, existing?.contactId ?? null);
    }
    throw err;
  }
  const created = getChannel(id);
  if (!created) {
    throw new Error(`addChannel: row ${id} not visible after insert`);
  }
  emitContactsChanged([contactId]);
  return created;
}

export interface UpdateChannelInput {
  account?: string | null;
  address?: string;
  label?: string | null;
  targetMetadata?: Record<string, string> | null;
  /** Rollback-only legacy field; ignored on update (D10). */
  urgencies?: string[];
  /** Rollback-only legacy field; ignored on update (D10). */
  priority?: number;
  verified?: boolean;
  /**
   * Who is setting or clearing `verified` in this patch. Recorded, with the
   * time, whenever the patch changes `verified` (or explicitly promotes a
   * legacy `verified: 1, verifiedBy: null` row on the primary operator card);
   * left as it was otherwise.
   */
  verifiedBy?: string | null;
  /**
   * Explicitly promote a legacy `verified: 1, verifiedBy: null` row on the
   * primary operator card to `verifiedBy: "operator"`. Only set by the
   * operator-UI RPC after verifying `isOperatorCaller(client)`.
   */
  promoteLegacyOperatorVerification?: boolean;
  notifyVia?: string | null;
}

/** True when `contactId` is the primary operator contact card in the main list. */
export function isPrimaryOperatorContactId(contactId: string): boolean {
  const primary = getPrimaryContact({ listId: MAIN_LIST_ID }, "operator");
  return primary?.id === contactId;
}

export function updateChannel(id: string, patch: UpdateChannelInput): ContactChannel | null {
  if (isSelfRegisteredCardRowId(id)) {
    throw new SelfRegisteredChannelError("update", parseSelfRegisteredCardRowId(id) ?? id);
  }
  const current = getChannel(id);
  if (!current) {
    return null;
  }
  if (current.channel === AGENT_CARD_CHANNEL) {
    throw new AgentCardProtectedError("link");
  }
  if (isSelfRegisteredChannel(current.channel, current.address)) {
    throw new SelfRegisteredChannelError("update", current.channel);
  }
  const nextLabel =
    patch.label === undefined
      ? current.label
      : typeof patch.label === "string" && patch.label.trim()
        ? patch.label.trim()
        : null;
  const nextAddress = patch.address ?? current.address;
  let nextTargetMetadata =
    patch.targetMetadata === undefined
      ? current.targetMetadata
      : (normalizeTargetMetadata(patch.targetMetadata) ?? null);
  // Keep stored legacy primary-address alias keys in targetMetadata (P3-3, e.g.
  // email `to` or WhatsApp `jid`) aligned when the row's address is edited.
  if (patch.targetMetadata === undefined && nextAddress !== current.address && nextTargetMetadata) {
    const legacyKeys = new Set<string>(LEGACY_PRIMARY_ADDRESS_KEYS);
    let synced: Record<string, string> | null = null;
    for (const [k, v] of Object.entries(nextTargetMetadata)) {
      if (legacyKeys.has(k) && v === current.address) {
        synced ??= { ...nextTargetMetadata };
        synced[k] = nextAddress;
      }
    }
    if (synced) {
      nextTargetMetadata = synced;
    }
  }
  const next = {
    account: patch.account === undefined ? current.account : patch.account,
    address: nextAddress,
    label: nextLabel,
    targetMetadata: nextTargetMetadata,
    verified: patch.verified === undefined ? current.verified : patch.verified,
    notifyVia: patch.notifyVia === undefined ? current.notifyVia : patch.notifyVia,
  };
  const targetMetadataChanged = !sameTargetMetadata(current.targetMetadata, next.targetMetadata);
  const destinationChanged =
    next.address !== current.address || next.account !== current.account || targetMetadataChanged;
  const operatorReverified = patch.verified === true && patch.verifiedBy === OPERATOR_VERIFIER;
  const clearVerificationOnDestinationChange = destinationChanged && current.verified && !operatorReverified;

  const finalVerified = clearVerificationOnDestinationChange ? false : next.verified;
  const now = nowIso();
  // The audit pair moves only when the bit does, so a patch that touches
  // another field does not rewrite who verified the channel — except:
  // 1. Changing address, account, or targetMetadata on a verified row clears
  //    verification unless the operator's own gateway call re-verifies in the
  //    same patch (#734 P1).
  // 2. Explicit operator promotion of a legacy `verified: 1, verifiedBy: null`
  //    row on the primary operator card (operator UI click only).
  const verifiedChanged = finalVerified !== current.verified;
  const legacyOperatorPromotion =
    !verifiedChanged &&
    patch.promoteLegacyOperatorVerification === true &&
    operatorReverified &&
    current.verified === true &&
    current.verifiedBy === null &&
    isPrimaryOperatorContactId(current.contactId);
  const operatorReverifiedDestination = destinationChanged && current.verified && operatorReverified;
  const verifiedUpdated = verifiedChanged || legacyOperatorPromotion || operatorReverifiedDestination;
  const verifiedBy = clearVerificationOnDestinationChange
    ? null
    : verifiedUpdated
      ? (patch.verifiedBy ?? null)
      : current.verifiedBy;
  const verifiedAt = clearVerificationOnDestinationChange ? null : verifiedUpdated ? now : current.verifiedAt;
  try {
    getDb()
      .prepare(
        `UPDATE contact_channels
           SET account = ?, address = ?, label = ?, targetMetadata = ?, verified = ?, verifiedBy = ?, verifiedAt = ?, notifyVia = ?, updatedAt = ?
           WHERE id = ?`,
      )
      .run(
        ...sqlParams(
          next.account,
          next.address,
          next.label,
          serializeTargetMetadata(next.targetMetadata),
          finalVerified ? 1 : 0,
          verifiedBy,
          verifiedAt,
          next.notifyVia,
          now,
          id,
        ),
      );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/UNIQUE constraint failed.*contact_channels/i.test(msg)) {
      const existing = getDb()
        .prepare(
          "SELECT contactId FROM contact_channels WHERE listId = ? AND channel = ? AND address = ? AND id != ? LIMIT 1",
        )
        .get(...sqlParams(current.listId, current.channel, next.address, id)) as { contactId?: string } | undefined;
      throw new ContactChannelAddressInUseError(
        current.listId,
        current.channel,
        next.address,
        existing?.contactId ?? null,
      );
    }
    throw err;
  }
  if (!finalVerified || verifiedBy !== OPERATOR_VERIFIER || destinationChanged) {
    getDb().prepare("DELETE FROM contact_trust WHERE channelId = ?").run(id);
  }
  emitContactsChanged([current.contactId]);
  return getChannel(id);
}

export function deleteChannel(id: string): boolean {
  if (isSelfRegisteredCardRowId(id)) {
    throw new SelfRegisteredChannelError("delete", parseSelfRegisteredCardRowId(id) ?? id);
  }
  const held = getDb().prepare("SELECT contactId, channel, address FROM contact_channels WHERE id = ?").get(id) as
    | Row
    | undefined;
  if (held?.channel === AGENT_CARD_CHANNEL) {
    throw new AgentCardProtectedError("link");
  }
  if (held) {
    const heldChannel = textFromUnknown(held.channel);
    const heldAddress = textFromUnknown(held.address ?? "");
    if (isSelfRegisteredChannel(heldChannel, heldAddress)) {
      throw new SelfRegisteredChannelError("delete", heldChannel);
    }
  }
  const result = getDb().prepare("DELETE FROM contact_channels WHERE id = ?").run(id);
  const removed = Number(result.changes) > 0;
  if (removed) {
    getDb().prepare("DELETE FROM contact_trust WHERE channelId = ?").run(id);
    emitContactsChanged([textFromUnknown(held?.contactId ?? "")]);
  }
  return removed;
}

export function getChannel(id: string): ContactChannel | null {
  const row = getDb().prepare("SELECT * FROM contact_channels WHERE id = ?").get(id) as Row | undefined;
  return row ? rowToChannel(row) : null;
}

function listChannelsForContact(contactId: string): ContactChannel[] {
  const rows = getDb()
    .prepare(
      "SELECT * FROM contact_channels WHERE contactId = ? ORDER BY COALESCE(position, 2147483647) ASC, priority DESC, createdAt ASC, id ASC",
    )
    .all(contactId) as Row[];
  return rows.map(rowToChannel);
}

/**
 * Return the ordered `ContactChannelCardRow[]` for a contact (by id or handle).
 * Reads registered notification channel declarations (and availability) ONCE
 * per call, attaches `capabilities` only on card rows (never on raw
 * `ContactChannel` directory reads), and merges self-registered channels
 * (`in-app`, `push`, etc.) on the primary operator contact card.
 */
export function listContactCardChannelRows(
  contactId: string,
  options?: { readonly declarations?: readonly NotificationChannelDeclaration[] },
): ContactChannelCardRow[] {
  const row = readLiveContactRow(contactId);
  if (!row) {
    return [];
  }
  const resolvedId = String(row.id);
  const declarations = options?.declarations ?? listNotificationChannelDeclarations({ includeHidden: true });
  return buildContactCardChannelRows({
    contactId: resolvedId,
    isOperatorCard: rowIsOperatorCard(row),
    persistedRows: listChannelsForContact(resolvedId),
    declarations,
  });
}

/**
 * Persist a new 0-based `position` order for a contact's channel rows (N-05).
 *
 * On the primary operator card, `orderedRowIds` may include synthetic
 * `self:<channelId>` ids for self-registered channels; reordering persists a
 * lightweight order marker row (`address = "self-registered"`) so the chosen
 * order survives restarts. Any existing rows omitted from `orderedRowIds` are
 * placed after the specified rows in their existing relative order.
 */
export function reorderChannels(contactId: string, orderedRowIds: readonly string[]): ContactChannelCardRow[] | null {
  const parentRow = readLiveContactRow(contactId);
  if (!parentRow) {
    return null;
  }
  const resolvedContactId = String(parentRow.id);
  const listId = (parentRow.listId as string | null) ?? MAIN_LIST_ID;
  const isOperatorCard = rowIsOperatorCard(parentRow);

  const cleanedIds: string[] = [];
  const seenRequested = new Set<string>();
  for (const raw of orderedRowIds) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed) {
      throw new InvalidChannelReorderError("invalid_params", "orderedRowIds must contain non-empty string row ids.");
    }
    if (!seenRequested.has(trimmed)) {
      seenRequested.add(trimmed);
      cleanedIds.push(trimmed);
    }
  }

  const db = getDb();
  const now = nowIso();
  db.exec("BEGIN IMMEDIATE");
  try {
    const existingRows = db
      .prepare(
        `SELECT id, channel, address FROM contact_channels
          WHERE contactId = ?
          ORDER BY COALESCE(position, 2147483647) ASC, priority DESC, createdAt ASC, id ASC`,
      )
      .all(resolvedContactId) as Array<{ id: string; channel: string; address: string }>;

    const existingIdSet = new Set(existingRows.map((r) => r.id));
    const existingMarkerByChannel = new Map<string, string>();
    for (const row of existingRows) {
      if (row.address === SELF_REGISTERED_CHANNEL_ADDRESS) {
        existingMarkerByChannel.set(row.channel.trim().toLowerCase(), row.id);
      }
    }

    const finalIds: string[] = [];
    const placedIds = new Set<string>();

    for (const rowId of cleanedIds) {
      if (existingIdSet.has(rowId)) {
        if (!placedIds.has(rowId)) {
          placedIds.add(rowId);
          finalIds.push(rowId);
        }
        continue;
      }
      const selfChannelId = parseSelfRegisteredCardRowId(rowId);
      if (selfChannelId && isOperatorCard) {
        const capabilities = readStaticChannelCapabilities(selfChannelId);
        if (!capabilities || capabilities.hidden || capabilities.addressing.kind !== "self-registered") {
          throw new InvalidChannelReorderError(
            "not_found",
            `Self-registered channel row '${rowId}' is not a registered self-registered channel.`,
          );
        }
        let markerId = existingMarkerByChannel.get(selfChannelId);
        if (!markerId) {
          markerId = `cch_${ulid()}`;
          db.prepare(
            `INSERT INTO contact_channels
               (id, contactId, listId, channel, account, address, urgencies, priority, verified, verifiedBy, verifiedAt, notifyVia, position, label, targetMetadata, createdAt, updatedAt)
               VALUES (?, ?, ?, ?, NULL, ?, '[]', 0, 1, ?, ?, NULL, 0, NULL, NULL, ?, ?)`,
          ).run(
            ...sqlParams(
              markerId,
              resolvedContactId,
              listId,
              selfChannelId,
              SELF_REGISTERED_CHANNEL_ADDRESS,
              PLATFORM_VERIFIER,
              now,
              now,
              now,
            ),
          );
          existingMarkerByChannel.set(selfChannelId, markerId);
        }
        if (!placedIds.has(markerId)) {
          placedIds.add(markerId);
          finalIds.push(markerId);
        }
        continue;
      }
      throw new InvalidChannelReorderError(
        "not_found",
        `Channel row '${rowId}' does not belong to contact '${resolvedContactId}'.`,
      );
    }

    for (const row of existingRows) {
      if (!placedIds.has(row.id)) {
        placedIds.add(row.id);
        finalIds.push(row.id);
      }
    }

    const updateStmt = db.prepare("UPDATE contact_channels SET position = ?, updatedAt = ? WHERE id = ?");
    for (let position = 0; position < finalIds.length; position += 1) {
      updateStmt.run(position, now, finalIds[position]);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  emitContactsChanged([resolvedContactId]);
  return listContactCardChannelRows(resolvedContactId);
}

/**
 * Reverse lookup: given an inbound's (channel, address) — and
 * optionally the account on our side — return the matching channel
 * row + its contact. Used by inbound enrichment so agents/flows see
 * "this email is from Alice (customer)" instead of just an address.
 */
export interface FindByChannelAddressInput {
  channel: string;
  address: string;
  account?: string | null;
  /**
   * Restrict the lookup to a specific list. When omitted the search
   * spans all lists — useful for inbound enrichment ("which contact
   * does this incoming address match anywhere in the directory?").
   */
  listId?: string;
}

export function findChannelByAddress(input: FindByChannelAddressInput): {
  channel: ContactChannel;
  contact: Contact;
} | null {
  const clauses = ["channel = ?", "address = ?"];
  const args: unknown[] = [input.channel, input.address];
  if (input.account) {
    clauses.push("(account = ? OR account IS NULL)");
    args.push(input.account);
  }
  if (input.listId) {
    clauses.push("listId = ?");
    args.push(input.listId);
  }
  const row = getDb()
    .prepare(`SELECT * FROM contact_channels WHERE ${clauses.join(" AND ")} LIMIT 1`)
    .get(...sqlParams(...args)) as Row | undefined;
  if (!row) {
    return null;
  }
  const ch = rowToChannel(row);
  const contact = getContact(ch.contactId);
  if (!contact) {
    return null;
  }
  return { channel: ch, contact };
}

// ---------------------------------------------------------------------------
// Created on first contact
// ---------------------------------------------------------------------------

/** The few facts a caller on a hot path needs about the contact behind a channel. */
export type ChannelContactRef = {
  contactId: string;
  channelId: string;
  isAgent: boolean;
  verified: boolean;
  verifiedBy: string | null;
  /** The contact's picture (`localContactAvatarRef`), or null. Read so a changed one costs no second read. */
  avatarRef: string | null;
  /** Who filed that picture, or null with none. An `operator` picture is never replaced by a peer's. */
  avatarSource: ContactAvatarSource | null;
  /** When the contact was last heard from, or null. Read so `touchContactLastSeen` needs no read of its own. */
  lastSeenAt: string | null;
};

function readChannelContactRef(channel: string, address: string): ChannelContactRef | null {
  // ONE INDEXED READ: `idx_contact_channels_lookup (channel, address)` finds
  // the row, and the join is a primary-key hop. Across every list, so a party
  // the operator moved into another list is still found rather than created
  // again; a copy in the connections list wins when there are several.
  const row = getDb()
    .prepare(
      `SELECT ch.id AS channelId, ch.contactId AS contactId, ch.verified AS verified,
              ch.verifiedBy AS verifiedBy, c.isAgent AS isAgent, c.avatarRef AS avatarRef,
              c.avatarSource AS avatarSource, c.lastSeenAt AS lastSeenAt
         FROM contact_channels ch JOIN contacts c ON c.id = ch.contactId
        WHERE ch.channel = ? AND ch.address = ?
        ORDER BY (ch.listId = ?) DESC
        LIMIT 1`,
    )
    .get(...sqlParams(channel, address, CONNECTIONS_LIST_ID)) as Row | undefined;
  if (!row) {
    return null;
  }
  const avatarRef = localContactAvatarRef(row.avatarRef);
  return {
    contactId: String(row.contactId),
    channelId: String(row.channelId),
    isAgent: Number(row.isAgent) === 1,
    verified: Number(row.verified) === 1,
    verifiedBy: (row.verifiedBy as string | null) ?? null,
    avatarRef,
    avatarSource: avatarRef ? readAvatarSource(row.avatarSource) : null,
    lastSeenAt: typeof row.lastSeenAt === "string" && row.lastSeenAt ? row.lastSeenAt : null,
  };
}

/** The contact behind `(channel, address)`, in any list, in one read. */
export function findChannelContactRef(input: { channel: string; address: string }): ChannelContactRef | null {
  return readChannelContactRef(input.channel, input.address);
}

export type EnsureChannelContactInput = {
  channel: string;
  address: string;
  /** The contact to create when nobody holds the address. Ignored otherwise. */
  create: {
    displayName: string;
    kind: ContactKind;
    isAgent: boolean;
    metadata?: Record<string, unknown> | null;
    /** Their picture, filed with them; a reference `localContactAvatarRef` refuses is dropped. */
    avatarRef?: string;
  };
  /**
   * The platform proved this address itself on this occasion. A new channel
   * starts verified; an existing one nobody has decided about is upgraded. One
   * somebody has decided about (`verifiedBy` set, whether they verified or
   * cleared it) is left alone: an operator or agent who cleared it meant it.
   */
  verified: boolean;
  verifiedBy?: string;
  /**
   * An address this party may already be held under, to adopt instead of
   * creating: the channel is moved onto `address` and keeps its contact. For a
   * party first keyed by a fallback and now arriving with its real key.
   */
  rekeyFrom?: string;
};

export type EnsureChannelContactResult = ChannelContactRef & {
  /** Nobody held the address and this call created the contact. */
  created: boolean;
  /** The channel was moved onto the address from `rekeyFrom`. */
  rekeyed: boolean;
};

function isUniqueViolation(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /UNIQUE constraint failed/i.test(msg);
}

/** The connections list, created on first use under a name nobody has taken. */
function ensureConnectionsListInTx(now: string): boolean {
  const db = getDb();
  if (db.prepare("SELECT 1 FROM contact_lists WHERE id = ?").get(CONNECTIONS_LIST_ID)) {
    return false;
  }
  const taken = db.prepare("SELECT 1 FROM contact_lists WHERE name = ?").get(CONNECTIONS_LIST_NAME);
  const name = taken ? `${CONNECTIONS_LIST_NAME} (${ulid().slice(0, 6)})` : CONNECTIONS_LIST_NAME;
  db.prepare(`INSERT INTO contact_lists (id, name, description, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)`).run(
    ...sqlParams(
      CONNECTIONS_LIST_ID,
      name,
      "People, agents and visitors who reached an agent here through a connection or a public link.",
      now,
      now,
    ),
  );
  return true;
}

/**
 * The contact holding `(channel, address)`, creating it and its channel in
 * the connections list when nobody does.
 *
 * ONE WRITE, AND ONLY FOR SOMEONE NEW. A caller on a hot path reads first with
 * `findChannelContactRef` and calls this only on a miss (or when an unverified
 * channel is to be upgraded); everything here happens in one `BEGIN IMMEDIATE`
 * transaction, which is also the concurrency rule: the address is asked again
 * under the write lock, so two first messages at once create one contact, and
 * the second gets the first's. The per-list UNIQUE index is the backstop: a
 * writer in another process that slipped past both is caught by it, rolled
 * back, and answered by a re-read.
 */
export async function ensureChannelContact(input: EnsureChannelContactInput): Promise<EnsureChannelContactResult> {
  const { result, listCreated, changed } = await runOrchestrationWrite(
    (): {
      result: EnsureChannelContactResult;
      listCreated: boolean;
      /** The contact or its channel was written: created, upgraded or re-keyed. */
      changed: boolean;
    } => {
      const db = getDb();
      // Taken first and alone, so a busy failure has written nothing and the
      // write slot can retry the whole function.
      db.exec("BEGIN IMMEDIATE");
      try {
        const now = nowIso();
        const held = readChannelContactRef(input.channel, input.address);
        if (held) {
          const upgrade = input.verified && !held.verified && held.verifiedBy === null;
          if (upgrade) {
            db.prepare(
              "UPDATE contact_channels SET verified = 1, verifiedBy = ?, verifiedAt = ?, updatedAt = ? WHERE id = ?",
            ).run(...sqlParams(input.verifiedBy ?? null, now, now, held.channelId));
          }
          db.exec("COMMIT");
          return {
            result: {
              ...held,
              ...(upgrade ? { verified: true, verifiedBy: input.verifiedBy ?? null } : {}),
              created: false,
              rekeyed: false,
            },
            listCreated: false,
            changed: upgrade,
          };
        }
        const earlier = input.rekeyFrom ? readChannelContactRef(input.channel, input.rekeyFrom) : null;
        if (earlier) {
          const verify = input.verified && earlier.verifiedBy === null;
          // The audit pair moves only when this upgrade sets the bit, as in
          // `updateChannel`; otherwise the channel keeps what it had.
          db.prepare(
            `UPDATE contact_channels
              SET address = ?,
                  verified = CASE WHEN ? = 1 THEN 1 ELSE verified END,
                  verifiedBy = CASE WHEN ? = 1 THEN ? ELSE verifiedBy END,
                  verifiedAt = CASE WHEN ? = 1 THEN ? ELSE verifiedAt END,
                  updatedAt = ?
            WHERE id = ?`,
          ).run(
            ...sqlParams(
              input.address,
              verify ? 1 : 0,
              verify ? 1 : 0,
              input.verifiedBy ?? null,
              verify ? 1 : 0,
              now,
              now,
              earlier.channelId,
            ),
          );
          db.exec("COMMIT");
          return {
            result: {
              ...earlier,
              ...(verify ? { verified: true, verifiedBy: input.verifiedBy ?? null } : {}),
              created: false,
              rekeyed: true,
            },
            listCreated: false,
            changed: true,
          };
        }
        const listCreated = ensureConnectionsListInTx(now);
        const contactId = `contact_${ulid()}`;
        const channelId = `cch_${ulid()}`;
        const avatarRef = localContactAvatarRef(input.create.avatarRef);
        db.prepare(
          `INSERT INTO contacts (id, handle, listId, workspaceId, displayName, kind, isAgent, avatarRef, avatarSource, isPrimary, metadata, tags, createdAt, updatedAt, lastSeenAt)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, '[]', ?, ?, ?)`,
        ).run(
          ...sqlParams(
            contactId,
            issueContactHandle(db, now),
            CONNECTIONS_LIST_ID,
            DEFAULT_CONTACTS_WORKSPACE_ID,
            input.create.displayName,
            input.create.kind,
            input.create.isAgent ? 1 : 0,
            avatarRef,
            avatarRef ? "peer" : null,
            input.create.metadata == null ? null : JSON.stringify(input.create.metadata),
            now,
            now,
            // Created because they spoke: heard from now, in the same insert.
            now,
          ),
        );
        db.prepare(
          `INSERT INTO contact_channels
           (id, contactId, listId, channel, account, address, urgencies, priority, verified, verifiedBy, verifiedAt, notifyVia, position, label, targetMetadata, createdAt, updatedAt)
           VALUES (?, ?, ?, ?, NULL, ?, '[]', 0, ?, ?, ?, NULL, 0, NULL, NULL, ?, ?)`,
        ).run(
          ...sqlParams(
            channelId,
            contactId,
            CONNECTIONS_LIST_ID,
            input.channel,
            input.address,
            input.verified ? 1 : 0,
            input.verified ? (input.verifiedBy ?? null) : null,
            input.verified ? now : null,
            now,
            now,
          ),
        );
        db.exec("COMMIT");
        return {
          result: {
            contactId,
            channelId,
            isAgent: input.create.isAgent,
            verified: input.verified,
            verifiedBy: input.verified ? (input.verifiedBy ?? null) : null,
            avatarRef,
            avatarSource: avatarRef ? "peer" : null,
            lastSeenAt: now,
            created: true,
            rekeyed: false,
          },
          listCreated,
          changed: true,
        };
      } catch (err) {
        db.exec("ROLLBACK");
        if (isUniqueViolation(err)) {
          const winner = readChannelContactRef(input.channel, input.address);
          if (winner) {
            return {
              result: { ...winner, created: false, rekeyed: false },
              listCreated: false,
              changed: false,
            };
          }
        }
        throw err;
      }
    },
  );
  if (listCreated) {
    // The same project membership a list made on the Contacts page gets. Not
    // in the transaction: it lives in 1p.db, and the boot reconcile backfills
    // it if this is lost.
    try {
      ensureProjectEntityLinked("contact_list", CONNECTIONS_LIST_ID);
    } catch {
      // Best effort, see above.
    }
  }
  if (changed) {
    emitContactsChanged([result.contactId]);
  }
  return result;
}

/**
 * File a peer's picture of a contact, when it differs from the one on the row.
 *
 * For the ingress, which knows the stored picture from its one read
 * (`ChannelContactRef.avatarRef`) and calls this only when the speaker's
 * differs, so a speaker whose picture did not change costs nothing here. The
 * statement compares again under the write lock (`IS NOT`), so a repeat or a
 * race writes nothing. A reference `localContactAvatarRef` refuses is never
 * written.
 *
 * NEVER OVER THE OPERATOR'S. A picture the operator uploaded
 * (`avatarSource = 'operator'`) is their choice, and a peer showing a
 * different face does not undo it; the ingress skips the call when its read
 * says so, and the statement refuses under the lock whatever the caller read.
 * `updatedAt` is left alone because a peer's picture is the platform's
 * record, not an edit (the "last changed" sort says so).
 *
 * @returns true when the row changed.
 */
export async function setContactAvatarRef(contactId: string, avatarRef: string): Promise<boolean> {
  const ref = localContactAvatarRef(avatarRef);
  if (!ref) {
    return false;
  }
  const changed = await runOrchestrationWrite(() => {
    const result = getDb()
      .prepare(
        `UPDATE contacts SET avatarRef = ?, avatarSource = 'peer'
          WHERE id = ? AND avatarRef IS NOT ? AND avatarSource IS NOT 'operator'`,
      )
      .run(...sqlParams(ref, contactId, ref));
    return Number(result.changes) > 0;
  });
  if (changed) {
    emitContactsChanged([contactId]);
  }
  return changed;
}

/** A contact's `lastSeenAt` is written at most this often. */
export const CONTACT_LAST_SEEN_WRITE_THROTTLE_MS = 60_000;

/**
 * Note that a contact was just heard from, at most once a minute.
 *
 * For the ingress, which already holds the contact's `lastSeenAt` from the one
 * read it makes (`ChannelContactRef`, or the contact `findChannelByAddress`
 * returned), so a speaker heard from within the last minute costs nothing
 * here: no read, no write. Otherwise one point write through the write slot,
 * guarded again under the lock the way the MCP key's last use is
 * (`gateway/api-keys-store.ts`): a stamp newer than the window is left alone,
 * so two messages at once write once.
 *
 * NOT a change to the contact: `updatedAt` is left alone (the "last changed"
 * sort says so) and no `contacts.changed` is sent, or a busy chat would tell
 * every open page once a minute per speaker.
 *
 * @returns true when it wrote.
 */
export async function touchContactLastSeen(
  contactId: string,
  lastSeenAt: string | null | undefined,
  nowMs: number = Date.now(),
): Promise<boolean> {
  // Fresh is within the window either side of now: a stamp far AHEAD (a clock
  // that ran fast, a restored bundle) is corrected rather than kept for ever,
  // and two callers a moment apart are never mistaken for one.
  const seenMs = lastSeenAt ? Date.parse(lastSeenAt) : Number.NaN;
  if (Number.isFinite(seenMs) && Math.abs(nowMs - seenMs) < CONTACT_LAST_SEEN_WRITE_THROTTLE_MS) {
    return false;
  }
  const now = new Date(nowMs).toISOString();
  const staleBefore = new Date(nowMs - CONTACT_LAST_SEEN_WRITE_THROTTLE_MS).toISOString();
  const aheadAfter = new Date(nowMs + CONTACT_LAST_SEEN_WRITE_THROTTLE_MS).toISOString();
  return await runOrchestrationWrite(() => {
    const result = getDb()
      .prepare(
        `UPDATE contacts SET lastSeenAt = ?
          WHERE id = ? AND (lastSeenAt IS NULL OR lastSeenAt <= ? OR lastSeenAt >= ?)`,
      )
      .run(...sqlParams(now, contactId, staleBefore, aheadAfter));
    return Number(result.changes) > 0;
  });
}

/**
 * File the operator's own picture of a contact (`contact-avatar.ts` stores
 * the bytes first). Replaces whatever was there, a peer's included, and marks
 * it `operator` so the ingress leaves it alone. An edit, so `updatedAt` moves.
 *
 * @returns the contact as it now is, or null when there is no such contact
 * or the reference is not one this instance serves.
 */
export function setOperatorContactAvatarRef(contactId: string, avatarRef: string): Contact | null {
  const ref = localContactAvatarRef(avatarRef);
  if (!ref) {
    return null;
  }
  const result = getDb()
    .prepare("UPDATE contacts SET avatarRef = ?, avatarSource = 'operator', updatedAt = ? WHERE id = ?")
    .run(...sqlParams(ref, nowIso(), contactId));
  if (Number(result.changes) === 0) {
    return null;
  }
  emitContactsChanged([contactId]);
  return getContact(contactId);
}

/**
 * File an agent card's picture, kept under the card's own key by
 * `agent-card-picture.ts`, with who chose it: the operator (or the agent, at
 * their request), the platform (a built-in asset, a pack's), or the peer that
 * shares an imported agent. `pictureDigest` records which bytes it was made
 * from, in the card's metadata, so a built-in picture is replaced only when its
 * asset changed and a spare-pool face can be told apart as in use;
 * `pictureEncoding` records how it was made (`agents/avatar-sizes.ts`), so a
 * built-in picture made the old way is made again.
 *
 * `unlessOperator` keeps a picture the operator chose: the statement refuses
 * under the write lock whatever the caller read. Only an agent's card is
 * written. An edit only when the operator chose it (`updatedAt` moves); the
 * platform's and a peer's are the platform's record.
 *
 * @returns the card as it now is, or null when it is not an agent's card or
 * the write was refused.
 */
export function setAgentCardAvatarRef(
  contactId: string,
  params: {
    avatarRef: string;
    source: ContactAvatarSource;
    pictureDigest?: string;
    pictureEncoding?: number;
    unlessOperator?: boolean;
  },
): Contact | null {
  const ref = localContactAvatarRef(params.avatarRef);
  const current = getContact(contactId);
  if (!ref || !current?.agentId || current.id !== contactId) {
    return null;
  }
  const recorded = {
    ...(params.pictureDigest === undefined ? {} : { [AGENT_CARD_PICTURE_DIGEST_KEY]: params.pictureDigest }),
    ...(params.pictureEncoding === undefined ? {} : { [AGENT_CARD_PICTURE_ENCODING_KEY]: params.pictureEncoding }),
  };
  const metadata = Object.keys(recorded).length === 0 ? current.metadata : { ...current.metadata, ...recorded };
  const result = getDb()
    .prepare(
      `UPDATE contacts SET avatarRef = ?, avatarSource = ?, metadata = ?${params.source === "operator" ? ", updatedAt = ?" : ""}
        WHERE id = ? AND (? = 0 OR avatarSource IS NOT 'operator')`,
    )
    .run(
      ...sqlParams(
        ref,
        params.source,
        metadata == null ? null : JSON.stringify(metadata),
        ...(params.source === "operator" ? [nowIso()] : []),
        contactId,
        params.unlessOperator ? 1 : 0,
      ),
    );
  if (Number(result.changes) === 0) {
    return null;
  }
  emitContactsChanged([contactId]);
  return getContact(contactId);
}

/**
 * Point an agent card at its picture made again, as the same picture at a new
 * size (`migrations/2026-11-21-agent-pictures-full-size.ts`): the new
 * reference and how it was encoded, and nothing else. Whoever chose the
 * picture still did (`avatarSource` is not written, and the card's `updatedAt`
 * does not move, so the operator's own choice is not made to look like a new
 * edit), and it is refused unless the card is still filed under `source`, so a
 * picture changed since is left as it is.
 *
 * @returns the card as it now is, or null when it is not an agent's card, the
 * reference is not a stored picture's, or the card is no longer filed under
 * `source`.
 */
export function remakeAgentCardAvatarRef(
  contactId: string,
  params: { avatarRef: string; source: ContactAvatarSource; pictureEncoding: number },
): Contact | null {
  const ref = localContactAvatarRef(params.avatarRef);
  const current = getContact(contactId);
  if (!ref || !current?.agentId || current.id !== contactId) {
    return null;
  }
  const metadata = {
    ...current.metadata,
    [AGENT_CARD_PICTURE_ENCODING_KEY]: params.pictureEncoding,
  };
  const result = getDb()
    .prepare("UPDATE contacts SET avatarRef = ?, metadata = ? WHERE id = ? AND avatarSource IS ?")
    .run(...sqlParams(ref, JSON.stringify(metadata), contactId, params.source));
  if (Number(result.changes) === 0) {
    return null;
  }
  emitContactsChanged([contactId]);
  return getContact(contactId);
}

/**
 * Clear an agent card's picture when `source` filed it: an imported agent's
 * peer withdrew its picture. A picture somebody else chose is left alone.
 *
 * @returns true when the row changed.
 */
export function clearAgentCardAvatarRef(contactId: string, source: ContactAvatarSource): boolean {
  const result = getDb()
    .prepare("UPDATE contacts SET avatarRef = NULL, avatarSource = NULL WHERE id = ? AND avatarSource = ?")
    .run(...sqlParams(contactId, source));
  const changed = Number(result.changes) > 0;
  if (changed) {
    emitContactsChanged([contactId]);
  }
  return changed;
}

/**
 * Clear the operator's picture of a contact, leaving the row with none, so
 * the next picture a peer shows may fill it. A peer's picture is not the
 * operator's to remove here and is left as it is.
 *
 * @returns the contact as it now is, or null when there is no such contact.
 */
export function clearOperatorContactAvatarRef(contactId: string): Contact | null {
  const result = getDb()
    .prepare(
      "UPDATE contacts SET avatarRef = NULL, avatarSource = NULL, updatedAt = ? WHERE id = ? AND avatarSource = 'operator'",
    )
    .run(...sqlParams(nowIso(), contactId));
  if (Number(result.changes) > 0) {
    emitContactsChanged([contactId]);
  }
  return getContact(contactId);
}

// ---------------------------------------------------------------------------
// Merging two contacts into one
// ---------------------------------------------------------------------------

/**
 * The most a contact's notes (`metadata.notes`) may hold after a merge appends
 * the merged contact's. A merge that would pass it is refused, never
 * truncated: the operator trims the notes and merges again.
 */
export const CONTACT_NOTES_MAX_LENGTH = 8000;

/** Why a merge was refused, as the RPC and the tool report it. */
export type ContactMergeRefusal =
  | "not_found"
  | "same_contact"
  | "already_merged"
  | "operator_card_protected"
  | "agent_card_protected"
  | "address_in_use"
  | "notes_too_long";

/** One contact merged into another, as the target's `metadata.mergedFrom` records it. */
export type ContactMergedFrom = { id: string; handle: string; displayName: string };

export type MergeContactsResult =
  | {
      ok: true;
      /** The target as it now is. */
      contact: Contact;
      /** Channels moved onto the target. */
      movedChannels: number;
      /** Channels dropped because the target already had the same address (the verified copy kept). */
      droppedChannels: number;
    }
  | { ok: false; error: ContactMergeRefusal; message: string };

type MergeRefusedSignal = { refused: ContactMergeRefusal; message: string };

function readContactRowByRef(ref: string): Row | undefined {
  const trimmed = ref.trim();
  if (!trimmed) {
    return undefined;
  }
  const column = CONTACT_HANDLE_PATTERN.test(trimmed) ? "handle" : "id";
  return getDb().prepare(`SELECT * FROM contacts WHERE ${column} = ?`).get(trimmed) as Row | undefined;
}

function rowIsAgentCard(row: Row): boolean {
  if (((row.listId as string | null) ?? MAIN_LIST_ID) !== MAIN_LIST_ID || Number(row.isAgent) !== 1) {
    return false;
  }
  const link = getDb()
    .prepare("SELECT 1 FROM contact_channels WHERE contactId = ? AND channel = ? LIMIT 1")
    .get(...sqlParams(String(row.id), AGENT_CARD_CHANNEL));
  return link !== undefined;
}

function rowIsOperatorCard(row: Row): boolean {
  return isOperatorCardShape({
    listId: (row.listId as string | null) ?? MAIN_LIST_ID,
    kind: String(row.kind),
    isPrimary: Number(row.isPrimary) === 1,
  });
}

function readMergedFrom(value: unknown): ContactMergedFrom[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") {
      return [];
    }
    const { id, handle, displayName } = entry as Record<string, unknown>;
    return typeof id === "string"
      ? [
          {
            id,
            handle: typeof handle === "string" ? handle : "",
            displayName: textFromUnknown(displayName ?? ""),
          },
        ]
      : [];
  });
}

function metadataObject(row: Row): Record<string, unknown> {
  const parsed = row.metadata == null ? null : safeJson(row.metadata);
  return parsed && !Array.isArray(parsed) ? { ...parsed } : {};
}

function tagsOf(row: Row): string[] {
  const parsed = safeJson(row.tags);
  return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
}

/**
 * Merge `from` into `into`: the same person or agent seen through two
 * channels, linked by the operator or an agent after a real check, never by a
 * name match (`private-repo/1p/plans/a2a-agent-sharing/sections/11-contacts.md`
 * item 5).
 *
 * ONE TRANSACTION. `from`'s channels move onto `into` and into its list; where
 * `into` already holds the same (channel, address), one copy is kept (the
 * verified one, else `into`'s). Tags are united. `from`'s description and notes
 * are appended to `into`'s notes under a "Merged from <name> (<handle>)" line,
 * or the merge is refused when that would pass `CONTACT_NOTES_MAX_LENGTH`.
 * `into` keeps its picture, taking `from`'s (and who filed it) only when it has
 * none, and the connection `from` arrived over when it has none, so a moved
 * remote channel still names its connection. `into`'s metadata records
 * `mergedFrom`, `mergedAt` and `mergedBy`.
 *
 * NO CHAT IS REWRITTEN. `from` stays as a tombstone (`mergedInto`), in `into`'s
 * list, so its id and handle keep resolving: every reader follows the pointer
 * one hop, so a chat's participant rows holding `from`'s id show `into`'s name
 * and face. Chains collapse here: contacts already merged into `from` are
 * re-pointed at `into`, and a merged contact can be neither side.
 *
 * Refused: the same contact on both sides, either side already merged, either
 * side the operator's card, a moved address another contact in `into`'s list
 * already holds, notes over the cap. `by` is `operator` or `agent:<id>`, from
 * the trusted context.
 */
export async function mergeContacts(params: { from: string; into: string; by: string }): Promise<MergeContactsResult> {
  const outcome = await runOrchestrationWrite(
    ():
      | {
          ok: true;
          fromId: string;
          intoId: string;
          movedChannels: number;
          droppedChannels: number;
          orphanedUpload: string | null;
        }
      | MergeRefusedSignal => {
      const db = getDb();
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = mergeInTx(db, params);
        if ("refused" in result) {
          db.exec("ROLLBACK");
          return result;
        }
        db.exec("COMMIT");
        return result;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  );
  if ("refused" in outcome) {
    return { ok: false, error: outcome.refused, message: outcome.message };
  }
  if (outcome.orphanedUpload) {
    // The operator's upload of `from` that `into` did not take is nobody's now.
    void removeA2aSharedAvatar(contactAvatarKey(outcome.orphanedUpload)).catch(() => undefined);
  }
  // Both sides: a page showing `from` drops it, one showing `into` reads it again.
  emitContactsChanged([outcome.fromId, outcome.intoId]);
  const contact = getContact(outcome.intoId);
  if (!contact) {
    throw new Error(`mergeContacts: ${outcome.intoId} not visible after merge`);
  }
  return {
    ok: true,
    contact,
    movedChannels: outcome.movedChannels,
    droppedChannels: outcome.droppedChannels,
  };
}

function mergeInTx(
  db: ReturnType<typeof getDb>,
  params: { from: string; into: string; by: string },
):
  | {
      ok: true;
      fromId: string;
      intoId: string;
      movedChannels: number;
      droppedChannels: number;
      orphanedUpload: string | null;
    }
  | MergeRefusedSignal {
  const from = readContactRowByRef(params.from);
  const into = readContactRowByRef(params.into);
  if (!from || !into) {
    return {
      refused: "not_found",
      message: `Contact ${JSON.stringify(from ? params.into : params.from)} not found.`,
    };
  }
  const fromId = String(from.id);
  const intoId = String(into.id);
  if (fromId === intoId) {
    return { refused: "same_contact", message: "A contact cannot be merged into itself." };
  }
  if (from.mergedInto != null || into.mergedInto != null) {
    const merged = from.mergedInto != null ? from : into;
    return {
      refused: "already_merged",
      message: `${String(merged.displayName)} was already merged into another contact; merge with that contact instead.`,
    };
  }
  if (rowIsOperatorCard(from) || rowIsOperatorCard(into)) {
    return {
      refused: "operator_card_protected",
      message: "The operator's own contact card cannot be merged, in either direction.",
    };
  }
  if (rowIsAgentCard(from) || rowIsAgentCard(into)) {
    return {
      refused: "agent_card_protected",
      message: "An agent's own contact card cannot be merged, in either direction.",
    };
  }
  const now = nowIso();
  const intoListId = (into.listId as string | null) ?? MAIN_LIST_ID;
  const fromHandle = handleOf(from);
  const fromName = String(from.displayName);

  // Notes first: a refusal must come before anything is written.
  const intoMeta = metadataObject(into);
  const fromMeta = metadataObject(from);
  const appended = [readContactDescription(from.description), textFromUnknown(fromMeta.notes ?? "").trim()].filter(
    Boolean,
  );
  const existingNotes = textFromUnknown(intoMeta.notes ?? "").trim();
  const notes = appended.length
    ? [existingNotes, [`Merged from ${fromName} (${fromHandle})`, ...appended].join("\n")].filter(Boolean).join("\n\n")
    : existingNotes;
  if (notes.length > CONTACT_NOTES_MAX_LENGTH) {
    return {
      refused: "notes_too_long",
      message:
        `The merged notes would be ${notes.length} characters, over the ${CONTACT_NOTES_MAX_LENGTH} a contact holds. ` +
        `Shorten the notes of either contact, then merge again.`,
    };
  }

  // Channels. Where `into` already has the address, one copy stays: the
  // verified one, else `into`'s. Another contact in `into`'s list holding it
  // refuses the merge, since the per-list uniqueness would otherwise fail.
  const fromChannels = db.prepare("SELECT * FROM contact_channels WHERE contactId = ?").all(fromId) as Row[];
  let movedChannels = 0;
  let droppedChannels = 0;
  for (const channel of fromChannels) {
    const channelId = String(channel.id);
    const twin = db
      .prepare("SELECT id, verified FROM contact_channels WHERE contactId = ? AND channel = ? AND address = ?")
      .get(...sqlParams(intoId, channel.channel, channel.address)) as Row | undefined;
    if (twin) {
      const keepFrom = Number(channel.verified) === 1 && Number(twin.verified) !== 1;
      const [kept, dropped] = keepFrom ? [channelId, String(twin.id)] : [String(twin.id), channelId];
      db.prepare("UPDATE contact_channels SET notifyVia = ? WHERE notifyVia = ? AND contactId IN (?, ?)").run(
        ...sqlParams(kept, dropped, fromId, intoId),
      );
      db.prepare("DELETE FROM contact_channels WHERE id = ?").run(dropped);
      droppedChannels += 1;
      if (!keepFrom) {
        continue;
      }
    }
    const holder = db
      .prepare(
        "SELECT c.displayName AS displayName FROM contact_channels ch JOIN contacts c ON c.id = ch.contactId WHERE ch.listId = ? AND ch.channel = ? AND ch.address = ? AND ch.contactId NOT IN (?, ?) LIMIT 1",
      )
      .get(...sqlParams(intoListId, channel.channel, channel.address, fromId, intoId)) as Row | undefined;
    if (holder) {
      return {
        refused: "address_in_use",
        message: `${String(holder.displayName)} already holds ${String(channel.channel)} address ${JSON.stringify(String(channel.address))} in the target's list; resolve that first.`,
      };
    }
    const nextPosRow = db
      .prepare("SELECT COALESCE(MAX(position), -1) + 1 AS nextPos FROM contact_channels WHERE contactId = ?")
      .get(intoId) as { nextPos?: number } | undefined;
    db.prepare("UPDATE contact_channels SET contactId = ?, listId = ?, position = ?, updatedAt = ? WHERE id = ?").run(
      ...sqlParams(intoId, intoListId, nextPosRow?.nextPos ?? 0, now, channelId),
    );
    movedChannels += 1;
  }

  // Tags, united in `into`'s order then `from`'s new ones.
  const tags = [...new Set([...tagsOf(into), ...tagsOf(from)])];

  // History: `from`, and whatever had been merged into `from` (re-pointed below).
  const mergedFrom = [
    ...readMergedFrom(intoMeta.mergedFrom),
    { id: fromId, handle: fromHandle, displayName: fromName },
    ...readMergedFrom(fromMeta.mergedFrom),
  ];
  const nextMeta: Record<string, unknown> = {
    ...intoMeta,
    ...(notes ? { notes } : {}),
    mergedFrom,
    mergedAt: now,
    mergedBy: params.by,
  };
  if (nextMeta.connection === undefined && fromMeta.connection !== undefined) {
    nextMeta.connection = fromMeta.connection;
    if (nextMeta.claimedName === undefined && fromMeta.claimedName !== undefined) {
      nextMeta.claimedName = fromMeta.claimedName;
    }
  }

  // The picture: `into`'s, else `from`'s with who filed it.
  const intoAvatar = localContactAvatarRef(into.avatarRef);
  const fromAvatar = localContactAvatarRef(from.avatarRef);
  const takeAvatar = !intoAvatar && fromAvatar !== null;
  const orphanedUpload = !takeAvatar && fromAvatar && from.avatarSource === "operator" ? fromId : null;
  db.prepare(
    `UPDATE contacts
        SET tags = ?, metadata = ?,
            avatarRef = CASE WHEN ? = 1 THEN ? ELSE avatarRef END,
            avatarSource = CASE WHEN ? = 1 THEN ? ELSE avatarSource END,
            updatedAt = ?
      WHERE id = ?`,
  ).run(
    ...sqlParams(
      JSON.stringify(tags),
      JSON.stringify(nextMeta),
      takeAvatar ? 1 : 0,
      fromAvatar,
      takeAvatar ? 1 : 0,
      takeAvatar ? readAvatarSource(from.avatarSource) : null,
      now,
      intoId,
    ),
  );

  // `from` becomes a tombstone in `into`'s list (never a primary there), and
  // anything merged into it points at `into` instead, so a pointer is always
  // one hop from a live contact.
  db.prepare("UPDATE contacts SET mergedInto = ?, listId = ?, isPrimary = 0, updatedAt = ? WHERE id = ?").run(
    ...sqlParams(intoId, intoListId, now, fromId),
  );
  db.prepare("UPDATE contacts SET mergedInto = ?, listId = ? WHERE mergedInto = ?").run(
    ...sqlParams(intoId, intoListId, fromId),
  );
  return { ok: true, fromId, intoId, movedChannels, droppedChannels, orphanedUpload };
}

// ---------------------------------------------------------------------------
// Contact lists: CRUD
// ---------------------------------------------------------------------------

export interface CreateContactListInput {
  /** Stable id like 'list_main' or 'list_<slug>'. Auto-generated when omitted. */
  id?: string;
  name: string;
  description?: string | null;
  projectIds?: string[];
}

export function createContactList(input: CreateContactListInput): ContactList {
  const id = input.id?.trim() || `clist_${ulid()}`;
  const now = nowIso();
  try {
    getDb()
      .prepare(`INSERT INTO contact_lists (id, name, description, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)`)
      .run(...sqlParams(id, input.name, input.description ?? null, now, now));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/UNIQUE constraint failed.*contact_lists/i.test(msg)) {
      throw new Error(`A contact list named '${input.name}' already exists.`, { cause: err });
    }
    throw err;
  }
  const created = getContactList(id);
  if (!created) {
    throw new Error(`createContactList: row ${id} not visible after insert`);
  }
  ensureProjectEntityLinked("contact_list", id, input.projectIds);
  return created;
}

export interface UpdateContactListInput {
  name?: string;
  description?: string | null;
}

export function updateContactList(id: string, patch: UpdateContactListInput): ContactList | null {
  const current = getContactList(id);
  if (!current) {
    return null;
  }
  const next = {
    name: patch.name ?? current.name,
    description: patch.description === undefined ? current.description : patch.description,
  };
  const now = nowIso();
  try {
    getDb()
      .prepare(`UPDATE contact_lists SET name = ?, description = ?, updatedAt = ? WHERE id = ?`)
      .run(...sqlParams(next.name, next.description, now, id));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/UNIQUE constraint failed.*contact_lists/i.test(msg)) {
      throw new Error(`A contact list named '${next.name}' already exists.`, { cause: err });
    }
    throw err;
  }
  return getContactList(id);
}

export function deleteContactList(id: string): boolean {
  if (id === MAIN_LIST_ID) {
    throw new Error("The 'main' contact list cannot be deleted.");
  }
  // Refuse to drop a list that still has contacts in it. The caller
  // should move the contacts to another list first (or delete them).
  // Live contacts only: a merged contact lives in its target's list and goes
  // with it, so one left here points at a contact already gone.
  const occupants = getDb()
    .prepare("SELECT COUNT(*) as n FROM contacts WHERE listId = ? AND mergedInto IS NULL")
    .get(id) as { n: number } | undefined;
  if (occupants && occupants.n > 0) {
    throw new Error(
      `Cannot delete contact list '${id}': ${occupants.n} contact(s) still belong to it. Move or delete them first.`,
    );
  }
  const result = getDb().prepare("DELETE FROM contact_lists WHERE id = ?").run(id);
  const deleted = Number(result.changes) > 0;
  if (deleted) {
    getDb().prepare("DELETE FROM contacts WHERE listId = ? AND mergedInto IS NOT NULL").run(id);
    deleteLinksForEntity("contact_list", id);
  }
  return deleted;
}

export function getContactList(id: string): ContactList | null {
  const row = getDb().prepare("SELECT * FROM contact_lists WHERE id = ?").get(id) as Row | undefined;
  return row ? rowToList(row) : null;
}

export function getContactListByName(name: string): ContactList | null {
  const row = getDb().prepare("SELECT * FROM contact_lists WHERE name = ?").get(name) as Row | undefined;
  return row ? rowToList(row) : null;
}

export function listContactLists(): ContactList[] {
  const rows = getDb().prepare("SELECT * FROM contact_lists ORDER BY (id = 'list_main') DESC, name ASC").all() as Row[];
  return rows.map(rowToList);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function nowIso(): string {
  return new Date().toISOString();
}

function ulid(): string {
  return randomUUID().replace(/-/g, "");
}
