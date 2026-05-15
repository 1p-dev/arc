// Gateway methods for UI-side CRUD on contacts + contact lists.
//
// The agent-side surface (contacts_manage / contact_lists_manage) is
// what the LLM uses; this file exposes the same operations to the UI
// via the gateway RPC layer so the /manage/contacts page can call them
// directly without going through an agent.
//
// Method namespace:
//   contacts.lists.{list,get,getByName,create,update,delete}
//   contacts.{list,get,create,update,delete,findByAddress}
//   contacts.channels.{add,update,delete}
//
// Permissions: today these are open to any authenticated UI client
// (same trust level as other UI-call methods like operator.setConfig).
// Restrict per workspace/role when multi-tenant lands.

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import {
  addChannel,
  ContactChannelAddressInUseError,
  createContact,
  createContactList,
  deleteChannel,
  deleteContact,
  deleteContactList,
  findChannelByAddress,
  getChannel,
  getContact,
  getContactList,
  getContactListByName,
  listContactLists,
  listContacts,
  MAIN_LIST_ID,
  updateChannel,
  updateContact,
  updateContactList,
} from "./contacts.js";
import type { ContactKind } from "./types.js";

type GatewayMethodHandler = (ctx: { params: any; respond: (v: any) => void; connection?: any }) => Promise<void> | void;

/**
 * Register the contact-management gateway methods.
 *
 * Call once from plugin index.ts (alongside the other v4
 * `register*Verbs` calls). Each handler responds with `{ok: true,
 * <data>}` on success or `{ok: false, error: <code>, message: <str>}`
 * on a known-bad input; throws on internal/unexpected errors so the
 * gateway dispatch layer can return a 500.
 */
export function registerContactsGateway(api: OpenClawPluginApi): void {
  const register = (api as unknown as { registerGatewayMethod: (m: string, h: GatewayMethodHandler) => void }).registerGatewayMethod.bind(api);

  // --------------------------- LISTS ---------------------------------

  register("contacts.lists.list", async ({ respond }) => {
    respond({ ok: true, lists: listContactLists() });
  });

  register("contacts.lists.get", async ({ params, respond }) => {
    const id = stringField(params, "id");
    if (!id) return respond({ ok: false, error: "missing_field", message: "id is required" });
    const list = getContactList(id);
    if (!list) return respond({ ok: false, error: "not_found", message: `Contact list '${id}' not found` });
    respond({ ok: true, list });
  });

  register("contacts.lists.getByName", async ({ params, respond }) => {
    const name = stringField(params, "name");
    if (!name) return respond({ ok: false, error: "missing_field", message: "name is required" });
    const list = getContactListByName(name);
    if (!list) return respond({ ok: false, error: "not_found", message: `No list named '${name}'` });
    respond({ ok: true, list });
  });

  register("contacts.lists.create", async ({ params, respond }) => {
    const name = stringField(params, "name");
    if (!name) return respond({ ok: false, error: "missing_field", message: "name is required" });
    try {
      const list = createContactList({
        id: stringField(params, "id") || undefined,
        name,
        description: stringField(params, "description") || null,
      });
      respond({ ok: true, list });
    } catch (e) {
      respond({ ok: false, error: "create_failed", message: (e as Error).message });
    }
  });

  register("contacts.lists.update", async ({ params, respond }) => {
    const id = stringField(params, "id");
    if (!id) return respond({ ok: false, error: "missing_field", message: "id is required" });
    try {
      const patch: Parameters<typeof updateContactList>[1] = {};
      if (typeof params?.name === "string") patch.name = params.name;
      if (params?.description !== undefined) patch.description = typeof params.description === "string" ? params.description : null;
      const list = updateContactList(id, patch);
      if (!list) return respond({ ok: false, error: "not_found", message: `Contact list '${id}' not found` });
      respond({ ok: true, list });
    } catch (e) {
      respond({ ok: false, error: "update_failed", message: (e as Error).message });
    }
  });

  register("contacts.lists.delete", async ({ params, respond }) => {
    const id = stringField(params, "id");
    if (!id) return respond({ ok: false, error: "missing_field", message: "id is required" });
    try {
      const ok = deleteContactList(id);
      if (!ok) return respond({ ok: false, error: "not_found", message: `Contact list '${id}' not found` });
      respond({ ok: true, deletedId: id });
    } catch (e) {
      respond({ ok: false, error: "delete_failed", message: (e as Error).message });
    }
  });

  // --------------------------- CONTACTS ------------------------------

  register("contacts.list", async ({ params, respond }) => {
    const listId = stringField(params, "listId") || MAIN_LIST_ID;
    const kindRaw = stringField(params, "kind");
    const kind = (kindRaw === "operator" || kindRaw === "team" || kindRaw === "customer" || kindRaw === "external")
      ? (kindRaw as ContactKind)
      : undefined;
    const query = stringField(params, "query") || undefined;
    const limit = typeof params?.limit === "number" ? params.limit : 200;
    const offset = typeof params?.offset === "number" ? params.offset : 0;
    const tags = Array.isArray(params?.tags)
      ? (params.tags as unknown[]).filter((t): t is string => typeof t === "string")
      : undefined;
    respond({ ok: true, contacts: listContacts({ listId, kind, query, tags, limit, offset }) });
  });

  register("contacts.get", async ({ params, respond }) => {
    const id = stringField(params, "id");
    if (!id) return respond({ ok: false, error: "missing_field", message: "id is required" });
    const contact = getContact(id);
    if (!contact) return respond({ ok: false, error: "not_found", message: `Contact '${id}' not found` });
    respond({ ok: true, contact });
  });

  register("contacts.create", async ({ params, respond }) => {
    const displayName = stringField(params, "displayName");
    const kind = stringField(params, "kind") as ContactKind;
    const listId = stringField(params, "listId") || MAIN_LIST_ID;
    if (!displayName) return respond({ ok: false, error: "missing_field", message: "displayName is required" });
    if (!kind || !["operator", "team", "customer", "external"].includes(kind)) {
      return respond({ ok: false, error: "invalid_kind", message: "kind must be operator|team|customer|external" });
    }
    if (!getContactList(listId)) {
      return respond({ ok: false, error: "not_found", message: `Contact list '${listId}' not found` });
    }
    try {
      const tags = Array.isArray(params?.tags)
        ? (params.tags as unknown[]).filter((t): t is string => typeof t === "string")
        : [];
      const contact = createContact({
        id: stringField(params, "id") || undefined,
        listId,
        displayName,
        kind,
        isPrimary: params?.isPrimary === true,
        metadata: isPlainObject(params?.metadata) ? params.metadata : null,
        tags,
      });
      respond({ ok: true, contact });
    } catch (e) {
      respond({ ok: false, error: "create_failed", message: (e as Error).message });
    }
  });

  register("contacts.update", async ({ params, respond }) => {
    const id = stringField(params, "id");
    if (!id) return respond({ ok: false, error: "missing_field", message: "id is required" });
    try {
      const patch: Parameters<typeof updateContact>[1] = {};
      if (typeof params?.displayName === "string") patch.displayName = params.displayName;
      if (typeof params?.kind === "string") patch.kind = params.kind as ContactKind;
      if (typeof params?.isPrimary === "boolean") patch.isPrimary = params.isPrimary;
      if (typeof params?.listId === "string") patch.listId = params.listId;
      if (Array.isArray(params?.tags)) {
        patch.tags = (params.tags as unknown[]).filter((t): t is string => typeof t === "string");
      }
      if (params?.metadata !== undefined) {
        patch.metadata = isPlainObject(params.metadata) ? params.metadata : null;
      }
      const contact = updateContact(id, patch);
      if (!contact) return respond({ ok: false, error: "not_found", message: `Contact '${id}' not found` });
      respond({ ok: true, contact });
    } catch (e) {
      respond({ ok: false, error: "update_failed", message: (e as Error).message });
    }
  });

  register("contacts.delete", async ({ params, respond }) => {
    const id = stringField(params, "id");
    if (!id) return respond({ ok: false, error: "missing_field", message: "id is required" });
    const ok = deleteContact(id);
    if (!ok) return respond({ ok: false, error: "not_found", message: `Contact '${id}' not found` });
    respond({ ok: true, deletedId: id });
  });

  register("contacts.findByAddress", async ({ params, respond }) => {
    const channel = stringField(params, "channel");
    const address = stringField(params, "address");
    if (!channel || !address) return respond({ ok: false, error: "missing_field", message: "channel + address are required" });
    const listId = stringField(params, "listId") || undefined;
    const account = stringField(params, "account") || null;
    const hit = findChannelByAddress({ channel, address, account, listId });
    respond({ ok: true, contact: hit?.contact ?? null, channel: hit?.channel ?? null });
  });

  // --------------------------- CHANNELS ------------------------------

  register("contacts.channels.add", async ({ params, respond }) => {
    const contactId = stringField(params, "contactId");
    const channel = stringField(params, "channel");
    const address = stringField(params, "address");
    if (!contactId || !channel || !address) {
      return respond({ ok: false, error: "missing_field", message: "contactId + channel + address are required" });
    }
    if (!getContact(contactId)) {
      return respond({ ok: false, error: "not_found", message: `Contact '${contactId}' not found` });
    }
    try {
      const ch = addChannel({
        contactId,
        channel,
        account: stringField(params, "account") || null,
        address,
        urgencies: Array.isArray(params?.urgencies)
          ? (params.urgencies as unknown[]).filter((v): v is string => typeof v === "string")
          : [],
        priority: typeof params?.priority === "number" ? params.priority : 0,
        verified: params?.verified === true,
        notifyVia: stringField(params, "notifyVia") || null,
      });
      respond({ ok: true, channel: ch });
    } catch (e) {
      if (e instanceof ContactChannelAddressInUseError) {
        return respond({
          ok: false,
          error: "address_in_use",
          message: e.message,
          existingContactId: e.existingContactId,
        });
      }
      respond({ ok: false, error: "add_failed", message: (e as Error).message });
    }
  });

  register("contacts.channels.update", async ({ params, respond }) => {
    const id = stringField(params, "id");
    if (!id) return respond({ ok: false, error: "missing_field", message: "id is required" });
    const current = getChannel(id);
    if (!current) return respond({ ok: false, error: "not_found", message: `Channel row '${id}' not found` });
    const patch: Parameters<typeof updateChannel>[1] = {};
    if (typeof params?.account === "string") patch.account = params.account;
    if (params?.account === null) patch.account = null;
    if (typeof params?.address === "string") patch.address = params.address;
    if (Array.isArray(params?.urgencies)) {
      patch.urgencies = (params.urgencies as unknown[]).filter((v): v is string => typeof v === "string");
    }
    if (typeof params?.priority === "number") patch.priority = params.priority;
    if (typeof params?.verified === "boolean") patch.verified = params.verified;
    if (params?.notifyVia === null) patch.notifyVia = null;
    if (typeof params?.notifyVia === "string") patch.notifyVia = params.notifyVia;
    try {
      const ch = updateChannel(id, patch);
      if (!ch) return respond({ ok: false, error: "not_found", message: `Channel row '${id}' not found` });
      respond({ ok: true, channel: ch });
    } catch (e) {
      if (e instanceof ContactChannelAddressInUseError) {
        return respond({
          ok: false,
          error: "address_in_use",
          message: e.message,
          existingContactId: e.existingContactId,
        });
      }
      respond({ ok: false, error: "update_failed", message: (e as Error).message });
    }
  });

  register("contacts.channels.delete", async ({ params, respond }) => {
    const id = stringField(params, "id");
    if (!id) return respond({ ok: false, error: "missing_field", message: "id is required" });
    const ok = deleteChannel(id);
    if (!ok) return respond({ ok: false, error: "not_found", message: `Channel row '${id}' not found` });
    respond({ ok: true, deletedId: id });
  });
}

function stringField(params: any, key: string): string {
  const v = params?.[key];
  return typeof v === "string" ? v.trim() : "";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
