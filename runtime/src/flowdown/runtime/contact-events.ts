/**
 * "These contacts changed", as an in-process event.
 *
 * Emitted by the contacts store (`contacts.ts`), the one writer of the
 * `contacts` and `contact_channels` tables, after a write that changes what a
 * surface shows about a contact: created, renamed, re-described, a new
 * picture, a handle issued, a channel added, changed or verified, merged or
 * deleted. The gateway turns it into `contacts.changed { ids }` for the
 * operator's connections (`gateway/server/contacts-events.ts`), so the Contacts
 * page, the People & agents tab, a shared chat's names and faces, and every
 * reader of the operator's card read those contacts again instead of waiting
 * for a reload.
 *
 * IDS ONLY. The contact row ids that changed and nothing about them: what
 * they are now is the reader's own `contacts.list` or `contacts.get`, read
 * with its own scope. A merge names both contacts, a delete names the contact
 * and the contacts merged into it.
 *
 * NOT FOR "LAST SEEN". A speaker's `lastSeenAt` moving is not a change to the
 * contact (`touchContactLastSeen`), and a busy chat would otherwise tell every
 * open page once a minute per speaker.
 *
 * The same shape as `sessions/participant-events.ts`: a set of listeners, and
 * a listener that throws never stops the others or the writer.
 */

export type ContactsChange = { ids: readonly string[] };

/**
 * The most ids one `contacts.changed` frame names, and the most one
 * `contacts.list` re-read takes (`ids`): a page's worth, so a frame is always
 * one call to answer.
 */
export const CONTACTS_CHANGED_MAX_IDS = 500;

type ContactsListener = (change: ContactsChange) => void;

const CONTACTS_LISTENERS = new Set<ContactsListener>();

export function onContactsChanged(listener: ContactsListener): () => void {
  CONTACTS_LISTENERS.add(listener);
  return () => {
    CONTACTS_LISTENERS.delete(listener);
  };
}

/** Tell the listeners these contacts changed. Blank and repeated ids are dropped; none at all is no event. */
export function emitContactsChanged(ids: Iterable<string | null | undefined>): void {
  if (CONTACTS_LISTENERS.size === 0) {
    return;
  }
  const unique = new Set<string>();
  for (const id of ids) {
    const trimmed = typeof id === "string" ? id.trim() : "";
    if (trimmed) {
      unique.add(trimmed);
    }
  }
  if (unique.size === 0) {
    return;
  }
  const change: ContactsChange = { ids: [...unique] };
  for (const listener of CONTACTS_LISTENERS) {
    try {
      listener(change);
    } catch {
      /* ignore */
    }
  }
}
