import { deliverPassiveSystemEntry as deliverPassiveSystemEntryImpl } from "../session-input/passive-entry.js";

type DeliverPassiveSystemEntry = typeof import("../session-input/passive-entry.js").deliverPassiveSystemEntry;

/**
 * Keep the chat entry's writer behind a real lazy chunk boundary: it pulls in
 * the session store and the steering queue, which the exec tool does not
 * otherwise load. A transparent re-export would let the bundler collapse this
 * module into passive-entry, which other production paths import eagerly.
 */
export function deliverPassiveSystemEntry(
  ...args: Parameters<DeliverPassiveSystemEntry>
): ReturnType<DeliverPassiveSystemEntry> {
  return deliverPassiveSystemEntryImpl(...args);
}
