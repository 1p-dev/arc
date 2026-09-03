// Contacts directory — CRUD + lookups.
//
// Backs target resolution for `ask_human` / `notify_human` and the
// agent-facing contact_* tools. The schema lives in the runtime's
// easy-db/orchestration-schema.ts (tables `contacts` + `contact_channels`);
// this module is the only
// place that writes or reads those tables outside of the schema
// migration itself. See planning/runtime/CONTACTS.md § 2.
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

import { randomUUID } from "node:crypto";
import { getOrchestrationDb as getDb, sqlParams } from "../../easy-db/orchestration-store.js";
import { ensureProjectEntityLinked } from "../../projects/entity-links.js";
import { deleteLinksForEntity } from "../../projects/store.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import { type Contact, type ContactChannel, type ContactKind, type ContactList, type ContactRef } from "./types.js";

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

// ---------------------------------------------------------------------------
// Row marshalling
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

function rowToContact(row: Row, channels: ContactChannel[]): Contact {
  const parsedMeta = row.metadata == null ? null : safeJson(row.metadata);
  const tagsParsed = safeJson(row.tags);
  const tags = Array.isArray(tagsParsed) ? tagsParsed.filter((v): v is string => typeof v === "string") : [];
  return {
    id: String(row.id),
    listId: (row.listId as string | null) ?? MAIN_LIST_ID,
    workspaceId: textFromUnknown(row.workspaceId ?? DEFAULT_CONTACTS_WORKSPACE_ID),
    displayName: String(row.displayName),
    kind: String(row.kind) as ContactKind,
    isPrimary: Number(row.isPrimary) === 1,
    metadata: parsedMeta && !Array.isArray(parsedMeta) ? parsedMeta : null,
    tags,
    channels,
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt),
  };
}

function rowToChannel(row: Row): ContactChannel {
  const urgencies = (() => {
    const parsed = safeJson(row.urgencies);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  })();
  return {
    id: String(row.id),
    contactId: String(row.contactId),
    listId: (row.listId as string | null) ?? MAIN_LIST_ID,
    channel: String(row.channel),
    account: (row.account as string | null) ?? null,
    address: String(row.address),
    urgencies,
    priority: Number(row.priority ?? 0),
    verified: Number(row.verified) === 1,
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
  isPrimary?: boolean;
  metadata?: Record<string, unknown> | null;
  tags?: string[];
}

export function createContact(input: CreateContactInput): Contact {
  const id = input.id?.trim() || `contact_${ulid()}`;
  const listId = input.listId?.trim() || MAIN_LIST_ID;
  const workspaceId = input.workspaceId?.trim() || DEFAULT_CONTACTS_WORKSPACE_ID;
  const now = nowIso();
  getDb()
    .prepare(
      `INSERT INTO contacts (id, listId, workspaceId, displayName, kind, isPrimary, metadata, tags, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ...sqlParams(
        id,
        listId,
        workspaceId,
        input.displayName,
        input.kind,
        input.isPrimary ? 1 : 0,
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
  return created;
}

export interface UpdateContactInput {
  displayName?: string;
  kind?: ContactKind;
  isPrimary?: boolean;
  metadata?: Record<string, unknown> | null;
  tags?: string[];
  /** Move the contact (and its channels) to a different list. */
  listId?: string;
}

export function updateContact(id: string, patch: UpdateContactInput): Contact | null {
  const current = getContact(id);
  if (!current) {
    return null;
  }
  const next: Required<Pick<Contact, "displayName" | "kind" | "isPrimary" | "listId" | "tags">> & {
    metadata: Record<string, unknown> | unknown[] | null;
  } = {
    displayName: patch.displayName ?? current.displayName,
    kind: patch.kind ?? current.kind,
    isPrimary: patch.isPrimary ?? current.isPrimary,
    listId: patch.listId ?? current.listId,
    tags: patch.tags ?? current.tags,
    metadata: patch.metadata === undefined ? current.metadata : patch.metadata,
  };
  const now = nowIso();
  getDb()
    .prepare(
      `UPDATE contacts
         SET listId = ?, displayName = ?, kind = ?, isPrimary = ?, metadata = ?, tags = ?, updatedAt = ?
         WHERE id = ?`,
    )
    .run(
      ...sqlParams(
        next.listId,
        next.displayName,
        next.kind,
        next.isPrimary ? 1 : 0,
        next.metadata == null ? null : JSON.stringify(next.metadata),
        JSON.stringify(next.tags),
        now,
        id,
      ),
    );
  // If the contact's list changed, sync child channel rows so the
  // UNIQUE(listId, channel, address) constraint applies in the new
  // partition.
  if (next.listId !== current.listId) {
    getDb()
      .prepare(`UPDATE contact_channels SET listId = ?, updatedAt = ? WHERE contactId = ?`)
      .run(...sqlParams(next.listId, now, id));
  }
  return getContact(id);
}

export function deleteContact(id: string): boolean {
  // Channel rows cascade via ON DELETE CASCADE.
  const result = getDb().prepare("DELETE FROM contacts WHERE id = ?").run(id);
  return Number(result.changes) > 0;
}

// ---------------------------------------------------------------------------
// Contacts: read
// ---------------------------------------------------------------------------

export function getContact(id: string): Contact | null {
  const row = getDb().prepare("SELECT * FROM contacts WHERE id = ?").get(id) as Row | undefined;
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
   * flow runs in. See engram/inbox/2026-05-17-contacts-drop-workspace-scoping.md.
   */
  workspaceId?: string;
  kind?: ContactKind;
  /** Substring match on displayName (case-insensitive). */
  query?: string;
  /** Match contacts that carry ALL of the named tags. */
  tags?: string[];
  limit?: number;
  offset?: number;
}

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
  if (filter.kind) {
    clauses.push("kind = ?");
    args.push(filter.kind);
  }
  if (filter.query?.trim()) {
    // Name OR tag: one search box covers both, so an operator who remembers a
    // contact by what they are ("supplier") finds them without knowing that
    // tags are filtered separately. `tags` is a JSON array column, so this is a
    // substring match over the serialised form -- deliberately loose, the same
    // way the name match is. An exact, all-of-these-tags filter is still the
    // `tags` parameter, which is unchanged.
    const needle = `%${filter.query.toLowerCase().trim()}%`;
    clauses.push("(LOWER(displayName) LIKE ? OR LOWER(tags) LIKE ?)");
    args.push(needle, needle);
  }
  return { clauses, args };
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
    ? `SELECT * FROM contacts WHERE ${clauses.join(" AND ")} ORDER BY isPrimary DESC, displayName ASC`
    : `SELECT * FROM contacts WHERE ${clauses.join(" AND ")} ORDER BY isPrimary DESC, displayName ASC LIMIT ${limit} OFFSET ${offset}`;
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
 * Count contacts matching the same predicate listContacts uses (listId +
 * kind + query). Lets a paged caller know the total so it can tell when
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
         WHERE listId = ? AND kind = ? AND isPrimary = 1
         LIMIT 1`,
    )
    .get(...sqlParams(listId, kind)) as Row | undefined;
  if (!row) {
    return null;
  }
  return rowToContact(row, listChannelsForContact(String(row.id)));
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

export interface AddChannelInput {
  id?: string;
  contactId: string;
  channel: string;
  account?: string | null;
  address: string;
  urgencies?: string[];
  priority?: number;
  verified?: boolean;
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
  const id = input.id?.trim() || `cch_${ulid()}`;
  const now = nowIso();
  const urgenciesJson = JSON.stringify(input.urgencies ?? []);
  // Look up the parent contact's listId so we can denormalise it onto
  // the channel row (UNIQUE(listId, channel, address) lives on the
  // channels table).
  const parentRow = getDb().prepare("SELECT listId FROM contacts WHERE id = ?").get(input.contactId) as
    | { listId?: string }
    | undefined;
  if (!parentRow) {
    throw new Error(`addChannel: parent contact '${input.contactId}' not found`);
  }
  const listId = parentRow.listId ?? MAIN_LIST_ID;
  try {
    getDb()
      .prepare(
        `INSERT INTO contact_channels
           (id, contactId, listId, channel, account, address, urgencies, priority, verified, notifyVia, createdAt, updatedAt)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ...sqlParams(
          id,
          input.contactId,
          listId,
          input.channel,
          input.account ?? null,
          input.address,
          urgenciesJson,
          input.priority ?? 0,
          input.verified ? 1 : 0,
          input.notifyVia ?? null,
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
        .get(...sqlParams(listId, input.channel, input.address)) as { contactId?: string } | undefined;
      throw new ContactChannelAddressInUseError(listId, input.channel, input.address, existing?.contactId ?? null);
    }
    throw err;
  }
  const created = getChannel(id);
  if (!created) {
    throw new Error(`addChannel: row ${id} not visible after insert`);
  }
  return created;
}

export interface UpdateChannelInput {
  account?: string | null;
  address?: string;
  urgencies?: string[];
  priority?: number;
  verified?: boolean;
  notifyVia?: string | null;
}

export function updateChannel(id: string, patch: UpdateChannelInput): ContactChannel | null {
  const current = getChannel(id);
  if (!current) {
    return null;
  }
  const next = {
    account: patch.account === undefined ? current.account : patch.account,
    address: patch.address ?? current.address,
    urgencies: patch.urgencies ?? current.urgencies,
    priority: patch.priority ?? current.priority,
    verified: patch.verified === undefined ? current.verified : patch.verified,
    notifyVia: patch.notifyVia === undefined ? current.notifyVia : patch.notifyVia,
  };
  const now = nowIso();
  try {
    getDb()
      .prepare(
        `UPDATE contact_channels
           SET account = ?, address = ?, urgencies = ?, priority = ?, verified = ?, notifyVia = ?, updatedAt = ?
           WHERE id = ?`,
      )
      .run(
        ...sqlParams(
          next.account,
          next.address,
          JSON.stringify(next.urgencies),
          next.priority,
          next.verified ? 1 : 0,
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
  return getChannel(id);
}

export function deleteChannel(id: string): boolean {
  const result = getDb().prepare("DELETE FROM contact_channels WHERE id = ?").run(id);
  return Number(result.changes) > 0;
}

export function getChannel(id: string): ContactChannel | null {
  const row = getDb().prepare("SELECT * FROM contact_channels WHERE id = ?").get(id) as Row | undefined;
  return row ? rowToChannel(row) : null;
}

function listChannelsForContact(contactId: string): ContactChannel[] {
  const rows = getDb()
    .prepare("SELECT * FROM contact_channels WHERE contactId = ? ORDER BY priority DESC, createdAt ASC")
    .all(contactId) as Row[];
  return rows.map(rowToChannel);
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
  const occupants = getDb().prepare("SELECT COUNT(*) as n FROM contacts WHERE listId = ?").get(id) as
    | { n: number }
    | undefined;
  if (occupants && occupants.n > 0) {
    throw new Error(
      `Cannot delete contact list '${id}': ${occupants.n} contact(s) still belong to it. Move or delete them first.`,
    );
  }
  const result = getDb().prepare("DELETE FROM contact_lists WHERE id = ?").run(id);
  const deleted = Number(result.changes) > 0;
  if (deleted) {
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
