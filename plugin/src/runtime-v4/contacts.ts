// Contacts directory — CRUD + lookups.
//
// Backs target resolution for `ask_human` / `notify_human` and the
// agent-facing contact_* tools. The schema lives in plugin/src/db.ts
// (tables `contacts` + `contact_channels`); this module is the only
// place that writes or reads those tables outside of the schema
// migration itself. See planning/runtime-v4/CONTACTS.md § 2.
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
import { getDb, sqlParams } from "../db.js";
import type { Contact, ContactChannel, ContactKind, ContactRef } from "./types.js";

/**
 * v1 single-tenant workspace identifier.
 *
 * The schema partitions by workspaceId because multi-workspace
 * tenancy is on the long-term roadmap, but the current OpenClaw
 * install is one workspace per process. Until tenancy lands, every
 * v4 read/write that touches contacts uses this constant — keeping
 * a single partition makes target.kind='operator' resolution work
 * without the caller needing to know the workspace.
 *
 * When multi-tenant lands, callers thread a real workspaceId
 * through and this constant is removed.
 */
export const DEFAULT_CONTACTS_WORKSPACE_ID = "default";

// ---------------------------------------------------------------------------
// Row marshalling
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

function rowToContact(row: Row, channels: ContactChannel[]): Contact {
  const parsedMeta = row.metadata == null ? null : safeJson(row.metadata);
  return {
    id: String(row.id),
    workspaceId: String(row.workspaceId),
    displayName: String(row.displayName),
    kind: String(row.kind) as ContactKind,
    isPrimary: Number(row.isPrimary) === 1,
    metadata: parsedMeta && !Array.isArray(parsedMeta) ? parsedMeta : null,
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

function safeJson(value: unknown): Record<string, unknown> | unknown[] | null {
  if (value == null) return null;
  try {
    return JSON.parse(String(value));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Contacts: create / update / delete
// ---------------------------------------------------------------------------

export interface CreateContactInput {
  id?: string;
  workspaceId: string;
  displayName: string;
  kind: ContactKind;
  isPrimary?: boolean;
  metadata?: Record<string, unknown> | null;
}

export function createContact(input: CreateContactInput): Contact {
  const id = input.id?.trim() || `contact_${ulid()}`;
  const now = nowIso();
  getDb()
    .prepare(
      `INSERT INTO contacts (id, workspaceId, displayName, kind, isPrimary, metadata, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ...sqlParams(
        id,
        input.workspaceId,
        input.displayName,
        input.kind,
        input.isPrimary ? 1 : 0,
        input.metadata == null ? null : JSON.stringify(input.metadata),
        now,
        now,
      ),
    );
  const created = getContact(id);
  if (!created) throw new Error(`createContact: row ${id} not visible after insert`);
  return created;
}

export interface UpdateContactInput {
  displayName?: string;
  kind?: ContactKind;
  isPrimary?: boolean;
  metadata?: Record<string, unknown> | null;
}

export function updateContact(id: string, patch: UpdateContactInput): Contact | null {
  const current = getContact(id);
  if (!current) return null;
  const next: Required<Pick<Contact, "displayName" | "kind" | "isPrimary">> & {
    metadata: Record<string, unknown> | unknown[] | null;
  } = {
    displayName: patch.displayName ?? current.displayName,
    kind: patch.kind ?? current.kind,
    isPrimary: patch.isPrimary ?? current.isPrimary,
    metadata: patch.metadata === undefined ? current.metadata : patch.metadata,
  };
  const now = nowIso();
  getDb()
    .prepare(
      `UPDATE contacts
         SET displayName = ?, kind = ?, isPrimary = ?, metadata = ?, updatedAt = ?
         WHERE id = ?`,
    )
    .run(
      ...sqlParams(
        next.displayName,
        next.kind,
        next.isPrimary ? 1 : 0,
        next.metadata == null ? null : JSON.stringify(next.metadata),
        now,
        id,
      ),
    );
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
  if (!row) return null;
  const channels = listChannelsForContact(String(row.id));
  return rowToContact(row, channels);
}

export interface ListContactsFilter {
  workspaceId: string;
  kind?: ContactKind;
  /** Substring match on displayName (case-insensitive). */
  query?: string;
  limit?: number;
}

export function listContacts(filter: ListContactsFilter): Contact[] {
  const clauses = ["workspaceId = ?"];
  const args: unknown[] = [filter.workspaceId];
  if (filter.kind) {
    clauses.push("kind = ?");
    args.push(filter.kind);
  }
  if (filter.query?.trim()) {
    clauses.push("LOWER(displayName) LIKE ?");
    args.push(`%${filter.query.toLowerCase().trim()}%`);
  }
  const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
  const rows = getDb()
    .prepare(
      `SELECT * FROM contacts WHERE ${clauses.join(" AND ")} ORDER BY isPrimary DESC, displayName ASC LIMIT ${limit}`,
    )
    .all(...sqlParams(...args)) as Row[];
  // Hydrate channels in one extra query each — N+1 is fine at "thousands"
  // scale and we always want them inline. If profiling shows this hurts
  // we'll switch to a single JOIN.
  return rows.map((r) => rowToContact(r, listChannelsForContact(String(r.id))));
}

/** Get the primary operator (or other-kind primary) for a workspace. */
export function getPrimaryContact(workspaceId: string, kind: ContactKind): Contact | null {
  const row = getDb()
    .prepare(
      `SELECT * FROM contacts
         WHERE workspaceId = ? AND kind = ? AND isPrimary = 1
         LIMIT 1`,
    )
    .get(...sqlParams(workspaceId, kind)) as Row | undefined;
  if (!row) return null;
  return rowToContact(row, listChannelsForContact(String(row.id)));
}

/** Compact form for UI / agent tools where channels aren't needed. */
export function listContactRefs(filter: ListContactsFilter): ContactRef[] {
  return listContacts(filter).map((c) => ({ id: c.id, displayName: c.displayName, kind: c.kind }));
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

export function addChannel(input: AddChannelInput): ContactChannel {
  const id = input.id?.trim() || `cch_${ulid()}`;
  const now = nowIso();
  const urgenciesJson = JSON.stringify(input.urgencies ?? []);
  getDb()
    .prepare(
      `INSERT INTO contact_channels
         (id, contactId, channel, account, address, urgencies, priority, verified, notifyVia, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ...sqlParams(
        id,
        input.contactId,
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
  const created = getChannel(id);
  if (!created) throw new Error(`addChannel: row ${id} not visible after insert`);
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
  if (!current) return null;
  const next = {
    account: patch.account === undefined ? current.account : patch.account,
    address: patch.address ?? current.address,
    urgencies: patch.urgencies ?? current.urgencies,
    priority: patch.priority ?? current.priority,
    verified: patch.verified === undefined ? current.verified : patch.verified,
    notifyVia: patch.notifyVia === undefined ? current.notifyVia : patch.notifyVia,
  };
  const now = nowIso();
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
  const row = getDb()
    .prepare(`SELECT * FROM contact_channels WHERE ${clauses.join(" AND ")} LIMIT 1`)
    .get(...sqlParams(...args)) as Row | undefined;
  if (!row) return null;
  const ch = rowToChannel(row);
  const contact = getContact(ch.contactId);
  if (!contact) return null;
  return { channel: ch, contact };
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
