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

const filled = (text: string | null | undefined): boolean => typeof text === "string" && text.trim() !== "";

/** The question fields of an entry (`options`, `recommendation`, `default`): what an agent adds when it asks for an answer. */
export function isQuestion(item: Pick<OrgWaitingItem, "options" | "recommendation" | "default">): boolean {
  return cleanOptions(item.options).length > 0 || filled(item.recommendation) || filled(item.default);
}

/** A run that was stopped for good, or halted by a manager: it will not write again, so nobody can close what it left waiting. */
const ENDED_RUNS: ReadonlySet<string> = new Set(["killed", "timeout"]);
export const hasEnded = (session: Pick<OrgSession, "state" | "halted">): boolean => session.halted || (session.state !== null && ENDED_RUNS.has(session.state));

/**
 * Where a waiting entry goes. The journal records no addressee, so `arc.waiting` lists every task in the arc whose
 * latest entry waits, and most are an agent's own note, not a question for the person. It is a question for the
 * person only when all three hold: it is hard to undo (urgency `major` or above), a manager wrote it, and it carries
 * the question fields. An entry with no task id, or from a session that has ended, is left out: nobody can close it.
 * Every other waiting entry is for others.
 */
export type WaitingPlace = "need" | "other" | "left-out";

export function placeOfWaiting(item: OrgWaitingItem, session: OrgSession | undefined): WaitingPlace {
  if (!filled(item.taskId) || (session && hasEnded(session))) return "left-out";
  const byManager = session?.role?.trim().toLowerCase() === "manager";
  return isHardToUndo(item) && byManager && isQuestion(item) ? "need" : "other";
}

/** One waiting entry as a card for the person. It does not ask whether the entry belongs in Needs you (`placeOfWaiting` does). */
export function needOf(item: OrgWaitingItem, session: OrgSession | undefined): OrgNeed {
  const options = cleanOptions(item.options);
  const by = item.defaultBy ? Date.parse(item.defaultBy) : Number.NaN;
  return {
    id: `${item.sessionKey}|${item.taskId}`,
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
}

type WaitingSnapshot = Pick<OrgSnapshot, "sessions" | "waiting">;

function placed(snapshot: WaitingSnapshot, place: WaitingPlace): Array<{ item: OrgWaitingItem; session: OrgSession | undefined }> {
  const byKey = new Map(snapshot.sessions.map((session) => [session.key, session] as const));
  return snapshot.waiting
    .map((item) => ({ item, session: byKey.get(item.sessionKey) }))
    .filter(({ item, session }) => placeOfWaiting(item, session) === place);
}

/** What waits on the person, oldest first. A choice the entry names only counts when it is one of its options. */
export function needsOf(snapshot: WaitingSnapshot): OrgNeed[] {
  return placed(snapshot, "need")
    .map(({ item, session }) => needOf(item, session))
    .sort((a, b) => a.since - b.since);
}

/** A waiting entry that is not for the person: it is listed, with no way to answer it. */
export type OrgWaitingRow = {
  id: string;
  sessionKey: string;
  who: string;
  division: string | null;
  headline: string;
  urgency: OrgUrgency;
  block: boolean;
  since: number;
};

/** Everything else that waits, newest first. */
export function waitingOnOthersOf(snapshot: WaitingSnapshot): OrgWaitingRow[] {
  return placed(snapshot, "other")
    .map(({ item, session }): OrgWaitingRow => ({
      id: `${item.sessionKey}|${item.taskId}`,
      sessionKey: item.sessionKey,
      who: session ? nameOf(session) : item.label || "Unnamed chat",
      division: item.divisionName,
      headline: rowHeadline(item.headline, item.note),
      urgency: item.urgency,
      block: item.status === "blocked",
      since: item.since,
    }))
    .sort((a, b) => b.since - a.since);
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

/**
 * The footer: "9 running · 1 needs you · 12 waiting · 1 failed", leaving out what is zero. Running and failed count
 * the chats in the tree; the other two are the lists on screen, so the footer says what the person can see. `more`
 * is when the read cut the waiting list ("200+").
 */
export function summaryLine(sessions: readonly OrgSession[], needs: number, others: number, more: boolean): string {
  const totals = totalsOf(sessions);
  return [
    totals.running > 0 ? `${totals.running} running` : "",
    needs > 0 ? `${needs} ${needs === 1 ? "needs" : "need"} you` : "",
    others > 0 ? `${others}${more ? "+" : ""} waiting` : "",
    totals.failed > 0 ? `${totals.failed} failed` : "",
  ]
    .filter(Boolean)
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
