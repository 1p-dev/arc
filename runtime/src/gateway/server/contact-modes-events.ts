/**
 * Bridges in-process contact mode changes (`notifications/modes-events.ts`) to
 * the gateway broadcast event `contacts.modes.changed` (WRITE_SCOPE, instance-wide).
 *
 * Payload is metadata only (`{ contactId, activeModeId, modeName, setAt, endsAt }`) —
 * never instructions or message text.
 */

import { CONTACTS_MODES_CHANGED_EVENT, onContactModesChanged } from "../../notifications/modes-events.js";

export { CONTACTS_MODES_CHANGED_EVENT };

export function wireContactModesChangedEvents(params: {
  broadcast: (event: string, payload: unknown) => void;
}): () => void {
  return onContactModesChanged((payload) => {
    params.broadcast(CONTACTS_MODES_CHANGED_EVENT, payload);
  });
}
