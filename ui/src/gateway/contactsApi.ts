/**
 * The contacts calls the Connections page and a shared chat make, and the
 * contact picture calls of the Contacts page's editor.
 *
 * Thin, like `a2aApi.ts`: each function is one `gateway.request` with the
 * runtime's method name and shape (`runtime/src/gateway/easy-registrations/
 * runtime/contactsGateway.ts`). The Contacts page keeps its own helper for the
 * rest of its larger surface.
 *
 * A refusal comes back as an Error carrying the runtime's own message, shown as
 * given and never matched on.
 */

import type { GatewayClient } from "@/gateway/client";
import type { ContactConnectionFilter, UiContact } from "@/lib/remoteContacts";

async function call<T>(gateway: GatewayClient, method: string, params: Record<string, unknown>): Promise<T> {
  const res = await gateway.request(method, params);
  if (res.ok) return (res.payload ?? {}) as T;
  // A contacts handler refuses with `{ error, message }` as its payload.
  const payload = (res.payload ?? {}) as { error?: string; message?: string };
  throw new Error(payload.message ?? payload.error ?? res.error?.message ?? `${method} failed`);
}

export type ContactsPageQuery = {
  listId: string;
  /** Name or tag, as the Contacts page searches. */
  query?: string;
  /** Agents only (true), people only (false), or both (undefined). */
  isAgent?: boolean;
  connection?: ContactConnectionFilter;
  verified?: boolean;
  /** `updated`: the contact that changed most recently first. */
  sort?: "name" | "updated";
  limit: number;
  offset: number;
};

export type ContactsPage = { contacts: UiContact[]; total: number };

/** One page of a list and the number of contacts matching, in one call. */
export async function contactsListPage(gateway: GatewayClient, query: ContactsPageQuery): Promise<ContactsPage> {
  const data = await call<{ contacts?: UiContact[]; total?: number }>(gateway, "contacts.list", {
    listId: query.listId,
    limit: query.limit,
    offset: query.offset,
    ...(query.query ? { query: query.query } : {}),
    ...(query.isAgent === undefined ? {} : { isAgent: query.isAgent }),
    ...(query.connection ? { channel: query.connection.channel } : {}),
    ...(query.connection?.channelAddressPrefix
      ? { channelAddressPrefix: query.connection.channelAddressPrefix }
      : {}),
    ...(query.verified === undefined ? {} : { verified: query.verified }),
    ...(query.sort ? { sort: query.sort } : {}),
  });
  const contacts = Array.isArray(data.contacts) ? data.contacts : [];
  return { contacts, total: typeof data.total === "number" ? data.total : contacts.length };
}

/** Rename one contact. Answers the row as the runtime now holds it. */
export async function contactsRename(gateway: GatewayClient, id: string, displayName: string): Promise<UiContact> {
  const data = await call<{ contact: UiContact }>(gateway, "contacts.update", { id, displayName });
  return data.contact;
}

/**
 * Set the operator's own picture of a contact (`contacts.avatar.set`): the
 * crop dialog's data URL, which the runtime re-encodes and keeps. Answers the
 * row as the runtime now holds it.
 */
export async function contactsAvatarSet(gateway: GatewayClient, id: string, image: string): Promise<UiContact> {
  const data = await call<{ contact: UiContact }>(gateway, "contacts.avatar.set", { id, image });
  return data.contact;
}

/** Remove the operator's picture of a contact (`contacts.avatar.remove`). Answers the row as it now is. */
export async function contactsAvatarRemove(gateway: GatewayClient, id: string): Promise<UiContact> {
  const data = await call<{ contact: UiContact }>(gateway, "contacts.avatar.remove", { id });
  return data.contact;
}

/**
 * A shared chat's participants, joined with their contacts' current names
 * (`session.participants.get`). Rows as sent; `speakerContactIndex` reads them.
 */
export async function sessionParticipantsGet(gateway: GatewayClient, sessionKey: string): Promise<unknown[]> {
  const data = await call<{ participants?: unknown }>(gateway, "session.participants.get", { sessionKey });
  return Array.isArray(data.participants) ? data.participants : [];
}

/**
 * Merge contact `from` into contact `into` (`contacts.merge`): `from`'s
 * channels, tags and notes move onto `into`, and `from`'s id and handle name
 * `into` from then on. Cannot be undone. Answers the kept contact as it now is.
 */
export async function contactsMerge(gateway: GatewayClient, from: string, into: string): Promise<UiContact> {
  const data = await call<{ contact: UiContact }>(gateway, "contacts.merge", { from, into });
  return data.contact;
}
