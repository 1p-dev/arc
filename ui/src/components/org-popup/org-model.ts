import { isHardToUndo } from "./answer-question";
import { rowHeadline } from "./org-headline";
import type { OrgRecent, OrgSession, OrgSnapshot, OrgState, OrgUrgency, OrgWaitingItem } from "./org-types";

/**
 * What the pop-up shows, decided from one snapshot. Pure: no DOM, no clock of
 * its own (`now` is an argument), so the tests run it as it is.
 */

const FAILED_RUNS: ReadonlySet<string> = new Set(["failed", "killed", "timeout"]);
const WAITING_STATUSES: ReadonlySet<string> = new Set(["waiting", "blocked"]);
const WORST: Record<OrgState, number> = { failed: 3, waiting: 2, running: 1, idle: 0 };

/** A session's name: its title, else its label, and never a machine key. */
export function nameOf(session: Pick<OrgSession, "title" | "label">): string {
  const name = session.title || session.label || "";
  return name && !/^agent:/.test(name) ? name : "Unnamed chat";
}

export function stateOf(session: OrgSession): OrgState {
  if (session.state === "running" && !session.halted) return "running";
  if (session.state && FAILED_RUNS.has(session.state)) return "failed";
  if (session.latestEntry && WAITING_STATUSES.has(session.latestEntry.status)) return "waiting";
  return "idle";
}

/** The role as a word: "manager" reads "Manager"; none reads nothing. */
export function roleWord(session: Pick<OrgSession, "role">): string {
  const role = session.role?.trim();
  return role ? role.charAt(0).toUpperCase() + role.slice(1) : "";
}

/** The line a row shows under its name: the session's status line, else its latest entry's headline. */
export function lineOf(session: OrgSession): string {
  if (session.statusLine?.trim()) return session.statusLine.trim();
  const latest = session.latestEntry;
  return latest ? rowHeadline(latest.headline, latest.note) : "";
}

export function activeAt(session: OrgSession): number {
  const stamp = Date.parse(session.lastActiveAt ?? "");
  const latest = session.latestEntry?.at ?? 0;
  return Math.max(Number.isFinite(stamp) ? stamp : 0, latest);
}

export type OrgNode = {
  key: string;
  session: OrgSession;
  name: string;
  state: OrgState;
  line: string;
  at: number;
  children: OrgNode[];
  /** Sessions under this one, all levels. */
  below: number;
  /** The most urgent state among the sessions under this one. */
  worstBelow: OrgState;
};

/** The tree as nested nodes, roots first. A session whose parent is not in the read is a root; a loop is cut where it closes. */
export function buildTree(sessions: readonly OrgSession[]): OrgNode[] {
  const byKey = new Map(sessions.map((session) => [session.key, session] as const));
  const kids = new Map<string, OrgSession[]>();
  const roots: OrgSession[] = [];
  for (const session of sessions) {
    const parent = session.parentKey && session.parentKey !== session.key && byKey.has(session.parentKey) ? session.parentKey : null;
    if (!parent) roots.push(session);
    else kids.set(parent, [...(kids.get(parent) ?? []), session]);
  }
  const seen = new Set<string>();
  const make = (session: OrgSession): OrgNode => {
    seen.add(session.key);
    const children = (kids.get(session.key) ?? []).filter((child) => !seen.has(child.key)).map(make);
    const state = stateOf(session);
    let worst: OrgState = "idle";
    for (const child of children) {
      for (const candidate of [child.state, child.worstBelow]) if (WORST[candidate] > WORST[worst]) worst = candidate;
    }
    return {
      key: session.key,
      session,
      name: nameOf(session),
      state,
      line: lineOf(session),
      at: activeAt(session),
      children,
      below: children.reduce((sum, child) => sum + 1 + child.below, 0),
      worstBelow: worst,
    };
  };
  const nodes = roots.map(make);
  // A session inside a loop has no root above it: it still gets its row.
  for (const session of sessions) if (!seen.has(session.key)) nodes.push(make(session));
  return nodes;
}

export type OrgNeed = {
  /** Stable across reads, so a card is the same card when the list updates. */
  id: string;
  taskId: string | null;
  sessionKey: string;
  who: string;
  division: string | null;
  headline: string;
  note: string;
  urgency: OrgUrgency;
  /** Hard to undo (`major` or `emergency`): answered in the chat, never by one tap. */
  hard: boolean;
  block: boolean;
  options: string[];
  recommendation: string | null;
  defaultOption: string | null;
  defaultBy: number | null;
  since: number;
};

function cleanOptions(raw: OrgWaitingItem["options"]): string[] {
  if (!Array.isArray(raw)) return [];
  const labels = raw.filter((label): label is string => typeof label === "string" && label.trim() !== "" && label.length <= 40);
  return [...new Set(labels)].slice(0, 5);
}

/** What waits on the person, oldest first. A choice the entry names only counts when it is one of its options. */
export function needsOf(snapshot: Pick<OrgSnapshot, "sessions" | "waiting">): OrgNeed[] {
  const byKey = new Map(snapshot.sessions.map((session) => [session.key, session] as const));
  return snapshot.waiting
    .map((item): OrgNeed => {
      const options = cleanOptions(item.options);
      const session = byKey.get(item.sessionKey);
      const by = item.defaultBy ? Date.parse(item.defaultBy) : Number.NaN;
      return {
        id: item.taskId ? `${item.sessionKey}|${item.taskId}` : `entry:${item.id}`,
        taskId: item.taskId,
        sessionKey: item.sessionKey,
        who: session ? nameOf(session) : item.label || "Unnamed chat",
        division: item.divisionName,
        headline: rowHeadline(item.headline, item.note),
        note: item.note,
        urgency: item.urgency,
        hard: isHardToUndo(item),
        block: item.status === "blocked",
        options,
        recommendation: item.recommendation && options.includes(item.recommendation) ? item.recommendation : null,
        defaultOption: item.default && options.includes(item.default) ? item.default : null,
        defaultBy: item.default && Number.isFinite(by) ? by : null,
        since: item.since,
      };
    })
    .sort((a, b) => a.since - b.since);
}

/** The chats that spoke last, from the tree: the jump list inside an arc. */
export function recentFromTree(sessions: readonly OrgSession[], limit: number): OrgRecent[] {
  return sessions
    .filter((session) => activeAt(session) > 0)
    .sort((a, b) => activeAt(b) - activeAt(a))
    .slice(0, limit)
    .map((session) => ({
      key: session.key,
      agentId: session.agentId,
      title: nameOf(session),
      sub: [roleWord(session), session.divisionName].filter(Boolean).join(" · "),
      state: stateOf(session),
      at: activeAt(session),
    }));
}

export function totalsOf(sessions: readonly OrgSession[]): Record<Exclude<OrgState, "idle">, number> {
  const totals = { running: 0, waiting: 0, failed: 0 };
  for (const session of sessions) {
    const state = stateOf(session);
    if (state !== "idle") totals[state] += 1;
  }
  return totals;
}

/** "9 running · 2 waiting · 1 failed", leaving out what is zero. */
export function totalsLine(sessions: readonly OrgSession[]): string {
  const totals = totalsOf(sessions);
  return (["running", "waiting", "failed"] as const)
    .filter((state) => totals[state] > 0)
    .map((state) => `${totals[state]} ${state}`)
    .join(" · ");
}

export type OrgSearchResult = { agents: OrgNode[]; needs: OrgNeed[] };

const MAX_RESULTS = 8;

/** Every word of the query must appear in the haystack, in any order, ignoring case. */
export function matchesQuery(haystack: string, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return false;
  const text = haystack.toLowerCase();
  return words.every((word) => text.includes(word));
}

function flatten(nodes: readonly OrgNode[]): OrgNode[] {
  return nodes.flatMap((node) => [node, ...flatten(node.children)]);
}

/** The agents and waiting items that match: names, roles, divisions and the line each shows. */
export function searchSnapshot(snapshot: Pick<OrgSnapshot, "sessions" | "waiting">, query: string): OrgSearchResult {
  const agents = flatten(buildTree(snapshot.sessions))
    .filter((node) =>
      matchesQuery([node.name, node.session.label, roleWord(node.session), node.session.divisionName, node.line].filter(Boolean).join(" "), query),
    )
    .slice(0, MAX_RESULTS);
  const needs = needsOf(snapshot)
    .filter((need) => matchesQuery([need.headline, need.note, need.who, need.division].filter(Boolean).join(" "), query))
    .slice(0, MAX_RESULTS);
  return { agents, needs };
}
