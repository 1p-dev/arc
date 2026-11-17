import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { loadSessionEntriesForKeys, type SessionGroupMember } from "../gateway/session-utils.js";
import { sqlParams } from "../player-one-db/orchestration-store.js";
import { isMainChat } from "../sessions/arc-team.js";
import { ACTIVE_SESSION_INDEX_WHERE } from "./live-row.js";
import { getChatCatalogDb } from "./store.js";

/**
 * Which top chat is an arc's main chat (private-repo `1p/plans/arc`,
 * decision 42368882b2: the management chat leads no division). It is a chat no
 * session started, in no division and with no role, that has at least one
 * division below it: a session reporting to it that leads one. A chat over
 * several arcs is the same chat. An arc built before 17 Nov 2026 gave its main
 * chat the first division to lead itself, so that shape counts too.
 *
 * Team rows carry the answer as `arcMain`, for the one fact the browser cannot
 * see from the rows it holds: a team read lists a chat's recent helpers only,
 * and a division's lead that has been quiet for a day is behind "More
 * helpers". A read stamps the top row it returns; a chat below the top can only
 * prove the positive, so it never says false.
 */

/** Direct reports read per page; a page is one indexed range and one batched entry read. */
const REPORTS_PER_PAGE = 100;

/**
 * What a caller already holds of the top chat's live direct reports, so a
 * read repeats none of it: how many there are, and the keys and entries it has
 * read already (a team read's window of recent helpers).
 */
export type HeldReports = {
  total: number;
  keys: readonly string[];
  entries: Readonly<Record<string, SessionEntry | undefined>>;
};

/** The main chat's shape as the founding rule reads it, for a row that has no chat above it. */
function isTopWithoutPlace(member: SessionGroupMember): boolean {
  if (member.parentKey || member.parentRelation) {
    return false;
  }
  return isMainChat({ arcTeam: member.arcTeam, role: member.sessionRole }, undefined);
}

/**
 * Does a live session reporting to `topKey` lead a division? Reads the direct
 * reports a page at a time by key and stops at the first that does, so a chat
 * with one manager among hundreds of helpers costs what it takes to find it,
 * and one with none costs one page per hundred. Undefined when a report's entry
 * could not be read and none led: the answer is not known, and a transient
 * store failure must not read as "no division".
 */
function scanReports(topKey: string, rootKey: string, cfg: PlayerOneConfig): boolean | undefined {
  const db = getChatCatalogDb();
  let unread = false;
  let after = "";
  for (;;) {
    const keys = (
      db
        .prepare(
          `SELECT sessionKey FROM session_index
            WHERE rootKey = ? AND leadKey = ? AND sessionKey > ? AND ${ACTIVE_SESSION_INDEX_WHERE}
            ORDER BY sessionKey
            LIMIT ?`,
        )
        .all(...sqlParams(rootKey, topKey, after, REPORTS_PER_PAGE)) as Array<{ sessionKey?: unknown }>
    ).flatMap((row) => (typeof row.sessionKey === "string" ? [row.sessionKey] : []));
    const entries = keys.length > 0 ? loadSessionEntriesForKeys(keys, cfg) : {};
    if (keys.some((key) => entries[key]?.arcTeamsLed?.length)) {
      return true;
    }
    unread ||= keys.some((key) => !entries[key]);
    if (keys.length < REPORTS_PER_PAGE) {
      return unread ? undefined : false;
    }
    after = keys.at(-1) ?? "";
  }
}

/**
 * Whether this top row is an arc's main chat, or undefined when it cannot be
 * said. With `held`, the reports the caller has read are looked at first, and
 * the catalogue is asked only when some report is left unseen.
 */
export function readArcMain(
  member: SessionGroupMember,
  rootKey: string,
  cfg: PlayerOneConfig = loadConfig(),
  held?: HeldReports,
): boolean | undefined {
  if (!isTopWithoutPlace(member)) {
    return false;
  }
  if (member.arcTeamsLed?.length) {
    return true;
  }
  if (held) {
    if (held.total <= 0) {
      return false;
    }
    if (held.keys.some((key) => held.entries[key]?.arcTeamsLed?.length)) {
      return true;
    }
    if (held.total <= held.keys.length) {
      return held.keys.every((key) => held.entries[key]) ? false : undefined;
    }
  }
  return scanReports(member.key, rootKey, cfg);
}

/**
 * The same fact for the top of a lead chain, from the chain alone: `report` is
 * the chain's session reporting to `top` (the next lead down, or the chat
 * itself). True when it leads a division; otherwise undefined, because the
 * chain does not show the top's other reports.
 */
export function arcMainOnChain(top: SessionGroupMember, report: SessionGroupMember): true | undefined {
  return isTopWithoutPlace(top) && report.arcTeamsLed?.length ? true : undefined;
}
