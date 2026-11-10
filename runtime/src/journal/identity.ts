import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { readLeadEntryFromStore } from "../sessions/session-lineage-stamp.js";
import { lineageFromEntry, type LineageEntryReader } from "../sessions/session-lineage.js";
import { JOURNAL_LIMITS } from "./fields.js";

/**
 * Who a journal entry is from, read off the writer's own session row at the
 * moment of writing: never from what the caller says.
 *
 * `who` is the session's label (its position, which the teammate tool
 * addresses), else its key. The manager is the session's lead and the root
 * the top of its chain, both from the one lineage owner
 * (`sessions/session-lineage.ts`), so the journal and the tree always agree
 * about who sits under whom.
 */

export type JournalIdentity = {
  /** The canonical key the session store answers to. */
  sessionKey: string;
  who: string;
  managerKey: string | null;
  rootKey: string;
};

export type JournalIdentityDeps = {
  load: (sessionKey: string) => {
    canonicalKey: string;
    entry?: Parameters<typeof lineageFromEntry>[1] & { label?: string };
  };
  readLead: LineageEntryReader;
};

const defaultDeps: JournalIdentityDeps = { load: loadSessionEntry, readLead: readLeadEntryFromStore };

/** The session's identity, or null when the session store holds no such session. */
export function identifyJournalSession(
  sessionKey: string,
  deps: JournalIdentityDeps = defaultDeps,
): JournalIdentity | null {
  const { canonicalKey, entry } = deps.load(sessionKey);
  if (!entry) {
    return null;
  }
  const lineage = lineageFromEntry(canonicalKey, entry, deps.readLead);
  const label = entry.label?.trim();
  return {
    sessionKey: canonicalKey,
    who: (label || canonicalKey).slice(0, JOURNAL_LIMITS.whoChars),
    managerKey: lineage.leadKey,
    rootKey: lineage.rootKey,
  };
}
