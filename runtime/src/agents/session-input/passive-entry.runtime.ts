import { appendSystemEntryInSessionLane as appendImpl } from "../../gateway/system-entry.js";
import { deliverPassiveSystemEntry as deliverImpl } from "./passive-entry.js";

type Deliver = typeof import("./passive-entry.js").deliverPassiveSystemEntry;
type Append = typeof import("../../gateway/system-entry.js").appendSystemEntryInSessionLane;

/**
 * Keep the passive system-entry helper behind a real lazy chunk boundary for
 * the run, which does not otherwise load the session store's hub. A transparent
 * re-export would let the bundler collapse this module into the ones other
 * production paths import eagerly.
 */
export function deliverPassiveSystemEntry(...args: Parameters<Deliver>): ReturnType<Deliver> {
  return deliverImpl(...args);
}

export function appendSystemEntryInSessionLane(...args: Parameters<Append>): ReturnType<Append> {
  return appendImpl(...args);
}
