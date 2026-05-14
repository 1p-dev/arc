// Agent-facing tools for managing the contacts directory.
//
// The flow runtime needs a "phone book" (CONTACTS.md), and the
// operator should be able to curate it through conversation — the UI
// surface is a nice-to-have, but the LLM-side tool is the load-bearing
// path. One tool, `contacts_manage`, handles every mutation; the
// read-side is already exposed through rt.contacts.find / get (see
// contactsVerbs.ts) which agents can hit via the same gateway methods.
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
  createContact,
  deleteChannel,
  deleteContact,
  getChannel,
  getContact,
  listContacts,
  updateChannel,
  updateContact,
} from "./contacts.js";
import type { ContactKind } from "./types.js";

type ToolResult =
  | { status: "ok"; [k: string]: unknown }
  | { status: "error"; error: string; message: string };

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
      "Add, update, list, or remove people (and their channels) in the workspace's contacts directory. " +
      "Use this to set up who the operator is, what team members the system can reach, and which customers " +
      "are known. Once a contact has at least one channel row, flows can target them with " +
      "rt.ask_human({target:{kind:'contact', id:'<id>'}}) or rt.ask_human({target:{kind:'operator'}}) for " +
      "the primary operator. Pass {action: 'list'} to inspect what's already set up.",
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
        // contact-shaped fields
        id: { type: "string", description: "For contact.create: optional stable slug like 'frank'. For *.update/*.delete: the row id." },
        displayName: { type: "string", description: "Human name (e.g. 'Frank Smith', 'Customer Support')." },
        kind: { type: "string", enum: ["operator", "team", "customer", "external"], description: "Contact category." },
        isPrimary: { type: "boolean", description: "Mark as the primary contact of its kind for the workspace (at most one)." },
        metadata: { type: "object", description: "Free-form notes attached to the contact (e.g. {notes: '...', timezone: '...'})." },
        // channel-shaped fields
        contactId: { type: "string", description: "Owning contact id (for channel.add)." },
        channel: { type: "string", description: "Channel id like 'telegram', 'email', 'web', 'slack'." },
        account: { type: "string", description: "Our-side account/bot id (which inbox/bot delivers to this contact)." },
        address: { type: "string", description: "Channel-specific destination: chat_id, email, 'session:<id>', or 'new' (auto-mint)." },
        urgencies: { type: "array", items: { type: "string" }, description: "Allowlist of urgencies this channel accepts. Empty = any. Examples: ['normal','critical']." },
        priority: { type: "number", description: "Within-urgency ordering. Higher wins." },
        verified: { type: "boolean", description: "Set true once a test send succeeded; affects UI display, not routing." },
        notifyVia: { type: "string", description: "Required when address='new'. References another channel row id to notify on auto-mint." },
        // list-shape filters
        query: { type: "string", description: "For action='list': substring match on displayName." },
        limit: { type: "number", description: "For action='list': max rows (default 50, cap 500)." },
      },
    },
    async execute(_id: string, params: Record<string, unknown>): Promise<ToolResult> {
      if (!workspaceId) {
        return err("no_workspace", "contacts_manage requires a workspace context.");
      }
      const action = String(params.action ?? "");
      switch (action) {
        case "contact.create": return doContactCreate(workspaceId, params);
        case "contact.update": return doContactUpdate(params);
        case "contact.delete": return doContactDelete(params);
        case "channel.add":    return doChannelAdd(params);
        case "channel.update": return doChannelUpdate(params);
        case "channel.delete": return doChannelDelete(params);
        case "list":           return doList(workspaceId, params);
        default:               return err("invalid_action", `Unknown action: ${action}`);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Contact actions
// ---------------------------------------------------------------------------

function doContactCreate(workspaceId: string, params: Record<string, unknown>): ToolResult {
  const displayName = optString(params.displayName);
  const kind = optString(params.kind) as ContactKind | "";
  if (!displayName) return err("missing_field", "displayName is required");
  if (!kind || !["operator", "team", "customer", "external"].includes(kind)) {
    return err("invalid_kind", "kind must be one of operator|team|customer|external");
  }
  const id = optString(params.id) || `contact_${randomUUID().replace(/-/g, "")}`;
  try {
    const contact = createContact({
      id,
      workspaceId,
      displayName,
      kind: kind as ContactKind,
      isPrimary: params.isPrimary === true,
      metadata: isPlainObject(params.metadata) ? params.metadata : null,
    });
    return ok({ contact });
  } catch (e) {
    return err("db_error", (e as Error).message);
  }
}

function doContactUpdate(params: Record<string, unknown>): ToolResult {
  const id = optString(params.id);
  if (!id) return err("missing_field", "id is required");
  const patch: Parameters<typeof updateContact>[1] = {};
  if (typeof params.displayName === "string") patch.displayName = params.displayName;
  if (typeof params.kind === "string") patch.kind = params.kind as ContactKind;
  if (typeof params.isPrimary === "boolean") patch.isPrimary = params.isPrimary;
  if (params.metadata !== undefined) {
    patch.metadata = isPlainObject(params.metadata) ? params.metadata : null;
  }
  try {
    const updated = updateContact(id, patch);
    if (!updated) return err("not_found", `Contact ${id} not found`);
    return ok({ contact: updated });
  } catch (e) {
    return err("db_error", (e as Error).message);
  }
}

function doContactDelete(params: Record<string, unknown>): ToolResult {
  const id = optString(params.id);
  if (!id) return err("missing_field", "id is required");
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
  if (!contactId) return err("missing_field", "contactId is required");
  if (!channel) return err("missing_field", "channel is required");
  if (!address) return err("missing_field", "address is required");

  const grammarErr = validateAddressForChannel(channel, address);
  if (grammarErr) return err("invalid_address", grammarErr);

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
    return err("db_error", (e as Error).message);
  }
}

function doChannelUpdate(params: Record<string, unknown>): ToolResult {
  const id = optString(params.id);
  if (!id) return err("missing_field", "id is required");
  const current = getChannel(id);
  if (!current) return err("not_found", `Channel row ${id} not found`);

  const newAddress = typeof params.address === "string" ? params.address : current.address;
  const grammarErr = validateAddressForChannel(current.channel, newAddress);
  if (grammarErr) return err("invalid_address", grammarErr);

  const patch: Parameters<typeof updateChannel>[1] = {};
  if (typeof params.account === "string") patch.account = params.account;
  if (params.account === null) patch.account = null;
  if (typeof params.address === "string") patch.address = params.address;
  if (Array.isArray(params.urgencies)) {
    patch.urgencies = (params.urgencies as unknown[]).filter((v): v is string => typeof v === "string");
  }
  if (typeof params.priority === "number") patch.priority = params.priority;
  if (typeof params.verified === "boolean") patch.verified = params.verified;
  if (params.notifyVia === null) patch.notifyVia = null;
  if (typeof params.notifyVia === "string") patch.notifyVia = params.notifyVia;
  try {
    const updated = updateChannel(id, patch);
    if (!updated) return err("not_found", `Channel row ${id} not found`);
    return ok({ channel: updated });
  } catch (e) {
    return err("db_error", (e as Error).message);
  }
}

function doChannelDelete(params: Record<string, unknown>): ToolResult {
  const id = optString(params.id);
  if (!id) return err("missing_field", "id is required");
  const removed = deleteChannel(id);
  return removed ? ok({ deletedId: id }) : err("not_found", `Channel row ${id} not found`);
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

function doList(workspaceId: string, params: Record<string, unknown>): ToolResult {
  const kindRaw = optString(params.kind);
  const kind = (kindRaw === "operator" || kindRaw === "team" || kindRaw === "customer" || kindRaw === "external")
    ? kindRaw
    : undefined;
  const query = optString(params.query) || undefined;
  const limit = typeof params.limit === "number" ? params.limit : 50;
  const contacts = listContacts({ workspaceId, kind, query, limit });
  return ok({ contacts });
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
