/**
 * The contacts calls the Connections page and a shared chat make, and the
 * contact picture calls of the Contacts page's editor.
 *
 * Thin, like `a2aApi.ts`: each function is one `gateway.request` with the
 * runtime's method name and shape (`runtime/src/gateway/player-one-registrations/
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
  /**
   * `updated`: the contact that changed most recently first. `lastSeen`: the
   * contact heard from most recently first, then everybody never heard from.
   */
  sort?: ContactsSort;
  /**
   * Only these contacts, under every filter above: the re-read of the ids a
   * `contacts.changed` named (`rereadChangedContacts`).
   */
  ids?: readonly string[];
  limit: number;
  offset: number;
};

export type ContactsPage = { contacts: UiContact[]; total: number };

/** The orders `contacts.list` takes: by name, last changed, or last heard from. */
export type ContactsSort = "name" | "updated" | "lastSeen";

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
    ...(query.ids ? { ids: [...query.ids] } : {}),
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

/**
 * `contacts.changed { ids }`: the runtime's word that these contacts were
 * created, edited, given a picture, verified, merged or deleted
 * (`runtime/src/gateway/server/contacts-events.ts`). Ids only; a surface reads
 * again just the contacts it shows.
 */
export const CONTACTS_CHANGED_EVENT = "contacts.changed";

/** The ids a `contacts.changed` payload names; none for anything else. */
export function readContactsChangedIds(payload: unknown): ReadonlySet<string> {
  const ids = (payload as { ids?: unknown } | null)?.ids;
  return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && id !== "") : []);
}

/** Call `handler` with the ids of each `contacts.changed`. Answers the unsubscribe. */
export function onContactsChanged(
  gateway: Pick<GatewayClient, "on">,
  handler: (ids: ReadonlySet<string>) => void,
): () => void {
  return gateway.on(CONTACTS_CHANGED_EVENT, (payload) => {
    const ids = readContactsChangedIds(payload);
    if (ids.size > 0) handler(ids);
  });
}

/**
 * What a page showing `rows` does with the re-read of the ids an event named:
 * each shown row the re-read returned is replaced by it, each shown row it did
 * not return is dropped (deleted, merged away, or no longer matching the
 * page's filters), and a returned contact the page did not show means the page
 * itself must be read again (somebody new belongs on it). `dropped` is what to
 * take off the page's total.
 */
export function applyChangedContacts<T extends { id: string }>(
  rows: readonly T[],
  changed: ReadonlySet<string>,
  reread: readonly T[],
): { rows: T[]; dropped: number; readPageAgain: boolean } {
  const byId = new Map(reread.map((row) => [row.id, row]));
  const shown = new Set(rows.map((row) => row.id));
  const next: T[] = [];
  let dropped = 0;
  for (const row of rows) {
    if (!changed.has(row.id)) {
      next.push(row);
      continue;
    }
    const fresh = byId.get(row.id);
    if (fresh) next.push(fresh);
    else dropped += 1;
  }
  const readPageAgain = reread.some((row) => !shown.has(row.id));
  return { rows: next, dropped, readPageAgain };
}
