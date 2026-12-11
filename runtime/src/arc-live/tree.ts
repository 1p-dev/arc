import type { SessionTeamRow } from "../chat-catalog/session-team.js";
import type { TurnPauseReason } from "../process/turn-budget.js";
import {
  divisionDisplayName,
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
  /** What the chat is for, in one sentence, from the agent that spawned it; null when nobody described it. */
  description: string | null;
  /** The first line of its first message, trimmed and capped (FIRST_LINE_CHARS); null before it spoke. */
  firstLine: string | null;
  /** Its run's state (`running`, `paused`, `done`, `failed`, `killed`, `timeout`); null before it ran. */
  state: string | null;
  /** Why a queued turn is paused (`disk` or `operator`); null when not paused. */
  pauseReason: TurnPauseReason | null;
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

/** How long a first line may be: a name, not the message. */
export const FIRST_LINE_CHARS = 120;

/** The first non-blank line of a message, its spaces collapsed, cut to FIRST_LINE_CHARS characters; null when blank. */
export function firstLineOf(text: string | null | undefined): string | null {
  const line = (text ?? "").split(/\r\n|\r|\n|\u2028|\u2029/).find((part) => part.trim()) ?? "";
  const chars = Array.from(line.replace(/\s+/g, " ").trim());
  if (chars.length === 0) {
    return null;
  }
  return chars.length <= FIRST_LINE_CHARS
    ? chars.join("")
    : `${chars
        .slice(0, FIRST_LINE_CHARS - 1)
        .join("")
        .trimEnd()}…`;
}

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
  divisionNames?: ReadonlyMap<string, string>;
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
      description: row.description?.trim() || null,
      firstLine: firstLineOf(row.firstText),
      state: row.status ?? null,
      pauseReason: row.pauseReason ?? null,
      halted: typeof row.haltedAt === "number",
      role: row.sessionRole ?? null,
      divisionId,
      divisionName: divisionId ? divisionDisplayName(divisionId, params.divisionNames) : null,
      leads: row.arcTeamsLed ?? [],
      statusLine: row.statusLine ?? null,
      lastActiveAt: row.lastActiveAt,
      latestEntry: params.latest.get(row.key) ?? null,
    };
  });
  return {
    rootKey: tree.rootKey,
    sessions,
    divisions: summariseDivisions(divisionRows, placed, params.divisionNames),
    truncated: tree.truncated,
  };
}
