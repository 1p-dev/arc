/**
 * `contacts.changed { ids }`, from the contacts store's writes to the
 * operator's open pages.
 *
 * WHO HEARS IT. Every operator connection that may read contacts (the scope
 * guard in `server-broadcast.ts`): the operator's card is drawn on every page
 * (the sidebar, a chat's own rows), so there is no narrower set to send it to.
 * Each page reads again only the contacts it shows (`contacts.list` with
 * `ids`, `session.participants.get`, `contacts.operator.get`), and a page
 * showing none of them does nothing.
 *
 * SMALL AND COALESCED. The contact ids and nothing else, gathered for a short
 * window so a burst (an agent tagging fifty contacts, a merge, a speaker filed
 * and given a face in one message) is one frame, and split only past a page's
 * worth of ids. Not `dropIfSlow`: it is one small frame, and a dropped one
 * leaves a page showing an old name until it is reloaded.
 *
 * Its own module so the wiring is tested without booting a gateway.
 */

import { CONTACTS_CHANGED_MAX_IDS, onContactsChanged } from "../../flowdown/runtime/contact-events.js";

export const CONTACTS_CHANGED_EVENT = "contacts.changed";

/** How long ids are gathered before one frame goes out. */
export const CONTACTS_CHANGED_COALESCE_MS = 200;

export { CONTACTS_CHANGED_MAX_IDS };

export function wireContactsChangedEvents(params: {
  broadcast: (event: string, payload: unknown) => void;
  coalesceMs?: number;
}): () => void {
  const pending = new Set<string>();
  let timer: NodeJS.Timeout | undefined;

  const flush = () => {
    timer = undefined;
    const ids = [...pending];
    pending.clear();
    for (let start = 0; start < ids.length; start += CONTACTS_CHANGED_MAX_IDS) {
      params.broadcast(CONTACTS_CHANGED_EVENT, { ids: ids.slice(start, start + CONTACTS_CHANGED_MAX_IDS) });
    }
  };

  const unsubscribe = onContactsChanged(({ ids }) => {
    for (const id of ids) {
      pending.add(id);
    }
    if (!timer && pending.size > 0) {
      timer = setTimeout(flush, params.coalesceMs ?? CONTACTS_CHANGED_COALESCE_MS);
      timer.unref?.();
    }
  });

  return () => {
    unsubscribe();
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    pending.clear();
  };
}
