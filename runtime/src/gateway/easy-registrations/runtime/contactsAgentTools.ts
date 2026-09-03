// Agent-facing tools for managing the contacts directory.
//
// The flow runtime needs a "phone book" (CONTACTS.md), and the
// operator should be able to curate it through conversation — the UI
// surface is a nice-to-have, but the LLM-side tool is the load-bearing
// path. One tool, `contacts_manage`, handles every mutation; the
// read-side is already exposed through rt.contacts.find / get (see
// contactsVerbs.ts) which agents can hit via the same runtime methods.
//
// Actions:
//   contact.create   — add a person
//   contact.update   — change displayName/kind/isPrimary/metadata
//   contact.delete   — remove a person (cascades channel rows)
//   channel.add      — add a way to reach a person
//   channel.update   — change a channel row
//   channel.delete   — remove a channel row
//   list             — read-side convenience (works without arguments)
//
// All actions require a workspaceId; the tool factory captures the
// agent's workspace at registration time so the LLM doesn't have to
// pass it. SURFACE.md / CONTACTS.md § 4.

import { randomUUID } from "node:crypto";
import {
  addChannel,
  ContactChannelAddressInUseError,
  countContacts,
  createContact,
  createContactList,
  deleteChannel,
  deleteContact,
  deleteContactList,
  getChannel,
  getContact,
  getContactList,
  getContactListByName,
  listAllContacts,
  listContactLists,
  listContacts,
  MAIN_LIST_ID,
  updateChannel,
  updateContact,
  updateContactList,
} from "../../../flowdown/runtime/contacts.js";
import type { ContactKind } from "../../../flowdown/runtime/types.js";
import { resolveCreationProjectIds } from "../../../projects/store.js";
import { textFromUnknown } from "../../../shared/unknown-text.js";

type ToolResult = { status: "ok"; [k: string]: unknown } | { status: "error"; error: string; message: string };

function ok(data: Record<string, unknown> = {}): ToolResult {
  return { status: "ok", ...data };
}

function err(code: string, message: string): ToolResult {
  return { status: "error", error: code, message };
}

// Channel capability matrix mirrors CONTACTS.md § 1. Used here to
// validate that the supplied `address` is a legal grammar for the
// channel before we touch the DB.
type CapabilityFlags = {
  persistentAddress: boolean;
  sessionPointer: boolean;
  autoMint: boolean;
};
const CAPABILITIES: Record<string, CapabilityFlags> = {
  telegram: { persistentAddress: true, sessionPointer: false, autoMint: false },
  whatsapp: { persistentAddress: true, sessionPointer: false, autoMint: false },
  slack: { persistentAddress: true, sessionPointer: false, autoMint: false },
  sms: { persistentAddress: true, sessionPointer: false, autoMint: false },
  email: { persistentAddress: true, sessionPointer: false, autoMint: false },
  web: { persistentAddress: false, sessionPointer: true, autoMint: true },
};

function validateAddressForChannel(channel: string, address: string): string | null {
  const caps = CAPABILITIES[channel];
  if (!caps) {
    // Unknown channels — let the operator add a row anyway; the
    // (channel, address) tuple still composes, target resolution
    // just won't have an outbound path until a plugin registers.
    return null;
  }
  if (address === "new") {
    return caps.autoMint
      ? null
      : `Channel '${channel}' does not support address='new' (auto-mint). Use a persistent address or session:<id>.`;
  }
  if (address.startsWith("session:")) {
    return caps.sessionPointer
      ? null
      : `Channel '${channel}' does not support session:<id> addresses. Use a persistent address.`;
  }
  return caps.persistentAddress
    ? null
    : `Channel '${channel}' does not support persistent addresses. Use 'new' or 'session:<id>'.`;
}

export function createContactsManageTool(workspaceId: string | undefined) {
  return {
    name: "contacts_manage",
    label: "Contacts Directory",
    description:
      "Add, update, list, or remove people (and their channels) in a contacts directory. The directory is " +
      "partitioned into named lists (default 'main'); pass `listId` to target another list (e.g. a guest list). " +
      "Once a contact has at least one channel row, flows can target them with " +
      "rt.ask_human({target:{kind:'contact', id:'<id>'}}) or rt.ask_human({target:{kind:'operator'}}) for " +
      "the primary operator of that list. Pass {action: 'list'} to inspect what's already set up. " +
      "Address uniqueness is enforced PER LIST: the same email/telegram-id can't belong to two contacts " +
      "in the same list, but it can appear in different lists. To manage the lists themselves, use the " +
      "contact_lists_manage tool.",
    parameters: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: [
            "contact.create",
            "contact.update",
            "contact.delete",
            "channel.add",
            "channel.update",
            "channel.delete",
            "list",
          ],
          description: "The operation to perform.",
        },
        // scope
        listId: {
          type: "string",
          description:
            "Target contact list id. Defaults to 'list_main' when omitted. Use contact_lists_manage to discover available lists.",
        },
        // contact-shaped fields
        id: {
          type: "string",
          description: "For contact.create: optional stable slug like 'frank'. For *.update/*.delete: the row id.",
        },
        displayName: { type: "string", description: "Human name (e.g. 'Frank Smith', 'Customer Support')." },
        kind: { type: "string", enum: ["operator", "team", "customer", "external"], description: "Contact category." },
        isPrimary: {
          type: "boolean",
          description: "Mark as the primary contact of its kind for the list (at most one per (list, kind) pair).",
        },
        metadata: {
          type: "object",
          description: "Free-form notes attached to the contact (e.g. {notes: '...', timezone: '...'}).",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Free-form labels for ad-hoc filtering within a list (e.g. ['VIP','beta']).",
        },
        // channel-shaped fields
        contactId: { type: "string", description: "Owning contact id (for channel.add)." },
        channel: { type: "string", description: "Channel id like 'telegram', 'email', 'web', 'slack'." },
        account: { type: "string", description: "Our-side account/bot id (which inbox/bot delivers to this contact)." },
        address: {
          type: "string",
          description: "Channel-specific destination: chat_id, email, 'session:<id>', or 'new' (auto-mint).",
        },
        urgencies: {
          type: "array",
          items: { type: "string" },
          description: "Allowlist of urgencies this channel accepts. Empty = any. Examples: ['normal','critical'].",
        },
        priority: { type: "number", description: "Within-urgency ordering. Higher wins." },
        verified: {
          type: "boolean",
          description: "Set true once a test send succeeded; affects UI display, not routing.",
        },
        notifyVia: {
          type: "string",
          description: "Required when address='new'. References another channel row id to notify on auto-mint.",
        },
        // list-shape filters
        query: { type: "string", description: "For action='list': substring match on displayName." },
        filterTags: {
          type: "array",
          items: { type: "string" },
          description: "For action='list': only return contacts that carry ALL of these tags.",
        },
        limit: { type: "number", description: "For action='list': max rows (default 50, cap 500)." },
        offset: {
          type: "number",
          description:
            "For action='list': pagination offset (default 0). The result carries `total`, `hasMore`, and `nextOffset` so you can page reliably.",
        },
        all: {
          type: "boolean",
          description:
            "For action='list': return EVERY matching contact, paging internally (ignores limit/offset). Use to enumerate a whole list.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>): Promise<ToolResult> {
      if (!workspaceId) {
        return err("no_workspace", "contacts_manage requires a workspace context.");
      }
      const action = textFromUnknown(params.action ?? "");
      const listId = optString(params.listId) || MAIN_LIST_ID;
      switch (action) {
        case "contact.create":
          return doContactCreate(workspaceId, listId, params);
        case "contact.update":
          return doContactUpdate(params);
        case "contact.delete":
          return doContactDelete(params);
        case "channel.add":
          return doChannelAdd(params);
        case "channel.update":
          return doChannelUpdate(params);
        case "channel.delete":
          return doChannelDelete(params);
        case "list":
          return doList(listId, params);
        default:
          return err("invalid_action", `Unknown action: ${action}`);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Contact lists tool — separate surface for list CRUD
// ---------------------------------------------------------------------------

export function createContactListsManageTool(_workspaceId: string | undefined, sessionKey?: string) {
  return {
    name: "contact_lists_manage",
    label: "Contact Lists",
    description:
      "Create, rename, describe, list, or delete CONTACT LISTS — the named directories that own contacts. " +
      "Each list is its own phone book; addresses are unique per list. The 'list_main' list is auto-seeded " +
      "and cannot be deleted. Use this to set up guest lists, team rosters, customer segments, etc., then " +
      "use contacts_manage with `listId: '<id>'` to add people to them.",
    parameters: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["create", "update", "delete", "get", "getByName", "list"],
          description: "The operation to perform.",
        },
        id: {
          type: "string",
          description: "List id. Required for update/delete/get. Optional for create (auto-generated when omitted).",
        },
        name: {
          type: "string",
          description:
            "Human-readable list name (e.g. 'Conference 2026 attendees'). Required for create. Unique across lists.",
        },
        description: { type: "string", description: "Optional free-text description of what the list is for." },
      },
    },
    async execute(_id: string, params: Record<string, unknown>): Promise<ToolResult> {
      const action = textFromUnknown(params.action ?? "");
      try {
        switch (action) {
          case "create": {
            const name = optString(params.name);
            if (!name) {
              return err("missing_field", "name is required");
            }
            // The list belongs to this chat's Project and there is no
            // parameter to place it elsewhere (#629). The UI creates lists
            // through the `contacts.lists.create` RPC instead, which still
            // carries the operator's selected Project.
            const projectIds = resolveCreationProjectIds({ sessionKey });
            const list = createContactList({
              id: optString(params.id) || undefined,
              name,
              description: typeof params.description === "string" ? params.description : null,
              projectIds,
            });
            return ok({ list });
          }
          case "update": {
            const id = optString(params.id);
            if (!id) {
              return err("missing_field", "id is required");
            }
            const patch: Parameters<typeof updateContactList>[1] = {};
            if (typeof params.name === "string") {
              patch.name = params.name;
            }
            if (params.description !== undefined) {
              patch.description = typeof params.description === "string" ? params.description : null;
            }
            const updated = updateContactList(id, patch);
            if (!updated) {
              return err("not_found", `Contact list '${id}' not found`);
            }
            return ok({ list: updated });
          }
          case "delete": {
            const id = optString(params.id);
            if (!id) {
              return err("missing_field", "id is required");
            }
            const removed = deleteContactList(id);
            return removed ? ok({ deletedId: id }) : err("not_found", `Contact list '${id}' not found`);
          }
          case "get": {
            const id = optString(params.id);
            if (!id) {
              return err("missing_field", "id is required");
            }
            const list = getContactList(id);
            return list ? ok({ list }) : err("not_found", `Contact list '${id}' not found`);
          }
          case "getByName": {
            const name = optString(params.name);
            if (!name) {
              return err("missing_field", "name is required");
            }
            const list = getContactListByName(name);
            return list ? ok({ list }) : err("not_found", `No list named '${name}'`);
          }
          case "list": {
            return ok({ lists: listContactLists() });
          }
          default:
            return err("invalid_action", `Unknown action: ${action}`);
        }
      } catch (e) {
        return err("db_error", (e as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Contact actions
// ---------------------------------------------------------------------------

function doContactCreate(workspaceId: string, listId: string, params: Record<string, unknown>): ToolResult {
  const displayName = optString(params.displayName);
  const kind = optString(params.kind) as ContactKind | "";
  if (!displayName) {
    return err("missing_field", "displayName is required");
  }
  if (!kind || !["operator", "team", "customer", "external"].includes(kind)) {
    return err("invalid_kind", "kind must be one of operator|team|customer|external");
  }
  // Verify the target list exists so we surface a clear error rather
  // than relying on an FK violation that would be confusing.
  if (!getContactList(listId)) {
    return err("not_found", `Contact list '${listId}' not found. Use contact_lists_manage to create it first.`);
  }
  const id = optString(params.id) || `contact_${randomUUID().replace(/-/g, "")}`;
  const tags = Array.isArray(params.tags)
    ? (params.tags as unknown[]).filter((t): t is string => typeof t === "string")
    : [];
  try {
    const contact = createContact({
      id,
      listId,
      workspaceId,
      displayName,
      kind: kind,
      isPrimary: params.isPrimary === true,
      metadata: isPlainObject(params.metadata) ? params.metadata : null,
      tags,
    });
    return ok({ contact });
  } catch (e) {
    return err("db_error", (e as Error).message);
  }
}

function doContactUpdate(params: Record<string, unknown>): ToolResult {
  const id = optString(params.id);
  if (!id) {
    return err("missing_field", "id is required");
  }
  const patch: Parameters<typeof updateContact>[1] = {};
  if (typeof params.displayName === "string") {
    patch.displayName = params.displayName;
  }
  if (typeof params.kind === "string") {
    patch.kind = params.kind as ContactKind;
  }
  if (typeof params.isPrimary === "boolean") {
    patch.isPrimary = params.isPrimary;
  }
  if (typeof params.listId === "string") {
    patch.listId = params.listId;
  }
  if (Array.isArray(params.tags)) {
    patch.tags = (params.tags as unknown[]).filter((t): t is string => typeof t === "string");
  }
  if (params.metadata !== undefined) {
    patch.metadata = isPlainObject(params.metadata) ? params.metadata : null;
  }
  try {
    const updated = updateContact(id, patch);
    if (!updated) {
      return err("not_found", `Contact ${id} not found`);
    }
    return ok({ contact: updated });
  } catch (e) {
    return err("db_error", (e as Error).message);
  }
}

function doContactDelete(params: Record<string, unknown>): ToolResult {
  const id = optString(params.id);
  if (!id) {
    return err("missing_field", "id is required");
  }
  const removed = deleteContact(id);
  return removed ? ok({ deletedId: id }) : err("not_found", `Contact ${id} not found`);
}

// ---------------------------------------------------------------------------
// Channel actions
// ---------------------------------------------------------------------------

function doChannelAdd(params: Record<string, unknown>): ToolResult {
  const contactId = optString(params.contactId);
  const channel = optString(params.channel);
  const address = optString(params.address);
  if (!contactId) {
    return err("missing_field", "contactId is required");
  }
  if (!channel) {
    return err("missing_field", "channel is required");
  }
  if (!address) {
    return err("missing_field", "address is required");
  }

  const grammarErr = validateAddressForChannel(channel, address);
  if (grammarErr) {
    return err("invalid_address", grammarErr);
  }

  const notifyVia = optString(params.notifyVia) || null;
  if (address === "new" && !notifyVia) {
    return err(
      "missing_field",
      "address='new' (auto-mint) requires notifyVia=<another_channel_row_id> so the operator gets a heads-up when a new session is minted.",
    );
  }
  if (address !== "new" && notifyVia) {
    return err("invalid_argument", "notifyVia is only allowed on auto-mint rows (address='new').");
  }

  // Check that the target contact actually exists.
  if (!getContact(contactId)) {
    return err("not_found", `Contact ${contactId} not found`);
  }
  // Check that the notifyVia row, if supplied, points at a real row.
  if (notifyVia && !getChannel(notifyVia)) {
    return err("not_found", `notifyVia row ${notifyVia} not found`);
  }

  try {
    const ch = addChannel({
      contactId,
      channel,
      account: optString(params.account) || null,
      address,
      urgencies: Array.isArray(params.urgencies)
        ? (params.urgencies as unknown[]).filter((v): v is string => typeof v === "string")
        : [],
      priority: typeof params.priority === "number" ? params.priority : 0,
      verified: params.verified === true,
      notifyVia,
    });
    return ok({ channel: ch });
  } catch (e) {
    if (e instanceof ContactChannelAddressInUseError) {
      return err(
        "address_in_use",
        `${e.message}${e.existingContactId ? ` (existing contact: ${e.existingContactId})` : ""}`,
      );
    }
    return err("db_error", (e as Error).message);
  }
}

function doChannelUpdate(params: Record<string, unknown>): ToolResult {
  const id = optString(params.id);
  if (!id) {
    return err("missing_field", "id is required");
  }
  const current = getChannel(id);
  if (!current) {
    return err("not_found", `Channel row ${id} not found`);
  }

  const newAddress = typeof params.address === "string" ? params.address : current.address;
  const grammarErr = validateAddressForChannel(current.channel, newAddress);
  if (grammarErr) {
    return err("invalid_address", grammarErr);
  }

  const patch: Parameters<typeof updateChannel>[1] = {};
  if (typeof params.account === "string") {
    patch.account = params.account;
  }
  if (params.account === null) {
    patch.account = null;
  }
  if (typeof params.address === "string") {
    patch.address = params.address;
  }
  if (Array.isArray(params.urgencies)) {
    patch.urgencies = (params.urgencies as unknown[]).filter((v): v is string => typeof v === "string");
  }
  if (typeof params.priority === "number") {
    patch.priority = params.priority;
  }
  if (typeof params.verified === "boolean") {
    patch.verified = params.verified;
  }
  if (params.notifyVia === null) {
    patch.notifyVia = null;
  }
  if (typeof params.notifyVia === "string") {
    patch.notifyVia = params.notifyVia;
  }
  try {
    const updated = updateChannel(id, patch);
    if (!updated) {
      return err("not_found", `Channel row ${id} not found`);
    }
    return ok({ channel: updated });
  } catch (e) {
    if (e instanceof ContactChannelAddressInUseError) {
      return err(
        "address_in_use",
        `${e.message}${e.existingContactId ? ` (existing contact: ${e.existingContactId})` : ""}`,
      );
    }
    return err("db_error", (e as Error).message);
  }
}

function doChannelDelete(params: Record<string, unknown>): ToolResult {
  const id = optString(params.id);
  if (!id) {
    return err("missing_field", "id is required");
  }
  const removed = deleteChannel(id);
  return removed ? ok({ deletedId: id }) : err("not_found", `Channel row ${id} not found`);
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

function doList(listId: string, params: Record<string, unknown>): ToolResult {
  const kindRaw = optString(params.kind);
  const kind: ContactKind | undefined =
    kindRaw === "operator" || kindRaw === "team" || kindRaw === "customer" || kindRaw === "external"
      ? kindRaw
      : undefined;
  const query = optString(params.query) || undefined;
  const all = params.all === true;
  const limit = typeof params.limit === "number" ? params.limit : 50;
  const offset = typeof params.offset === "number" ? params.offset : 0;
  const filterTags = Array.isArray(params.filterTags)
    ? (params.filterTags as unknown[]).filter((v): v is string => typeof v === "string")
    : undefined;
  const baseFilter = { listId, kind, query, tags: filterTags };
  const total = countContacts(baseFilter);
  if (all) {
    const contacts = listAllContacts(baseFilter);
    return ok({ contacts, total, returned: contacts.length, hasMore: false, nextOffset: null });
  }
  const contacts = listContacts({ ...baseFilter, limit, offset });
  const effOffset = Math.max(offset, 0);
  const hasMore = effOffset + contacts.length < total;
  return ok({
    contacts,
    total,
    returned: contacts.length,
    offset: effOffset,
    limit,
    hasMore,
    nextOffset: hasMore ? effOffset + contacts.length : null,
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function optString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
