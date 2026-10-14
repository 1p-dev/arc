// Contacts verbs — artifact-facing read API.
//
// flow.runtime.contacts.find / .get / .primary are the read-side that
// flow programs use to look up "who is the operator?" or "is the sender
// of this email someone we know?". Mutations happen through the
// agent-facing tools (contactsAgentTools.ts), not from artifacts —
// flows shouldn't be writing into the directory.
//
// SURFACE.md § 3 lists these under "rt.contacts.find / get".

import {
  countContacts,
  findChannelByAddress,
  getContact,
  getPrimaryContact,
  listAllContacts,
  listContactRefs,
  listContacts,
} from "../../../flowdown/runtime/contacts.js";
import type { ContactKind } from "../../../flowdown/runtime/types.js";
import type { PlayerOnePluginApi } from "../../../plugins/types.js";
import { registerRuntimeMethod } from "./registerRuntimeMethod.js";

export function registerContactsVerbs(api: PlayerOnePluginApi): void {
  registerRuntimeMethod(api, "flow.runtime.contacts.find", async (params) => {
    // Accept legacy workspaceId param OR the new listId param. listId
    // wins if both are passed; absence of both falls back to the main
    // list so existing callers keep working.
    const workspaceId = typeof params.workspaceId === "string" ? params.workspaceId : undefined;
    const listId = typeof params.listId === "string" ? params.listId : undefined;
    const kind = params.kind == null ? undefined : (params.kind as ContactKind);
    const query = typeof params.query === "string" ? params.query : undefined;
    const compact = params.compact === true;
    // `all:true` returns EVERY matching contact, paging internally — the
    // primitive a flow uses to reach an entire list without guessing a
    // safe cap (the old "limit:200 and hope" pattern silently truncated).
    const all = params.all === true;
    const limit = typeof params.limit === "number" ? params.limit : undefined;
    const offset = typeof params.offset === "number" ? params.offset : undefined;
    const filter = { listId, workspaceId, kind, query, limit, offset };

    // total over the same predicate (excludes tags — see countContacts)
    // so a caller knows when it has read the whole list.
    const total = countContacts(filter);

    if (all) {
      const full = listAllContacts({ listId, workspaceId, kind, query });
      const contacts = compact
        ? full.map((c) => ({ id: c.id, displayName: c.displayName, kind: c.kind, listId: c.listId }))
        : full;
      return { contacts, total, hasMore: false, nextOffset: null, returned: contacts.length };
    }

    const effLimit = Math.min(Math.max(limit ?? 100, 1), 500);
    const effOffset = Math.max(offset ?? 0, 0);
    const contacts = compact ? listContactRefs(filter) : listContacts(filter);
    const hasMore = effOffset + contacts.length < total;
    return {
      contacts,
      total,
      returned: contacts.length,
      offset: effOffset,
      limit: effLimit,
      hasMore,
      nextOffset: hasMore ? effOffset + contacts.length : null,
    };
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
    // workspaceId accepted-and-ignored for back-compat; contacts are
    // identified by listId + kind only since 2026-05-17.
    const listId = typeof params.listId === "string" ? params.listId : undefined;
    const kind = (params.kind as ContactKind) ?? "operator";
    const contact = getPrimaryContact({ listId }, kind);
    if (!contact) {
      const scope = listId ? `list ${listId}` : "the main list";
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
    return hit ? { contact: hit.contact, channel: hit.channel } : { contact: null, channel: null };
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
