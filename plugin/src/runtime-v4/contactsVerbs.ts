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
import type { ContactKind } from "./types.js";

type GatewayHandler = (args: {
  params?: Record<string, unknown>;
  respond: (ok: boolean, payload?: unknown) => void;
}) => Promise<void> | void;

export function registerContactsVerbs(api: OpenClawPluginApi): void {
  api.registerGatewayMethod("flow.runtime.contacts.find", wrap(async (params) => {
    const workspaceId = requiredString(params.workspaceId, "workspaceId");
    const kind = params.kind == null ? undefined : (params.kind as ContactKind);
    const query = typeof params.query === "string" ? params.query : undefined;
    const compact = params.compact === true;
    const limit = typeof params.limit === "number" ? params.limit : undefined;
    const filter = { workspaceId, kind, query, limit };
    return compact
      ? { contacts: listContactRefs(filter) }
      : { contacts: listContacts(filter) };
  }));

  api.registerGatewayMethod("flow.runtime.contacts.get", wrap(async (params) => {
    const id = requiredString(params.id, "id");
    const contact = getContact(id);
    if (!contact) {
      return { error: "not_found", message: `Contact ${id} not found` };
    }
    return { contact };
  }));

  api.registerGatewayMethod("flow.runtime.contacts.primary", wrap(async (params) => {
    const workspaceId = requiredString(params.workspaceId, "workspaceId");
    const kind = (params.kind as ContactKind) ?? "operator";
    const contact = getPrimaryContact(workspaceId, kind);
    if (!contact) {
      return { error: "not_found", message: `No primary ${kind} contact for workspace ${workspaceId}` };
    }
    return { contact };
  }));

  // Reverse lookup — used by both flows (e.g. "is this inbound from a
  // known customer?") and by the dispatcher's inbound enrichment.
  api.registerGatewayMethod("flow.runtime.contacts.findByAddress", wrap(async (params) => {
    const channel = requiredString(params.channel, "channel");
    const address = requiredString(params.address, "address");
    const account = typeof params.account === "string" ? params.account : undefined;
    const hit = findChannelByAddress({ channel, address, account: account ?? null });
    return hit
      ? { contact: hit.contact, channel: hit.channel }
      : { contact: null, channel: null };
  }));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function wrap(handler: (params: Record<string, unknown>) => Promise<unknown>): GatewayHandler {
  return async ({ params, respond }) => {
    try {
      const payload = await handler((params ?? {}) as Record<string, unknown>);
      respond(true, payload);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      respond(false, { error: "flow_runtime_error", message });
    }
  };
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} is required (string)`);
  }
  return value.trim();
}
