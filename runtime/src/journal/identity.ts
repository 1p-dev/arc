import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { getSessionProjectId } from "../projects/store.js";
import { readArcTeamEntryFromStore } from "../sessions/arc-team-store.js";
import { arcTeamSetOf, readArcTeamPlace, type ArcTeamEntryReader } from "../sessions/arc-team.js";
import { lineageFromEntry } from "../sessions/session-lineage.js";
import { arcRoleOf, type ArcRole } from "../sessions/session-role.js";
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
 *
 * Its role (Arc's reading of the stored one: a manager, else a worker) and
 * its set of team ids come from the same rows: its own team, the team it leads
 * and the team of every session above it (`sessions/arc-team.ts`), so no agent
 * ever types a team id into an entry (Frank, 2026-11-10). Each row is read
 * once for both. Both are whatever the session's start named, with no arc set
 * up first: a start that named a role and no division gives its entries the
 * role and no division (protocol test 2, 2026-11-16, where every entry of a
 * run started with roles had none).
 *
 * Its project is the one its session is filed under now, from 1p.db: every
 * entry carries it, so a read keeps to the reader's project by default (Frank,
 * 2026-11-16: "everything is tagged in the journal, so an agent can specify
 * project id by default"). This is the one place the tag is set; no agent
 * types it, and every writer (the tool, `journal.append`, the runtime's own
 * task events) comes through here.
 */

export type JournalIdentity = {
  /** The canonical key the session store answers to. */
  sessionKey: string;
  who: string;
  managerKey: string | null;
  rootKey: string;
  role: ArcRole | null;
  teams: string[];
  /**
   * The arc the session belongs to: the session at the top of its tree, named
   * only when the session is in a team (an arc's, `sessions/arc-team.ts`), else
   * null. Stamped on every entry so a read can keep to one arc.
   */
  arc: string | null;
  /** The id of the project the session is filed under; the default project when it is filed under none. */
  project: string;
};

export type JournalIdentityDeps = {
  load: (sessionKey: string) => {
    canonicalKey: string;
    entry?: NonNullable<ReturnType<ArcTeamEntryReader>>;
  };
  /** A row above the writer, for its lineage and its team. */
  readLead: ArcTeamEntryReader;
  /** The project a session is filed under (`projects/store.ts`). */
  projectOf: (sessionKey: string) => string;
};

const defaultDeps: JournalIdentityDeps = {
  load: loadSessionEntry,
  readLead: readArcTeamEntryFromStore,
  projectOf: getSessionProjectId,
};

/** The session's identity, or null when the session store holds no such session. */
export function identifyJournalSession(
  sessionKey: string,
  deps: JournalIdentityDeps = defaultDeps,
): JournalIdentity | null {
  const { canonicalKey, entry } = deps.load(sessionKey);
  if (!entry) {
    return null;
  }
  const rows = new Map<string, ReturnType<ArcTeamEntryReader>>([[canonicalKey, entry]]);
  const read: ArcTeamEntryReader = (key) => {
    if (!rows.has(key)) {
      rows.set(key, deps.readLead(key));
    }
    return rows.get(key);
  };
  const lineage = lineageFromEntry(canonicalKey, entry, read);
  const label = entry.label?.trim();
  const place = readArcTeamPlace(canonicalKey, read);
  const teams = place ? arcTeamSetOf(place) : [];
  return {
    sessionKey: canonicalKey,
    who: (label || canonicalKey).slice(0, JOURNAL_LIMITS.whoChars),
    managerKey: lineage.leadKey,
    rootKey: lineage.rootKey,
    // Arc's reading of the role the start named, in a division or not: a manager, or any other role as a worker.
    role: arcRoleOf(place?.role) ?? null,
    teams,
    arc: teams.length > 0 ? lineage.rootKey : null,
    project: deps.projectOf(canonicalKey),
  };
}
