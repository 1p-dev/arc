import type { SessionTeamRow } from "../chat-catalog/session-team.js";
import {
  humaniseDivisionId,
  placeRows,
  summariseDivisions,
  type ArcDivisionView,
  type DivisionRow,
} from "./divisions.js";
import type { ArcLatestEntry } from "./journal-reads.js";

/**
 * The arc's tree as `arc.tree` answers it: the team tree's rows
 * (`session_team.tree`, read from the chat catalogue and the session rows, a
 * projection that grants nothing), each with its division and its latest
 * journal entry, and the divisions they make up. Pure: the reads are the
 * caller's.
 */

export type ArcTreeSession = {
  key: string;
  parentKey: string | null;
  depth: number;
  agentId: string;
  label: string | null;
  /** The chat's title as the sidebar shows it, else its display name. */
  title: string | null;
  /** Its run's state (`running`, `done`, `failed`, `killed`, `timeout`); null before it ran. */
  state: string | null;
  /** A manager's stop halted it. */
  halted: boolean;
  /** Its role as stored, free text ("manager", "worker", ...); null when it has none. */
  role: string | null;
  divisionId: string | null;
  divisionName: string | null;
  /** The divisions it leads. */
  leads: string[];
  statusLine: string | null;
  /** When it last produced a message (ISO), from the catalogue. */
  lastActiveAt: string | null;
  latestEntry: ArcLatestEntry | null;
};

export type ArcTree = {
  rootKey: string;
  sessions: ArcTreeSession[];
  divisions: ArcDivisionView[];
  /** The limit cut the tree: the rows are its nearest part, depth first. */
  truncated: boolean;
};

/** A team tree row as the divisions read it. */
export function divisionRowOf(row: SessionTeamRow): DivisionRow {
  return {
    key: row.key,
    parentKey: row.parentKey ?? null,
    role: row.sessionRole ?? null,
    arcTeam: row.arcTeam ?? null,
    arcTeamsLed: row.arcTeamsLed ?? [],
    state: row.status ?? null,
  };
}

export function buildArcTree(params: {
  tree: { rootKey: string; rows: SessionTeamRow[]; truncated: boolean };
  latest: ReadonlyMap<string, ArcLatestEntry>;
  isRecordKeeper: (key: string) => boolean;
}): ArcTree {
  const { tree } = params;
  const divisionRows = tree.rows.map(divisionRowOf);
  const placed = placeRows(divisionRows);
  const sessions = tree.rows.map((row): ArcTreeSession => {
    const divisionId = placed.get(row.key) ?? null;
    return {
      key: row.key,
      parentKey: row.parentKey ?? null,
      depth: row.depth,
      agentId: row.agentId,
      label: row.label ?? null,
      title: row.displayName ?? null,
      state: row.status ?? null,
      halted: typeof row.haltedAt === "number",
      role: row.sessionRole ?? null,
      divisionId,
      divisionName: divisionId ? humaniseDivisionId(divisionId) : null,
      leads: row.arcTeamsLed ?? [],
      statusLine: row.statusLine ?? null,
      lastActiveAt: row.lastActiveAt,
      latestEntry: params.latest.get(row.key) ?? null,
    };
  });
  return {
    rootKey: tree.rootKey,
    sessions,
    divisions: summariseDivisions(divisionRows, placed, params.isRecordKeeper),
    truncated: tree.truncated,
  };
}
