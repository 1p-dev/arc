import { loadSessionEntry } from "../../gateway/session-utils.js";
import { isTeamExcludedSessionKey, leadKeyOf } from "../../sessions/session-lineage.js";

/** The lead to tell of an input its session could not take, if it has one, and the session's label. */
export function leadToTell(sessionKey: string): { lead: string | null; label?: string } {
  let entry: ReturnType<typeof loadSessionEntry>["entry"];
  try {
    entry = loadSessionEntry(sessionKey).entry;
  } catch {
    entry = undefined;
  }
  const rawLead = isTeamExcludedSessionKey(sessionKey) ? null : leadKeyOf(entry);
  const lead = rawLead && rawLead.toLowerCase() !== sessionKey.toLowerCase() ? rawLead : null;
  return { lead, ...(entry?.label ? { label: entry.label } : {}) };
}
