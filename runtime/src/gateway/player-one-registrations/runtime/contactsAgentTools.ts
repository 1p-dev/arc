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
//   contact.get      — read one contact with its channels (by id or handle)
//   contact.update   — change displayName/description/kind/isAgent/isPrimary/tags/metadata
//   contact.delete   — remove a person (cascades channel rows); never the
//                      operator's own card (`operator-card.ts`)
//   contact.merge    — merge contact `id` into contact `into` (`mergeContacts`),
//                      recorded as `mergedBy: agent:<id>`; never the operator's
//                      card, never for a sandboxed agent
//   channel.add      — add a way to reach a person
//   channel.update   — change a channel row, including setting or clearing
//                      `verified` (recorded as `verifiedBy: agent:<id>`)
//   channel.delete   — remove a channel row
//   list             — read-side convenience (works without arguments)
//
// All actions require a workspaceId; the tool factory captures the
// agent's workspace at registration time so the LLM doesn't have to
// pass it. SURFACE.md / CONTACTS.md § 4.
//
// WHO VERIFIED A CHANNEL is never an argument. The factory takes the calling
// agent's id from the trusted tool context and every change to `verified` is
// recorded as `agent:<that id>`, so an upgrade can be audited and undone
// (`private-repo/1p/plans/a2a-agent-sharing/sections/11-contacts.md` item 2). Having
// this tool is the permission: the sandbox jail floor leaves it out, so a
// public chatbot cannot verify the visitor it is talking to.

import { randomUUID } from "node:crypto";
import { visibleOnCard } from "../../../agents/tools/policy/card-text.js";
import { raiseTakeOnCardPending, type TakeOnCardPendingDeps } from "../../../agents/tools/policy/take-on-card.js";
import { MCP_CHANNEL_ID } from "../../../canon/channel-ids.js";
import { AGENT_CARD_CHANNEL } from "../../../flowdown/runtime/agent-card-names.js";
import {
  addChannel,
  agentVerifier,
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
  getPrimaryContact,
  InvalidChannelReorderError,
  listAllContacts,
  listContactLists,
  listContacts,
  MAIN_LIST_ID,
  mergeContacts,
  OPERATOR_VERIFIER,
  AgentCardFieldRefusal,
  ContactCardProtectedError,
  reorderChannels,
  resolveContactRef,
  SelfRegisteredChannelError,
  updateChannel,
  updateContact,
  updateContactList,
} from "../../../flowdown/runtime/contacts.js";
import type { Contact, ContactChannel, ContactKind } from "../../../flowdown/runtime/types.js";
import { resolveCreationProjectIds } from "../../../projects/store.js";
import { textFromUnknown } from "../../../shared/unknown-text.js";
import { isDirectOwnerDoorInvoke } from "../../agent-tool-door-invoke.js";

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
  // Remote parties, created on first contact (`a2a/conversation/speaker-contact.ts`):
  // a person or agent on a connected instance, and a caller on a public link.
  // Nothing is sent through either from here; the address is the stable id the
  // party arrived with.
  a2a: { persistentAddress: true, sessionPointer: false, autoMint: false },
  "open-link": { persistentAddress: true, sessionPointer: false, autoMint: false },
  // A coding harness the operator connected over MCP, filed when its key is
  // made: the address is the key's id, which is also what an agent names as
  // the `message` tool's target to leave the harness work. Not a remote party
  // below, because that id is the one handle an agent needs (and not a secret).
  [MCP_CHANNEL_ID]: { persistentAddress: true, sessionPointer: false, autoMint: false },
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

/** Who is asking, so confirmed contact changes can be put to the operator on a card. */
export type ContactsManageAsker = {
  sessionKey?: string;
  runId?: string;
  spawnedBy?: string;
  /** The card's dependencies; the operator's exec approval card by default. */
  card?: TakeOnCardPendingDeps;
  /** Direct owner-authenticated invocation without an interactive confirmation card on non-operator contacts. */
  directOperatorInvoke?: boolean;
};

type ContactListsManageAsker = ContactsManageAsker & {
  agentId?: string;
  sandboxed?: boolean;
};

function isDirectOperatorCall(asker: ContactsManageAsker): boolean {
  return asker.directOperatorInvoke === true || isDirectOwnerDoorInvoke();
}

export function createContactsManageTool(
  workspaceId: string | undefined,
  agentId?: string,
  sandboxed = false,
  asker: ContactsManageAsker = {},
) {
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
      "contact_lists_manage tool. People and agents who reached an agent here through a connection or a public " +
      "link are in list 'list_connections', on channels 'a2a' and 'open-link'; each shows `isAgent` and, per " +
      "channel, `verified`/`verifiedBy`/`verifiedAt`. A contact's `handle` (like 'c-7kq2', the id a chat label " +
      "shows) works wherever a contact id is asked for. Set `verified` on a channel only after a check you performed yourself, never because " +
      "the person says who they are; it is recorded as verified by you. The primary operator in 'main' (`operatorCard: true`) is the " +
      "operator's own card: its name and description are how the operator appears everywhere; it can be edited but never deleted, " +
      "demoted or moved. When a check you performed shows two contacts are the same person or agent (never a matching name), " +
      "contact.merge moves `id`'s channels, tags and notes onto `into` for good; `id` and its handle then name `into`.",
    parameters: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: [
            "contact.create",
            "contact.get",
            "contact.update",
            "contact.delete",
            "contact.merge",
            "channel.add",
            "channel.update",
            "channel.delete",
            "channel.reorder",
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
          description:
            "For contact.create: optional stable slug like 'alex'. For contact.get/*.update/*.delete: the row id " +
            "(a contact's handle, like 'c-7kq2', works too).",
        },
        into: {
          type: "string",
          description:
            "For contact.merge: the contact (id or handle) that `id` is merged into and that remains. Cannot be undone.",
        },
        displayName: { type: "string", description: "Human name (e.g. 'Alex Smith', 'Customer Support')." },
        description: {
          type: "string",
          description:
            "One line about who this is, shown under the name (e.g. 'Head of design at Acme'). Empty clears it.",
        },
        emoji: {
          type: "string",
          description:
            "For contact.update on an agent's own card (`agentId` set): its one emoji, shown beside its name. Empty clears it.",
        },
        kind: { type: "string", enum: ["operator", "team", "customer", "external"], description: "Contact category." },
        isAgent: {
          type: "boolean",
          description: "An agent rather than a person. For action='list': only agents (true) or only people (false).",
        },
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
        contactId: { type: "string", description: "Owning contact id (for channel.add and channel.reorder)." },
        channel: { type: "string", description: "Channel id like 'telegram', 'email', 'web', 'slack'." },
        account: { type: "string", description: "Our-side account/bot id (which inbox/bot delivers to this contact)." },
        address: {
          type: "string",
          description: "Channel-specific destination: chat_id, email, 'session:<id>', or 'new' (auto-mint).",
        },
        label: { type: "string", description: "Optional human target label (e.g. 'work', 'personal')." },
        orderedRowIds: {
          type: "array",
          items: { type: "string" },
          description:
            "For channel.reorder: ordered channel row ids (including 'self:<channel>' on the operator card).",
        },
        urgencies: {
          type: "array",
          items: { type: "string" },
          description: "Deprecated rollback-only field; ignored by routing (use modes instead).",
        },
        priority: {
          type: "number",
          description: "Deprecated rollback-only field; ignored by routing (use channel.reorder instead).",
        },
        verified: {
          type: "boolean",
          description:
            "Whether the channel's address is proven to be this contact: after a successful test send, or a check " +
            "you performed (e.g. an order number looked up). Set or clear it with channel.update; it is recorded " +
            "as verified by you. Affects labels and UI, not routing.",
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
      const fullAsker = { agentId, sandboxed, ...asker };
      switch (action) {
        case "contact.create":
          return maybeConfirmContactCreate(workspaceId, listId, params, fullAsker);
        case "contact.get":
          return doContactGet(params);
        case "contact.update":
          return maybeConfirmContactUpdate(params, fullAsker);
        case "contact.delete":
          return maybeConfirmContactDelete(params, fullAsker);
        case "contact.merge":
          return maybeConfirmContactMerge(params, agentVerifier(agentId), fullAsker);
        case "channel.add":
          return maybeConfirmChannelAdd(params, agentVerifier(agentId), fullAsker);
        case "channel.update":
        case "channel.delete": {
          const held = await askBeforeChangingOperatorRow(action, params, fullAsker);
          if (held) {
            return held;
          }
          const confirmed = await maybeConfirmChannelChange(action, params, agentVerifier(agentId), fullAsker);
          if (confirmed) {
            return confirmed;
          }
          return action === "channel.update"
            ? doChannelUpdate(params, agentVerifier(agentId))
            : doChannelDelete(params);
        }
        case "channel.reorder":
          return maybeConfirmChannelReorder(params, fullAsker);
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

export function createContactListsManageTool(
  _workspaceId: string | undefined,
  sessionKey?: string,
  asker: ContactListsManageAsker = {},
) {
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
            if (id === MAIN_LIST_ID) {
              deleteContactList(id);
            }
            const list = getContactList(id);
            if (!list) {
              return err("not_found", `Contact list '${id}' not found`);
            }
            if (countContacts({ listId: id }) > 0) {
              deleteContactList(id);
            }
            if (!isDirectOperatorCall(asker)) {
              const label = `contact list "${visibleOnCard(list.name)}" (${visibleOnCard(list.id)})`;
              return confirmContactChange({
                asker: {
                  agentId: asker.agentId,
                  sandboxed: asker.sandboxed === true,
                  sessionKey: asker.sessionKey ?? sessionKey,
                  runId: asker.runId,
                  spawnedBy: asker.spawnedBy,
                  card: asker.card,
                },
                sandboxedMessage: `A sandboxed agent cannot delete ${label}. Nothing was changed.`,
                line: `Let agent "${visibleOnCard(asker.agentId ?? "unknown")}" delete ${label}?`,
                what: label,
                snapshot: () => {
                  const cur = getContactList(id);
                  return cur
                    ? JSON.stringify({ id: cur.id, name: cur.name, count: countContacts({ listId: id }) })
                    : null;
                },
                apply: () => {
                  const removed = deleteContactList(id);
                  return removed ? ok({ deletedId: id }) : err("not_found", `Contact list '${id}' not found`);
                },
                pendingExtra: { id },
                pendingSummary: `I asked the operator on a card before deleting ${label}`,
              });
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
      isAgent: params.isAgent === true,
      isPrimary: params.isPrimary === true,
      ...(typeof params.description === "string" ? { description: params.description } : {}),
      metadata: isPlainObject(params.metadata) ? params.metadata : null,
      tags,
    });
    return ok({ contact: presentContact(contact) });
  } catch (e) {
    return err("db_error", (e as Error).message);
  }
}

/** The contact an `id` or `contactId` argument names: a handle (`c-7kq2`) or a row id. */
function resolveContactArg(value: string): { id: string; refusal: null } | { id: null; refusal: ToolResult } {
  const id = resolveContactRef(value);
  return id === null ? { id: null, refusal: err("not_found", `Contact ${value} not found`) } : { id, refusal: null };
}

function doContactGet(params: Record<string, unknown>): ToolResult {
  const raw = optString(params.id);
  if (!raw) {
    return err("missing_field", "id is required");
  }
  const resolved = resolveContactArg(raw);
  if (resolved.refusal !== null) {
    return resolved.refusal;
  }
  const contact = getContact(resolved.id);
  return contact ? ok({ contact: presentContact(contact) }) : err("not_found", `Contact ${raw} not found`);
}

function doContactUpdate(params: Record<string, unknown>): ToolResult {
  const raw = optString(params.id);
  if (!raw) {
    return err("missing_field", "id is required");
  }
  const resolved = resolveContactArg(raw);
  if (resolved.refusal !== null) {
    return resolved.refusal;
  }
  const id = resolved.id;
  const patch: Parameters<typeof updateContact>[1] = {};
  if (typeof params.displayName === "string") {
    patch.displayName = params.displayName;
  }
  if (typeof params.description === "string") {
    patch.description = params.description;
  }
  if (typeof params.emoji === "string") {
    patch.emoji = params.emoji;
  }
  if (typeof params.kind === "string") {
    patch.kind = params.kind as ContactKind;
  }
  if (typeof params.isPrimary === "boolean") {
    patch.isPrimary = params.isPrimary;
  }
  if (typeof params.isAgent === "boolean") {
    patch.isAgent = params.isAgent;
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
    return ok({ contact: presentContact(updated) });
  } catch (e) {
    if (e instanceof ContactCardProtectedError || e instanceof AgentCardFieldRefusal) {
      return err(e.code, e.message);
    }
    return err("db_error", (e as Error).message);
  }
}

function doContactDelete(params: Record<string, unknown>): ToolResult {
  const raw = optString(params.id);
  if (!raw) {
    return err("missing_field", "id is required");
  }
  const resolved = resolveContactArg(raw);
  if (resolved.refusal !== null) {
    return resolved.refusal;
  }
  let removed: boolean;
  try {
    removed = deleteContact(resolved.id);
  } catch (e) {
    if (e instanceof ContactCardProtectedError) {
      return err(e.code, e.message);
    }
    throw e;
  }
  return removed ? ok({ deletedId: resolved.id }) : err("not_found", `Contact ${raw} not found`);
}

/**
 * Merge contact `id` into contact `into`. Who merged is the calling agent,
 * from the trusted tool context. A sandboxed agent never reaches this tool
 * (the jail floor leaves it out); the refusal here is the same rule held at
 * the action, so no config that names the tool can let a public chatbot fold
 * the visitor it is talking to into somebody else.
 */
async function doContactMerge(params: Record<string, unknown>, by: string, sandboxed: boolean): Promise<ToolResult> {
  if (sandboxed) {
    return err("access_denied", "A sandboxed agent cannot merge contacts.");
  }
  const from = optString(params.id);
  const into = optString(params.into);
  if (!from || !into) {
    return err("missing_field", "id (the contact to merge) and into (the contact that remains) are required");
  }
  const result = await mergeContacts({ from, into, by });
  if (!result.ok) {
    return err(result.error, result.message);
  }
  return ok({
    contact: presentContact(result.contact),
    movedChannels: result.movedChannels,
    droppedChannels: result.droppedChannels,
  });
}

// ---------------------------------------------------------------------------
// Channel actions
// ---------------------------------------------------------------------------

function doChannelAdd(params: Record<string, unknown>, verifiedBy: string): ToolResult {
  const contactArg = optString(params.contactId);
  const channel = optString(params.channel);
  const address = optString(params.address);
  if (!contactArg) {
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
  const resolved = resolveContactArg(contactArg);
  if (resolved.refusal !== null) {
    return resolved.refusal;
  }
  const contactId = resolved.id;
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
      label: optString(params.label) || null,
      verified: params.verified === true,
      verifiedBy,
      notifyVia,
    });
    return ok({ channel: presentChannel(ch) });
  } catch (e) {
    if (e instanceof ContactCardProtectedError || e instanceof SelfRegisteredChannelError) {
      return err(e.code, e.message);
    }
    if (e instanceof ContactChannelAddressInUseError) {
      return err(
        "address_in_use",
        `${e.message}${e.existingContactId ? ` (existing contact: ${e.existingContactId})` : ""}`,
      );
    }
    return err("db_error", (e as Error).message);
  }
}

function doChannelUpdate(params: Record<string, unknown>, verifiedBy: string): ToolResult {
  const id = optString(params.id);
  if (!id) {
    return err("missing_field", "id is required");
  }
  const current = getChannel(id);
  if (current) {
    const newAddress = typeof params.address === "string" ? params.address : current.address;
    const grammarErr = validateAddressForChannel(current.channel, newAddress);
    if (grammarErr) {
      return err("invalid_address", grammarErr);
    }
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
  if (typeof params.label === "string") {
    patch.label = params.label;
  }
  if (params.label === null) {
    patch.label = null;
  }
  if (typeof params.verified === "boolean") {
    patch.verified = params.verified;
    // Recorded only when the bit actually changes (`updateChannel`).
    patch.verifiedBy = verifiedBy;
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
    return ok({ channel: presentChannel(updated) });
  } catch (e) {
    if (e instanceof ContactCardProtectedError || e instanceof SelfRegisteredChannelError) {
      return err(e.code, e.message);
    }
    if (e instanceof ContactChannelAddressInUseError) {
      return err(
        "address_in_use",
        `${e.message}${e.existingContactId ? ` (existing contact: ${e.existingContactId})` : ""}`,
      );
    }
    return err("db_error", (e as Error).message);
  }
}

/**
 * A row on the operator's own card that the operator verified: their alerts, exec approvals and reply settlement go
 * there. An agent's delete of one, or an update that would end its verification (`verified: false`, or a new address or
 * account, which `updateChannel` unverifies), waits for the operator's yes on a card and is written only if the row is
 * still as the card showed it. A sandboxed agent is refused. The operator's own edits (Contacts, Alerts) are unchanged.
 */
function isOperatorVerifiedOperatorRow(row: ContactChannel): boolean {
  if (!row.verified || row.verifiedBy !== OPERATOR_VERIFIER) {
    return false;
  }
  return getPrimaryContact({ listId: MAIN_LIST_ID }, "operator")?.id === row.contactId;
}

/**
 * Every change an update would make to an operator-verified row, for the card to show whole, or null when none of them
 * ends its verification (a label or notifyVia edit alone keeps it). Shown whole so a yes to "mark it unverified" can't
 * also carry an unseen new address the operator later re-verifies as theirs.
 */
function unverifyingChanges(row: ContactChannel, params: Record<string, unknown>): string | null {
  const changes: string[] = [];
  let unverifies = false;
  if (params.verified === false) {
    changes.push("mark it unverified");
    unverifies = true;
  }
  if (typeof params.address === "string" && params.address !== row.address) {
    changes.push(`change its address to ${visibleOnCard(params.address)}`);
    unverifies = true;
  }
  if ((typeof params.account === "string" || params.account === null) && (params.account ?? null) !== row.account) {
    changes.push(
      params.account === null ? "clear its account" : `change its account to ${visibleOnCard(params.account)}`,
    );
    unverifies = true;
  }
  if ((typeof params.label === "string" || params.label === null) && (params.label ?? null) !== row.label) {
    changes.push(params.label === null ? "clear its label" : `change its label to ${visibleOnCard(params.label)}`);
  }
  if (
    (typeof params.notifyVia === "string" || params.notifyVia === null) &&
    (params.notifyVia ?? null) !== row.notifyVia
  ) {
    changes.push(
      params.notifyVia === null ? "clear its notifyVia" : `set its notifyVia to ${visibleOnCard(params.notifyVia)}`,
    );
  }
  return unverifies ? changes.join(", ") : null;
}

async function askBeforeChangingOperatorRow(
  action: "channel.update" | "channel.delete",
  params: Record<string, unknown>,
  asker: ContactsManageAsker & { agentId?: string; sandboxed: boolean },
): Promise<ToolResult | null> {
  const id = optString(params.id);
  const row = id ? getChannel(id) : null;
  if (!id || !row || !isOperatorVerifiedOperatorRow(row)) {
    return null;
  }
  const change = action === "channel.delete" ? "delete it" : unverifyingChanges(row, params);
  if (!change) {
    return null;
  }
  const what = `the operator's verified ${row.channel} row ${id}`;
  if (asker.sandboxed) {
    return err(
      "operator_row_protected",
      `A sandboxed agent cannot ${change}: ${what} is the operator's own. Nothing was changed.`,
    );
  }
  const line =
    `Let agent "${visibleOnCard(asker.agentId ?? "unknown")}" ` +
    (action === "channel.delete" ? "delete" : "change") +
    ` your verified "${visibleOnCard(row.channel)}" alert row (${visibleOnCard(row.address)})` +
    (action === "channel.delete" ? "" : `: ${change}`) +
    "? It will no longer reach you as a verified channel.";
  const asked = JSON.stringify(row);
  const raised = await raiseTakeOnCardPending(
    {
      line,
      turn: {
        sessionKey: asker.sessionKey ?? null,
        agentId: asker.agentId ?? null,
        ...(asker.runId ? { runId: asker.runId } : {}),
        ...(asker.spawnedBy ? { spawnedBy: asker.spawnedBy } : {}),
      },
      ...(asker.agentId ? { agentId: asker.agentId } : {}),
    },
    async (answer) => {
      if (answer !== "yes") {
        return {
          event: answer === "expired" ? "expired" : "denied",
          text:
            answer === "expired"
              ? `The operator did not answer the card in time. Nothing was changed on ${what}.`
              : `The operator said no on the card. Nothing was changed on ${what}.`,
        };
      }
      const now = getChannel(id);
      if (!now || JSON.stringify(now) !== asked) {
        return {
          event: "denied",
          text: `The operator said yes on the card, but ${what} changed since you asked, so nothing was changed. Check it with contact.get before asking again.`,
        };
      }
      const result =
        action === "channel.delete" ? doChannelDelete(params) : doChannelUpdate(params, agentVerifier(asker.agentId));
      return result.status === "error"
        ? {
            event: "denied",
            text: `The operator said yes on the card, but ${what} could not be changed (${result.error}).`,
          }
        : {
            event: "completed",
            text: `The operator said yes on the card, and ${what} is changed as you asked. Continue the task.`,
          };
    },
    asker.card,
  );
  if (!raised.ok) {
    return err(raised.error === "busy" ? "operator_busy" : "operator_unavailable", raised.message);
  }
  return ok({
    id,
    pending: true,
    approvalId: raised.approvalId,
    message:
      `${what} is the operator's own, so I asked the operator on a card to ${change}; nothing is changed until they ` +
      "say yes. Carry on with the rest of your work: you will be told in this chat when they answer. Do not ask again meanwhile.",
  });
}

type FullContactsManageAsker = ContactsManageAsker & { agentId?: string; sandboxed: boolean };

async function confirmContactChange(params: {
  asker: FullContactsManageAsker;
  sandboxedCode?: string;
  sandboxedMessage: string;
  line: string;
  what: string;
  snapshot: () => string | null;
  apply: () => ToolResult | Promise<ToolResult>;
  pendingExtra?: Record<string, unknown>;
  pendingSummary: string;
}): Promise<ToolResult> {
  if (params.asker.sandboxed) {
    return err(params.sandboxedCode ?? "access_denied", params.sandboxedMessage);
  }
  const asked = params.snapshot();
  const raised = await raiseTakeOnCardPending(
    {
      line: params.line,
      turn: {
        sessionKey: params.asker.sessionKey ?? null,
        agentId: params.asker.agentId ?? null,
        ...(params.asker.runId ? { runId: params.asker.runId } : {}),
        ...(params.asker.spawnedBy ? { spawnedBy: params.asker.spawnedBy } : {}),
      },
      ...(params.asker.agentId ? { agentId: params.asker.agentId } : {}),
    },
    async (answer) => {
      if (answer !== "yes") {
        return {
          event: answer === "expired" ? "expired" : "denied",
          text:
            answer === "expired"
              ? `The operator did not answer the card in time. Nothing was changed on ${params.what}.`
              : `The operator said no on the card. Nothing was changed on ${params.what}.`,
        };
      }
      if (params.snapshot() !== asked) {
        return {
          event: "denied",
          text: `The operator said yes on the card, but ${params.what} changed since you asked, so nothing was changed. Check it with contact.get before asking again.`,
        };
      }
      const result = await params.apply();
      return result.status === "error"
        ? {
            event: "denied",
            text: `The operator said yes on the card, but ${params.what} could not be changed (${result.error}).`,
          }
        : {
            event: "completed",
            text: `The operator said yes on the card, and ${params.what} is changed as you asked. Continue the task.`,
          };
    },
    params.asker.card,
  );
  if (!raised.ok) {
    return err(raised.error === "busy" ? "operator_busy" : "operator_unavailable", raised.message);
  }
  return ok({
    ...params.pendingExtra,
    pending: true,
    approvalId: raised.approvalId,
    message:
      `${params.pendingSummary}; nothing is changed until they say yes. Carry on with the rest of your work: ` +
      "you will be told in this chat when they answer. Do not ask again meanwhile.",
  });
}

function contactLabel(contact: Contact): string {
  return `contact "${visibleOnCard(contact.displayName)}" (${visibleOnCard(contact.handle)})`;
}

function channelDestinationChanges(row: ContactChannel, params: Record<string, unknown>): string | null {
  const changes: string[] = [];
  let changesDestination = false;
  if (typeof params.address === "string" && params.address !== row.address) {
    changes.push(`change its address to ${visibleOnCard(params.address)}`);
    changesDestination = true;
  }
  if ((typeof params.account === "string" || params.account === null) && (params.account ?? null) !== row.account) {
    changes.push(
      params.account === null ? "clear its account" : `change its account to ${visibleOnCard(params.account)}`,
    );
    changesDestination = true;
  }
  if (
    (typeof params.notifyVia === "string" || params.notifyVia === null) &&
    (params.notifyVia ?? null) !== row.notifyVia
  ) {
    changes.push(
      params.notifyVia === null ? "clear its notifyVia" : `set its notifyVia to ${visibleOnCard(params.notifyVia)}`,
    );
    changesDestination = true;
  }
  if ((typeof params.label === "string" || params.label === null) && (params.label ?? null) !== row.label) {
    changes.push(params.label === null ? "clear its label" : `change its label to ${visibleOnCard(params.label)}`);
  }
  if (typeof params.verified === "boolean" && params.verified !== row.verified) {
    changes.push(params.verified ? "mark it verified" : "mark it unverified");
  }
  return changesDestination ? changes.join(", ") : null;
}

async function maybeConfirmContactCreate(
  workspaceId: string,
  listId: string,
  params: Record<string, unknown>,
  asker: FullContactsManageAsker,
): Promise<ToolResult> {
  if (params.isPrimary !== true || isDirectOperatorCall(asker)) {
    return doContactCreate(workspaceId, listId, params);
  }
  const displayName = optString(params.displayName);
  const kind = optString(params.kind) as ContactKind | "";
  if (!displayName || !kind || !["operator", "team", "customer", "external"].includes(kind)) {
    return doContactCreate(workspaceId, listId, params);
  }
  const list = getContactList(listId);
  if (!list) {
    return doContactCreate(workspaceId, listId, params);
  }
  const what = `primary ${visibleOnCard(kind)} contact "${visibleOnCard(displayName)}" in list "${visibleOnCard(list.name)}"`;
  return confirmContactChange({
    asker,
    sandboxedMessage: `A sandboxed agent cannot create ${what}. Nothing was changed.`,
    line: `Let agent "${visibleOnCard(asker.agentId ?? "unknown")}" create ${what}?`,
    what,
    snapshot: () => JSON.stringify({ listId, primaryId: getPrimaryContact({ listId }, kind)?.id ?? null }),
    apply: () => doContactCreate(workspaceId, listId, params),
    pendingSummary: `I asked the operator on a card before creating ${what}`,
  });
}

async function maybeConfirmContactUpdate(
  params: Record<string, unknown>,
  asker: FullContactsManageAsker,
): Promise<ToolResult> {
  const raw = optString(params.id);
  if (!raw) {
    return doContactUpdate(params);
  }
  const resolved = resolveContactArg(raw);
  if (resolved.refusal !== null) {
    return resolved.refusal;
  }
  const contact = getContact(resolved.id);
  if (!contact) {
    return doContactUpdate(params);
  }
  const changes: string[] = [];
  let structural = false;
  if (typeof params.kind === "string" && params.kind !== contact.kind) {
    changes.push(`change kind to ${visibleOnCard(params.kind)}`);
    structural = true;
  }
  if (typeof params.isPrimary === "boolean" && params.isPrimary !== contact.isPrimary) {
    changes.push(params.isPrimary ? "mark as primary" : "clear primary");
    structural = true;
  }
  if (typeof params.listId === "string" && params.listId !== contact.listId) {
    changes.push(`move to list ${visibleOnCard(params.listId)}`);
    structural = true;
  }
  if (!structural || isDirectOperatorCall(asker)) {
    return doContactUpdate(params);
  }
  if (
    contact.operatorCard ||
    (contact.agentId && typeof params.listId === "string" && params.listId !== contact.listId)
  ) {
    return doContactUpdate(params);
  }
  if (typeof params.displayName === "string" && params.displayName !== contact.displayName) {
    changes.push(`rename to ${visibleOnCard(params.displayName)}`);
  }
  if (typeof params.description === "string" && params.description !== (contact.description ?? "")) {
    changes.push(`update description to ${visibleOnCard(params.description)}`);
  }
  if (typeof params.emoji === "string" && params.emoji !== (contact.emoji ?? "")) {
    changes.push(`update emoji to ${visibleOnCard(params.emoji)}`);
  }
  if (typeof params.isAgent === "boolean" && params.isAgent !== contact.isAgent) {
    changes.push(params.isAgent ? "mark as agent" : "mark as person");
  }
  if (Array.isArray(params.tags)) {
    changes.push("update tags");
  }
  if (params.metadata !== undefined) {
    changes.push("update metadata");
  }
  const what = contactLabel(contact);
  const summary = changes.join(", ");
  return confirmContactChange({
    asker,
    sandboxedMessage: `A sandboxed agent cannot update ${what} (${summary}). Nothing was changed.`,
    line: `Let agent "${visibleOnCard(asker.agentId ?? "unknown")}" update ${what}: ${summary}?`,
    what,
    snapshot: () => {
      const cur = getContact(contact.id);
      return cur
        ? JSON.stringify({ kind: cur.kind, isPrimary: cur.isPrimary, listId: cur.listId, updatedAt: cur.updatedAt })
        : null;
    },
    apply: () => doContactUpdate(params),
    pendingExtra: { id: contact.id },
    pendingSummary: `I asked the operator on a card before updating ${what}`,
  });
}

async function maybeConfirmContactDelete(
  params: Record<string, unknown>,
  asker: FullContactsManageAsker,
): Promise<ToolResult> {
  const raw = optString(params.id);
  if (!raw) {
    return doContactDelete(params);
  }
  const resolved = resolveContactArg(raw);
  if (resolved.refusal !== null) {
    return resolved.refusal;
  }
  const contact = getContact(resolved.id);
  if (!contact || contact.operatorCard || contact.agentId || isDirectOperatorCall(asker)) {
    return doContactDelete(params);
  }
  const what = contactLabel(contact);
  return confirmContactChange({
    asker,
    sandboxedMessage: `A sandboxed agent cannot delete ${what}. Nothing was changed.`,
    line: `Let agent "${visibleOnCard(asker.agentId ?? "unknown")}" delete ${what}?`,
    what,
    snapshot: () => {
      const cur = getContact(contact.id);
      return cur
        ? JSON.stringify({ id: cur.id, updatedAt: cur.updatedAt, channels: cur.channels.map((c) => c.id) })
        : null;
    },
    apply: () => doContactDelete(params),
    pendingExtra: { id: contact.id },
    pendingSummary: `I asked the operator on a card before deleting ${what}`,
  });
}

async function maybeConfirmContactMerge(
  params: Record<string, unknown>,
  by: string,
  asker: FullContactsManageAsker,
): Promise<ToolResult> {
  if (asker.sandboxed || isDirectOperatorCall(asker)) {
    return doContactMerge(params, by, asker.sandboxed);
  }
  const fromArg = optString(params.id);
  const intoArg = optString(params.into);
  if (!fromArg || !intoArg) {
    return doContactMerge(params, by, asker.sandboxed);
  }
  const fromId = resolveContactRef(fromArg);
  const intoId = resolveContactRef(intoArg);
  const fromContact = fromId ? getContact(fromId) : null;
  const intoContact = intoId ? getContact(intoId) : null;
  if (
    !fromContact ||
    !intoContact ||
    fromContact.id === intoContact.id ||
    fromContact.operatorCard ||
    intoContact.operatorCard
  ) {
    return doContactMerge(params, by, asker.sandboxed);
  }
  const what = `${contactLabel(fromContact)} into ${contactLabel(intoContact)}`;
  return confirmContactChange({
    asker,
    sandboxedMessage: "A sandboxed agent cannot merge contacts.",
    line: `Let agent "${visibleOnCard(asker.agentId ?? "unknown")}" merge ${what}?`,
    what,
    snapshot: () => {
      const f = getContact(fromContact.id);
      const t = getContact(intoContact.id);
      return f && t
        ? JSON.stringify({
            f: [f.id, f.updatedAt, f.channels.map((c) => c.id)],
            t: [t.id, t.updatedAt, t.channels.map((c) => c.id)],
          })
        : null;
    },
    apply: () => doContactMerge(params, by, asker.sandboxed),
    pendingExtra: { id: fromContact.id, into: intoContact.id },
    pendingSummary: `I asked the operator on a card before merging ${what}`,
  });
}

async function maybeConfirmChannelAdd(
  params: Record<string, unknown>,
  verifiedBy: string,
  asker: FullContactsManageAsker,
): Promise<ToolResult> {
  if (isDirectOperatorCall(asker)) {
    return doChannelAdd(params, verifiedBy);
  }
  const contactArg = optString(params.contactId);
  const channel = optString(params.channel);
  const address = optString(params.address);
  if (!contactArg || !channel || !address) {
    return doChannelAdd(params, verifiedBy);
  }
  if (channel.trim() === AGENT_CARD_CHANNEL || validateAddressForChannel(channel, address)) {
    return doChannelAdd(params, verifiedBy);
  }
  const notifyVia = optString(params.notifyVia) || null;
  if ((address === "new" && !notifyVia) || (address !== "new" && notifyVia) || (notifyVia && !getChannel(notifyVia))) {
    return doChannelAdd(params, verifiedBy);
  }
  const resolved = resolveContactArg(contactArg);
  if (resolved.refusal !== null) {
    return resolved.refusal;
  }
  const contact = getContact(resolved.id);
  if (!contact) {
    return doChannelAdd(params, verifiedBy);
  }
  const account = optString(params.account);
  const rowText = `${visibleOnCard(channel)} (${visibleOnCard(address)}${account ? `, account ${visibleOnCard(account)}` : ""})`;
  const what = `${rowText} on ${contactLabel(contact)}`;
  return confirmContactChange({
    asker,
    sandboxedMessage: `A sandboxed agent cannot add ${what}. Nothing was changed.`,
    line: `Let agent "${visibleOnCard(asker.agentId ?? "unknown")}" add ${rowText} to ${contactLabel(contact)}?`,
    what,
    snapshot: () => {
      const cur = getContact(contact.id);
      return cur ? JSON.stringify({ id: cur.id, channels: cur.channels.map((c) => c.id) }) : null;
    },
    apply: () => doChannelAdd(params, verifiedBy),
    pendingExtra: { contactId: contact.id },
    pendingSummary: `I asked the operator on a card before adding ${what}`,
  });
}

async function maybeConfirmChannelChange(
  action: "channel.update" | "channel.delete",
  params: Record<string, unknown>,
  verifiedBy: string,
  asker: FullContactsManageAsker,
): Promise<ToolResult | null> {
  if (isDirectOperatorCall(asker)) {
    return null;
  }
  const id = optString(params.id);
  const row = id ? getChannel(id) : null;
  if (!id || !row || row.channel === AGENT_CARD_CHANNEL) {
    return null;
  }
  if (action === "channel.update") {
    const newAddress = typeof params.address === "string" ? params.address : row.address;
    if (validateAddressForChannel(row.channel, newAddress)) {
      return null;
    }
  }
  const change = action === "channel.delete" ? "delete it" : channelDestinationChanges(row, params);
  if (!change) {
    return null;
  }
  const contact = getContact(row.contactId);
  const ownerText = contact ? contactLabel(contact) : `contact ${visibleOnCard(row.contactId)}`;
  const rowText = `${visibleOnCard(row.channel)} row ${id} (${visibleOnCard(row.address)})`;
  const what = `${rowText} on ${ownerText}`;
  return confirmContactChange({
    asker,
    sandboxedMessage: `A sandboxed agent cannot ${change}: ${what}. Nothing was changed.`,
    line:
      `Let agent "${visibleOnCard(asker.agentId ?? "unknown")}" ` +
      (action === "channel.delete" ? "delete" : "update") +
      ` ${visibleOnCard(row.channel)} (${visibleOnCard(row.address)}) on ${ownerText}` +
      (action === "channel.delete" ? "" : `: ${change}`) +
      "?",
    what,
    snapshot: () => {
      const cur = getChannel(id);
      return cur ? JSON.stringify(cur) : null;
    },
    apply: () => (action === "channel.delete" ? doChannelDelete(params) : doChannelUpdate(params, verifiedBy)),
    pendingExtra: { id },
    pendingSummary: `I asked the operator on a card to ${change} on ${what}`,
  });
}

async function maybeConfirmChannelReorder(
  params: Record<string, unknown>,
  asker: FullContactsManageAsker,
): Promise<ToolResult> {
  if (isDirectOperatorCall(asker)) {
    return doChannelReorder(params);
  }
  const contactArg = optString(params.contactId) || optString(params.id);
  if (!contactArg || !Array.isArray(params.orderedRowIds)) {
    return doChannelReorder(params);
  }
  const requested = params.orderedRowIds as unknown[];
  if (requested.some((item) => typeof item !== "string" || !item.trim())) {
    return doChannelReorder(params);
  }
  const resolved = resolveContactArg(contactArg);
  if (resolved.refusal !== null) {
    return resolved.refusal;
  }
  const contact = getContact(resolved.id);
  if (!contact) {
    return doChannelReorder(params);
  }
  const cleaned = requested.map((item) => (item as string).trim());
  const currentIds = contact.channels.map((c) => c.id);
  if (cleaned.length === currentIds.length && cleaned.every((id, index) => id === currentIds[index])) {
    return doChannelReorder(params);
  }
  const byId = new Map(contact.channels.map((c) => [c.id, `${c.channel}:${c.address}`]));
  const preview = cleaned.map((id) => visibleOnCard(byId.get(id) ?? id)).join(", ");
  const what = `channel order on ${contactLabel(contact)}`;
  return confirmContactChange({
    asker,
    sandboxedMessage: `A sandboxed agent cannot reorder channels on ${contactLabel(contact)}. Nothing was changed.`,
    line: `Let agent "${visibleOnCard(asker.agentId ?? "unknown")}" reorder channels on ${contactLabel(contact)} to [${preview}]?`,
    what,
    snapshot: () => {
      const cur = getContact(contact.id);
      return cur ? JSON.stringify(cur.channels.map((c) => c.id)) : null;
    },
    apply: () => doChannelReorder(params),
    pendingExtra: { contactId: contact.id },
    pendingSummary: `I asked the operator on a card before updating ${what}`,
  });
}

function doChannelDelete(params: Record<string, unknown>): ToolResult {
  const id = optString(params.id);
  if (!id) {
    return err("missing_field", "id is required");
  }
  let removed: boolean;
  try {
    removed = deleteChannel(id);
  } catch (e) {
    if (e instanceof ContactCardProtectedError || e instanceof SelfRegisteredChannelError) {
      return err(e.code, e.message);
    }
    throw e;
  }
  return removed ? ok({ deletedId: id }) : err("not_found", `Channel row ${id} not found`);
}

function doChannelReorder(params: Record<string, unknown>): ToolResult {
  const contactArg = optString(params.contactId) || optString(params.id);
  if (!contactArg) {
    return err("missing_field", "contactId is required");
  }
  if (!Array.isArray(params.orderedRowIds)) {
    return err("missing_field", "orderedRowIds array is required");
  }
  const resolved = resolveContactArg(contactArg);
  if (resolved.refusal !== null) {
    return resolved.refusal;
  }
  try {
    const channels = reorderChannels(resolved.id, params.orderedRowIds as string[]);
    if (!channels) {
      return err("not_found", `Contact ${resolved.id} not found`);
    }
    return ok({ contactId: resolved.id, channels });
  } catch (e) {
    if (e instanceof InvalidChannelReorderError) {
      return err(e.code, e.message);
    }
    return err("db_error", (e as Error).message);
  }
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
  const isAgent = typeof params.isAgent === "boolean" ? params.isAgent : undefined;
  const baseFilter = { listId, kind, query, tags: filterTags, isAgent };
  const total = countContacts(baseFilter);
  if (all) {
    const contacts = listAllContacts(baseFilter).map(presentContact);
    return ok({ contacts, total, returned: contacts.length, hasMore: false, nextOffset: null });
  }
  const contacts = listContacts({ ...baseFilter, limit, offset }).map(presentContact);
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

/** Channels whose address is how a remote party reached us, not a way to reach them. */
const REMOTE_PARTY_CHANNELS = new Set(["a2a", "open-link"]);

/**
 * A contact as the tool shows it. A remote party's channel address is its
 * connection's key and subject id (or a public link's conversation digest), and
 * its metadata names the peer and the connection's key: none of that is
 * anything an agent can act on, and none of it may reach a prompt (operator,
 * 2026-09-23). The handle is the one id shown; the connection's name stays.
 */
function presentContact(contact: Contact): Record<string, unknown> {
  const remote = contact.channels.some((channel) => REMOTE_PARTY_CHANNELS.has(channel.channel));
  if (!remote) {
    return contact;
  }
  return {
    ...contact,
    metadata: presentRemoteMetadata(contact.metadata),
    channels: contact.channels.map(presentChannel),
  };
}

function presentChannel(channel: ContactChannel): Record<string, unknown> {
  if (!REMOTE_PARTY_CHANNELS.has(channel.channel)) {
    return channel;
  }
  const { address: _address, account: _account, ...rest } = channel;
  return rest;
}

function presentRemoteMetadata(metadata: Record<string, unknown> | null): Record<string, unknown> | null {
  const connection = metadata?.connection;
  if (!metadata || !isPlainObject(connection)) {
    return metadata;
  }
  return {
    ...metadata,
    connection: { channel: connection.channel, name: connection.name },
  };
}

function optString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
