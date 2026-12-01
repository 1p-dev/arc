/**
 * Pre-compaction triggered pinned directives: reading a session's active
 * `pre-compaction` pins and formatting compact reminder lists (ids + labels/
 * short previews only, never full bodies) for context notices, the
 * pre-compaction warning, the `oc_subagents compact` confirmation gate, and
 * the completed-compaction notice when a compaction ran without a reminder.
 */
import { readTriggeredPins, type SessionPin } from "../../sessions/session-pins.js";
import { readPinTargetEntry } from "./pins-store.js";

export {
  formatPinPreview,
  formatPostCompactionDuePinsReminder,
  formatPreCompactionPinsList,
  formatPreCompactionPinsReminder,
  formatTriggeredPinLine,
  selectDuePreCompactionPinsForCompletedNotice,
} from "./pre-compaction-pins-format.js";

/** Read the session's current `pre-compaction` pins fresh from the session store. */
export function readPreCompactionPinsForSession(sessionKey: string): SessionPin[] {
  const entry = readPinTargetEntry(sessionKey);
  return readTriggeredPins(entry, "pre-compaction");
}
