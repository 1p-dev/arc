import { deliverPassiveSystemEntry as deliverPassiveSystemEntryImpl } from "../session-input/passive-entry.js";

type DeliverPassiveSystemEntry = typeof import("../session-input/passive-entry.js").deliverPassiveSystemEntry;

/**
 * The chat line's writer behind a real lazy chunk boundary, as
 * `exec-confirm/record.runtime.ts` keeps it: it pulls in the session store and
 * the steering queue, which the tool adapter does not otherwise load.
 */
export function deliverPassiveSystemEntry(
  ...args: Parameters<DeliverPassiveSystemEntry>
): ReturnType<DeliverPassiveSystemEntry> {
  return deliverPassiveSystemEntryImpl(...args);
}
