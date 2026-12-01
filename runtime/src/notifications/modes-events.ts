/**
 * In-process event bus for contact notification mode changes (`contacts.modes.changed`).
 *
 * Metadata only (`contactId`, `activeModeId`, `modeName`, `setAt`, `endsAt`) — never
 * instructions or message text. The gateway bridges this to `contacts.modes.changed`
 * (`gateway/server/contact-modes-events.ts`) under `WRITE_SCOPE`.
 */

import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { ContactModesChangedPayload } from "./modes-contract.js";

export const CONTACTS_MODES_CHANGED_EVENT = "contacts.modes.changed";

type ContactModesListener = (payload: ContactModesChangedPayload) => void;

const LISTENERS_KEY = Symbol.for("player-one.notifications.contact-modes-listeners");
const listeners = resolveGlobalSingleton<Set<ContactModesListener>>(LISTENERS_KEY, () => new Set());

export function onContactModesChanged(listener: ContactModesListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function emitContactModesChanged(payload: ContactModesChangedPayload): void {
  if (listeners.size === 0) {
    return;
  }
  for (const listener of listeners) {
    try {
      listener(payload);
    } catch {
      /* a failing listener never stops the store or sibling listeners */
    }
  }
}
