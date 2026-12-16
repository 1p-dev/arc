import { fallbackHeadline } from "./org-headline";
import type { OrgDivision, OrgJournalEntry, OrgSession, OrgSnapshot, OrgTreeRead } from "./org-types";

/**
 * One read of what the pop-up shows: the arc tree (`arc.tree`, falling back to
 * `session_team.tree` where `arc.tree` is unavailable) and the recent journal
 * entries (`journal.query` with `scope: "tree", history: true, runtime: true`),
 * the same data Live arc's running-chats strip and Activity feed read.
 */

export type Envelope = { ok?: boolean; payload?: unknown; error?: { message?: string } };
export type Request = (method: string, params: Record<string, unknown>) => Promise<Envelope>;

const TREE_LIMIT = 300;
export const JOURNAL_LIMIT = 100;

type Wire = { ok?: boolean; code?: string; message?: string } & Record<string, unknown>;

function unwrap(response: Envelope | undefined): Wire | null {
  if (!response?.ok) return null;
  const payload = response.payload as Wire | undefined;
  return payload && payload.ok !== false ? payload : null;
}

type TeamRow = {
  key: string;
  parentKey?: string | null;
  depth: number;
  agentId: string;
  label?: string | null;
  displayName?: string | null;
  description?: string | null;
  firstText?: string | null;
  status?: string | null;
  pauseReason?: "disk" | "operator" | null;
  haltedAt?: number | null;
  sessionRole?: string | null;
  statusLine?: string | null;
  lastActiveAt?: string | null;
};

/** The team tree's rows in the arc tree's shape, for when `arc.tree` is not answered. */
function sessionOfTeamRow(row: TeamRow): OrgSession {
  return {
    key: row.key,
    parentKey: row.parentKey ?? null,
    depth: row.depth,
    agentId: row.agentId,
    label: row.label ?? null,
    title: row.displayName ?? null,
    description: row.description?.trim() || null,
    firstLine: fallbackHeadline(row.firstText ?? ""),
    state: row.status ?? null,
    pauseReason: row.pauseReason ?? null,
    halted: typeof row.haltedAt === "number",
    role: row.sessionRole ?? null,
    divisionId: null,
    divisionName: null,
    leads: [],
    statusLine: row.statusLine ?? null,
    lastActiveAt: row.lastActiveAt ?? null,
    latestEntry: null,
  };
}

async function readTree(request: Request, sessionKey: string): Promise<OrgTreeRead | null> {
  const arc = unwrap(await request("arc.tree", { sessionKey, limit: TREE_LIMIT }));
  if (arc && Array.isArray(arc.sessions)) {
    return {
      rootKey: String(arc.rootKey ?? sessionKey),
      sessions: arc.sessions as OrgSession[],
      divisions: Array.isArray(arc.divisions) ? (arc.divisions as OrgDivision[]) : [],
      truncated: arc.truncated === true,
    };
  }
  const team = unwrap(await request("session_team.tree", { sessionKey }));
  const tree = team?.tree as { rootKey?: string; rows?: TeamRow[]; truncated?: boolean } | undefined;
  if (!tree || !Array.isArray(tree.rows) || tree.rows.length === 0) return null;
  return {
    rootKey: tree.rootKey ?? sessionKey,
    sessions: tree.rows.map(sessionOfTeamRow),
    divisions: [],
    truncated: tree.truncated === true,
  };
}

/** Read the pop-up's snapshot for a chat, or null when its tree cannot be read. */
export async function readSnapshot(request: Request, sessionKey: string, now: number): Promise<OrgSnapshot | null> {
  const [tree, journalAnswer] = await Promise.all([
    readTree(request, sessionKey),
    request("journal.query", {
      sessionKey,
      scope: "tree",
      history: true,
      runtime: true,
      limit: JOURNAL_LIMIT,
    }).then(unwrap, () => null),
  ]);
  if (!tree) return null;
  const inArc = tree.divisions.length > 0 || tree.sessions.some((session) => session.divisionId);
  const entries = Array.isArray(journalAnswer?.entries) ? (journalAnswer.entries as OrgJournalEntry[]) : [];
  return {
    rootKey: tree.rootKey,
    inArc,
    sessions: tree.sessions,
    divisions: tree.divisions,
    entries,
    truncated: tree.truncated,
    at: now,
  };
}
