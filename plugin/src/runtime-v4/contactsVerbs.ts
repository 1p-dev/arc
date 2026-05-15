// Contacts verbs — artifact-facing read API.
//
// flow.runtime.contacts.find / .get / .primary are the read-side that
// flow programs use to look up "who is the operator?" or "is the sender
// of this email someone we know?". Mutations happen through the
// agent-facing tools (contactsAgentTools.ts), not from artifacts —
// flows shouldn't be writing into the directory.
//
// SURFACE.md § 3 lists these under "rt.contacts.find / get".

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import {
  findChannelByAddress,
  getContact,
  getPrimaryContact,
  listContacts,
  listContactRefs,
} from "./contacts.js";
import { registerRuntimeMethod } from "./registerRuntimeMethod.js";
import type { ContactKind } from "./types.js";

export function registerContactsVerbs(api: OpenClawPluginApi): void {
  registerRuntimeMethod(api, "flow.runtime.contacts.find", async (params) => {
    // Accept legacy workspaceId param OR the new listId param. listId
    // wins if both are passed; absence of both falls back to the main
    // list so existing callers keep working.
    const workspaceId = typeof params.workspaceId === "string" ? params.workspaceId : undefined;
    const listId = typeof params.listId === "string" ? params.listId : undefined;
    const kind = params.kind == null ? undefined : (params.kind as ContactKind);
    const query = typeof params.query === "string" ? params.query : undefined;
    const compact = params.compact === true;
    const limit = typeof params.limit === "number" ? params.limit : undefined;
    const filter = { listId, workspaceId, kind, query, limit };
    return compact
      ? { contacts: listContactRefs(filter) }
      : { contacts: listContacts(filter) };
  });

  registerRuntimeMethod(api, "flow.runtime.contacts.get", async (params) => {
    const id = requiredString(params.id, "id");
    const contact = getContact(id);
    if (!contact) {
      return { error: "not_found", message: `Contact ${id} not found` };
    }
    return { contact };
  });

  registerRuntimeMethod(api, "flow.runtime.contacts.primary", async (params) => {
    const workspaceId = typeof params.workspaceId === "string" ? params.workspaceId : undefined;
    const listId = typeof params.listId === "string" ? params.listId : undefined;
    const kind = (params.kind as ContactKind) ?? "operator";
    const contact = getPrimaryContact({ listId, workspaceId }, kind);
    if (!contact) {
      const scope = listId ? `list ${listId}` : (workspaceId ? `workspace ${workspaceId}` : "the main list");
      return { error: "not_found", message: `No primary ${kind} contact for ${scope}` };
    }
    return { contact };
  });

  // Reverse lookup — used by both flows (e.g. "is this inbound from a
  // known customer?") and by the dispatcher's inbound enrichment.
  registerRuntimeMethod(api, "flow.runtime.contacts.findByAddress", async (params) => {
    const channel = requiredString(params.channel, "channel");
    const address = requiredString(params.address, "address");
    const account = typeof params.account === "string" ? params.account : undefined;
    const listId = typeof params.listId === "string" ? params.listId : undefined;
    const hit = findChannelByAddress({ channel, address, account: account ?? null, listId });
    return hit
      ? { contact: hit.contact, channel: hit.channel }
      : { contact: null, channel: null };
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} is required (string)`);
  }
  return value.trim();
}
