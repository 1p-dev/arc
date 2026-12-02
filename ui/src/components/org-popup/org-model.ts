import { rowHeadline } from "./org-headline";
import type { OrgNeedItem, OrgNeedUrgency, OrgRecent, OrgSession, OrgSnapshot, OrgState, OrgUrgency, OrgWaitingItem } from "./org-types";

/**
 * What the pop-up shows, decided from one snapshot. Pure: no DOM, no clock of
 * its own (`now` is an argument), so the tests run it as it is.
 */

const FAILED_RUNS: ReadonlySet<string> = new Set(["failed", "killed", "timeout"]);
const WAITING_STATUSES: ReadonlySet<string> = new Set(["waiting", "blocked"]);
const WORST: Record<OrgState, number> = { failed: 3, waiting: 2, running: 1, idle: 0 };

/**
 * A machine-made name: an agent key (`agent:...`), or text carrying a generated id, a run of 8 or more hex digits
 * between separators with at least one letter among them (`team-chat-ops-manager-89d554ad`, a division's
 * `arc-000000000000`), so a date such as `deploy-20261125` still names its chat. Frank's standing rule: nothing that
 * reaches him shows an id. The live arc app's `model.js` holds the same rule (the parity test).
 */
const MACHINE_ID = /(^|[-_:./])(?=[0-9]*[a-f])[0-9a-f]{8,}(?=$|[-_:./])/i;

/** Text that can name a chat: trimmed, and empty when it is blank or machine-made. */
function shownName(text: string | null | undefined): string {
  const name = text?.trim() ?? "";
  return /^agent:/.test(name) || MACHINE_ID.test(name) ? "" : name;
}

/** A label made of a division's id and a role (`arc-000000000000:lead`). */
const ROLE_LABEL = /^([a-z][a-z0-9-]*?)-([0-9a-f]{12}):([a-z][a-z-]*)$/i;

/** "Ops lead" for `arc-000000000000:lead`: the division's name, else its id's readable start, and the role. */
function roleName(text: string | null | undefined, divisionNames?: ReadonlyMap<string, string>): string {
  const m = ROLE_LABEL.exec(text?.trim() ?? "");
  if (!m) return "";
  const known = shownName(divisionNames?.get(`${m[1]}-${m[2]}`));
  const start = m[1].replace(/-/g, " ");
  const division = known || start.charAt(0).toUpperCase() + start.slice(1);
  return `${division} ${m[3].replace(/-/g, " ")}`;
}

/** The divisions' names by id, as the sessions carry them, for `nameOf`. */
export function divisionNamesOf(sessions: readonly Pick<OrgSession, "divisionId" | "divisionName">[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const session of sessions) {
    if (session.divisionId && session.divisionName) names.set(session.divisionId, session.divisionName);
  }
  return names;
}

/**
 * A session's name: its title, else a lead's label as its division and role ("Ops lead"), else a label that is not
 * machine-made, else its description, else the first line of its first message, else its agent's chat ("record-keeper
 * chat"). A tree session always has an agent, so it is never "Unnamed chat" (operator, 2026-11-25); the live arc
 * app's `nameOf` gives the same answers (the parity test).
 */
export function nameOf(
  session: Pick<OrgSession, "title" | "label" | "description" | "firstLine" | "agentId">,
  divisionNames?: ReadonlyMap<string, string>,
): string {
  const title = shownName(session.title);
  if (title) return title;
  const role = roleName(session.label, divisionNames);
  if (role) return role;
  for (const text of [session.label, session.description, session.firstLine]) {
    const name = shownName(text);
    if (name) return name;
  }
  const agent = shownName(session.agentId);
  return agent ? `${agent} chat` : "Unnamed chat";
}

/** The name of a chat the tree does not hold, from an item's own label: a lead's as its role, never a key. */
function labelName(label: string | null | undefined, divisionNames?: ReadonlyMap<string, string>): string {
  return roleName(label, divisionNames) || shownName(label) || "Unnamed chat";
}

export function stateOf(session: OrgSession): OrgState {
  if (session.state === "running" && !session.halted) return "running";
  if (session.state && FAILED_RUNS.has(session.state)) return "failed";
  if (session.state === "paused") return "waiting";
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
  const names = divisionNamesOf(sessions);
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
      name: nameOf(session, names),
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

/** One question the person is asked, as a card shows it: drawn from an `arc.needs` item, with nothing decided here. */
export type OrgNeed = {
  /** The operator request's id: stable across reads, and what an answer goes to. */
  id: string;
  sessionKey: string;
  who: string;
  division: string | null;
  /** The question's short line. */
  headline: string;
  /** The whole question when the headline cut it, else empty. */
  note: string;
  /** The asker's own words: its recommendation and what happens with no answer. */
  context: string | null;
  urgency: OrgNeedUrgency;
  /** One-line reason why an Urgent question needs the person now (D7, N-08). */
  reason: string | null;
  options: string[];
  /** The asker's recommended answer, shown first and highlighted; null when it gave none. */
  recommendation: string | null;
  /** When the person last pressed "Explain more" (ms), until the asker changes the question; null when not. */
  explainRequestedAt: number | null;
  since: number;
  /** When it expires unanswered (ms), or null. */
  deadline: number | null;
};

const filled = (text: string | null | undefined): boolean => typeof text === "string" && text.trim() !== "";

/** One `arc.needs` item as a card. The asking chat's name comes from the tree when it is in the read, else from the item. */
export function needOf(item: OrgNeedItem, session: OrgSession | undefined, names?: ReadonlyMap<string, string>): OrgNeed {
  const question = item.question.trim();
  const headline = rowHeadline(null, question);
  return {
    id: item.id,
    sessionKey: item.sessionKey,
    who: session ? nameOf(session, names) : labelName(item.label, names),
    division: item.divisionName ?? session?.divisionName ?? null,
    headline,
    note: question.replace(/\s+/g, " ") === headline ? "" : question,
    context: filled(item.context) ? item.context.trim() : null,
    urgency: item.urgency,
    reason: filled(item.reason) ? item.reason.trim() : null,
    options: item.options,
    recommendation: item.recommendation,
    explainRequestedAt: item.explainRequestedAt,
    since: item.since,
    deadline: item.deadline,
  };
}

const sessionsByKey = (sessions: readonly OrgSession[]): Map<string, OrgSession> => new Map(sessions.map((session) => [session.key, session] as const));

/** What the person is asked, oldest first: every item `arc.needs` answered, and nothing from the journal. */
export function needsOf(snapshot: Pick<OrgSnapshot, "sessions" | "needs">): OrgNeed[] {
  const byKey = sessionsByKey(snapshot.sessions);
  const names = divisionNamesOf(snapshot.sessions);
  return snapshot.needs.map((item) => needOf(item, byKey.get(item.sessionKey), names)).sort((a, b) => a.since - b.since);
}

/** A run that was stopped for good, or halted by a manager: it will not write again, so nobody can close what it left waiting. */
const ENDED_RUNS: ReadonlySet<string> = new Set(["killed", "timeout"]);
export const hasEnded = (session: Pick<OrgSession, "state" | "halted">): boolean => session.halted || (session.state !== null && ENDED_RUNS.has(session.state));

/**
 * A waiting journal entry is work status, never a question: the journal records no addressee, so it is an agent's
 * own note, a block, or a question to someone else. Questions for the person come only from the operator inbox
 * (`needsOf`). An entry with no task id, or from a session that has ended, is left out: nobody can close it.
 */
function isLeftOut(item: OrgWaitingItem, session: OrgSession | undefined): boolean {
  return !filled(item.taskId) || (session !== undefined && hasEnded(session));
}

/** A waiting entry: listed, with no way to answer it. */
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

/** Every waiting journal entry that is not left out, newest first. */
export function waitingOnOthersOf(snapshot: Pick<OrgSnapshot, "sessions" | "waiting">): OrgWaitingRow[] {
  const byKey = sessionsByKey(snapshot.sessions);
  const names = divisionNamesOf(snapshot.sessions);
  return snapshot.waiting
    .map((item) => ({ item, session: byKey.get(item.sessionKey) }))
    .filter(({ item, session }) => !isLeftOut(item, session))
    .map(({ item, session }): OrgWaitingRow => ({
      id: `${item.sessionKey}|${item.taskId}`,
      sessionKey: item.sessionKey,
      who: session ? nameOf(session, names) : labelName(item.label, names),
      division: item.divisionName,
      headline: rowHeadline(item.headline, item.note),
      urgency: item.urgency,
      block: item.status === "blocked",
      since: item.since,
    }))
    .sort((a, b) => b.since - a.since);
}

/**
 * The order the recent list takes (Frank, 25 Nov 2026: "the running should always be first, followed by waiting, and
 * then idle"), the ended ones after: the live arc app's `STANDINGS` and `standingOf` (the parity test).
 */
export const STANDINGS = ["running", "waiting", "idle", "finished", "stopped", "failed"] as const;
export type OrgStanding = (typeof STANDINGS)[number];

/** A run that ended badly (`error` is a harness's own word for it). */
const BAD_RUNS: ReadonlySet<string> = new Set(["failed", "error", "timeout"]);
/** A latest entry that ends the chat's work, and the standing it gives. */
const ENDED_ENTRIES: Readonly<Record<string, OrgStanding>> = { completed: "finished", stopped: "stopped", failed: "failed" };

/**
 * How a chat stands for the order: running; else stopped by a manager's halt or a kill; else failed when its run
 * ended badly; else waiting (its latest entry waits or is blocked, or `waiting` holds it: a question or a task waits on
 * it); else finished, stopped or failed by its latest entry (unless a run is queued); else idle.
 */
export function standingOf(session: OrgSession, waiting?: ReadonlySet<string>): OrgStanding {
  if (session.state === "running" && !session.halted) return "running";
  if (session.halted || session.state === "killed") return "stopped";
  if (session.state && BAD_RUNS.has(session.state)) return "failed";
  const status = session.latestEntry?.status ?? "";
  if (WAITING_STATUSES.has(status) || waiting?.has(session.key)) return "waiting";
  const ended = Object.hasOwn(ENDED_ENTRIES, status) ? ENDED_ENTRIES[status] : null;
  return ended && session.state !== "queued" ? ended : "idle";
}

/** The chats something waits on: the ones that asked the person a question, and the ones whose task waits. */
export function waitingKeysOf(snapshot: Pick<OrgSnapshot, "needs" | "waiting">): Set<string> {
  return new Set([...snapshot.needs, ...snapshot.waiting].map((item) => item.sessionKey));
}

/**
 * The jump list inside an arc, from the tree: the chats that have spoken, the running first, then the waiting, the
 * idle and the ended (`standingOf`), each the latest active first, and the first `limit` of them.
 */
export function recentFromTree(sessions: readonly OrgSession[], limit: number, waiting?: ReadonlySet<string>): OrgRecent[] {
  const names = divisionNamesOf(sessions);
  const rank = (session: OrgSession) => STANDINGS.indexOf(standingOf(session, waiting));
  return sessions
    .filter((session) => activeAt(session) > 0)
    .sort((a, b) => rank(a) - rank(b) || activeAt(b) - activeAt(a))
    .slice(0, limit)
    .map((session) => ({
      key: session.key,
      agentId: session.agentId,
      title: nameOf(session, names),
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

/** What the footer counts from the two lists, and whether a read cut each ("200+"). */
export type OrgListCounts = { needs: number; needsMore: boolean; others: number; othersMore: boolean };

/**
 * The footer: "9 running · 1 needs you · 12 waiting · 1 failed", leaving out what is zero. Running and failed count
 * the chats in the tree; the other two are the lists on screen, so the footer says what the person can see.
 */
export function summaryLine(sessions: readonly OrgSession[], counts: OrgListCounts): string {
  const totals = totalsOf(sessions);
  const { needs, others } = counts;
  return [
    totals.running > 0 ? `${totals.running} running` : "",
    needs > 0 ? `${needs}${counts.needsMore ? "+" : ""} ${needs === 1 && !counts.needsMore ? "needs" : "need"} you` : "",
    others > 0 ? `${others}${counts.othersMore ? "+" : ""} waiting` : "",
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

/** The agents and questions that match: names, roles, divisions and the line each shows. */
export function searchSnapshot(snapshot: Pick<OrgSnapshot, "sessions" | "needs">, query: string): OrgSearchResult {
  const agents = flatten(buildTree(snapshot.sessions))
    .filter((node) =>
      matchesQuery([node.name, node.session.label, roleWord(node.session), node.session.divisionName, node.line].filter(Boolean).join(" "), query),
    )
    .slice(0, MAX_RESULTS);
  const needs = needsOf(snapshot)
    .filter((need) => matchesQuery([need.headline, need.note, need.context, need.who, need.division].filter(Boolean).join(" "), query))
    .slice(0, MAX_RESULTS);
  return { agents, needs };
}
