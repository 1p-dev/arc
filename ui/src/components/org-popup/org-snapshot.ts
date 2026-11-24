import { recentFromTree } from "./org-model";
import { WAITING_LIMIT, type OrgRecent, type OrgSession, type OrgSnapshot, type OrgState, type OrgTreeRead, type OrgWaitingItem } from "./org-types";

/**
 * One read of what the pop-up shows. In an arc that is `arc.tree` and
 * `arc.waiting` for the chat's arc. Outside one it is the chat's own team
 * (`arc.tree` answers it too, with no divisions) and the recent chats from the
 * session index. Where `arc.tree` is refused, the team tree stands in.
 *
 * Each answer is unwrapped here, so the rest of the pop-up works on plain
 * values. A failed read is an error, never a half-filled snapshot.
 */

export type Envelope = { ok?: boolean; payload?: unknown; error?: { message?: string } };
export type Request = (method: string, params: Record<string, unknown>) => Promise<Envelope>;

const TREE_LIMIT = 300;
const RECENT_IN_ARC = 4;
const RECENT_OUTSIDE = 6;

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
  status?: string | null;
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
    state: row.status ?? null,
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
      divisions: Array.isArray(arc.divisions) ? (arc.divisions as OrgTreeRead["divisions"]) : [],
      truncated: arc.truncated === true,
    };
  }
  const team = unwrap(await request("session_team.tree", { sessionKey }));
  const tree = team?.tree as { rootKey?: string; rows?: TeamRow[]; truncated?: boolean } | undefined;
  if (!tree || !Array.isArray(tree.rows) || tree.rows.length === 0) return null;
  return { rootKey: tree.rootKey ?? sessionKey, sessions: tree.rows.map(sessionOfTeamRow), divisions: [], truncated: tree.truncated === true };
}

type IndexRow = { sessionKey: string; agentId: string; title: string | null; firstText?: string | null; updatedAt: string; lastTextAt?: string | null };

function recentOfIndex(row: IndexRow): OrgRecent {
  const at = Date.parse(row.lastTextAt || row.updatedAt);
  const state: OrgState = "idle";
  return {
    key: row.sessionKey,
    agentId: row.agentId,
    title: (row.title || row.firstText || "Untitled chat").trim().slice(0, 80),
    sub: row.agentId,
    state,
    at: Number.isFinite(at) ? at : 0,
  };
}

async function readRecentOutside(request: Request): Promise<OrgRecent[]> {
  const list = unwrap(await request("session_index.list", { limit: RECENT_OUTSIDE, orderBy: "updatedAt", order: "desc" }));
  const rows = Array.isArray(list?.sessions) ? (list.sessions as IndexRow[]) : [];
  return rows.map(recentOfIndex);
}

/** Read the pop-up's snapshot for a chat, or null when its tree cannot be read at all. */
export async function readSnapshot(request: Request, sessionKey: string, now: number): Promise<OrgSnapshot | null> {
  const [tree, waitingAnswer] = await Promise.all([
    readTree(request, sessionKey),
    request("arc.waiting", { sessionKey, limit: WAITING_LIMIT }).then(unwrap, () => null),
  ]);
  if (!tree) return null;
  const inArc = tree.divisions.length > 0 || tree.sessions.some((session) => session.divisionId);
  const waiting = Array.isArray(waitingAnswer?.items) ? (waitingAnswer.items as OrgWaitingItem[]) : [];
  const recent = inArc ? recentFromTree(tree.sessions, RECENT_IN_ARC) : await readRecentOutside(request).catch(() => []);
  return {
    rootKey: tree.rootKey,
    inArc,
    sessions: tree.sessions,
    waiting,
    recent,
    truncated: tree.truncated || waitingAnswer?.truncated === true,
    waitingTruncated: waitingAnswer?.truncated === true,
    at: now,
  };
}
