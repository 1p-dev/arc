import { rowHeadline } from "./org-headline";
import type { OrgJournalEntry, OrgSession, OrgSnapshot, OrgState } from "./org-types";

/**
 * What the pop-up shows, decided from one snapshot. Pure: no DOM, no clock of
 * its own (`now` is an argument), so tests run it directly.
 */

const FAILED_RUNS: ReadonlySet<string> = new Set(["failed", "killed", "timeout"]);
const WAITING_STATUSES: ReadonlySet<string> = new Set(["waiting", "blocked"]);
const ENDS_WORK: ReadonlySet<string> = new Set(["completed", "stopped", "failed"]);

/**
 * A machine-made name: an agent key (`agent:...`), or text carrying a generated id, a run of 8 or more hex digits
 * between separators with at least one letter among them (`ops-abcdef012345`), so a date such as `deploy-20261125`
 * still names its chat. Nothing shown to the operator carries raw ids. The live arc app's `model.js` holds the same
 * rule (the parity test).
 */
const MACHINE_ID = /(^|[-_:./])(?=[0-9]*[a-f])[0-9a-f]{8,}(?=$|[-_:./])/i;

/** A word that looks like a commit hash, generated id, or repo#PR ref (matches `arc-live/model.js`). */
const ID_WORD = /(^|[^0-9a-z])(?=[0-9]*[a-f])(?=[a-f]*[0-9])[0-9a-f]{7,}(?![0-9a-z])|[\w.-]+\/[\w.-]+#\d+/i;

/** Text that can name a chat: trimmed, and empty when it is blank or machine-made. */
function shownName(text: string | null | undefined): string {
  const name = text?.trim() ?? "";
  return /^agent:/.test(name) || MACHINE_ID.test(name) ? "" : name;
}

/** A label made of a division's id and a role (`ops-abcdef012345:lead`). */
const ROLE_LABEL = /^([a-z][a-z0-9-]*?)-([0-9a-f]{12}):([a-z][a-z-]*)$/i;

/** "Ops lead" for `ops-abcdef012345:lead`: the division's name, else its id's readable start, and the role. */
function roleName(text: string | null | undefined, divisionNames?: ReadonlyMap<string, string>): string {
  const m = ROLE_LABEL.exec(text?.trim() ?? "");
  if (!m) return "";
  const known = shownName(divisionNames?.get(`${m[1]}-${m[2]}`));
  const start = m[1].replace(/-/g, " ");
  const division = known || start.charAt(0).toUpperCase() + start.slice(1);
  return `${division} ${m[3].replace(/-/g, " ")}`;
}

/** The divisions' names by id, as the sessions carry them, for `nameOf`. */
export function divisionNamesOf(
  sessions: readonly Pick<OrgSession, "divisionId" | "divisionName">[],
  divisions?: readonly { id: string; name: string }[],
): Map<string, string> {
  const names = new Map<string, string>();
  for (const div of divisions ?? []) {
    if (div.id && div.name) names.set(div.id, div.name);
  }
  for (const session of sessions) {
    if (session.divisionId && session.divisionName) names.set(session.divisionId, session.divisionName);
  }
  return names;
}

/**
 * A session's name: its title, else a lead's label as its division and role ("Ops lead"), else a label that is not
 * machine-made, else its description, else the first line of its first message, else its agent's chat.
 * Parity-checked against `arc-live/model.js`.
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

export function activeAt(session: OrgSession): number {
  const stamp = Date.parse(session.lastActiveAt ?? "");
  const latest = session.latestEntry?.at ?? 0;
  return Math.max(Number.isFinite(stamp) ? stamp : 0, latest);
}

/** A plain human headline, or "" when blank or carrying raw ids (`arc-live/model.js` `plainHeadline`). */
export function plainHeadline(text: string | null | undefined): string {
  const said = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  return said && !ID_WORD.test(said) && shownName(said) ? said : "";
}

/** Each chat's newest runtime start row (`arc-live/model.js` `runStartsOf`). */
export function runStartsOf(entries: readonly OrgJournalEntry[]): Map<string, number> {
  const started = new Map<string, number>();
  for (const e of entries) {
    if (e.runtime && e.status === "active" && e.sessionKey && typeof e.at === "number" && !started.has(e.sessionKey)) {
      started.set(e.sessionKey, e.at);
    }
  }
  return started;
}

/** Whether a session is actively working (`arc-live/model.js` `isAtWork`, plus paused runs). */
export function isAtWork(session: OrgSession, starts?: ReadonlyMap<string, number>): boolean {
  if (session.halted) return false;
  if (session.state === "paused") return true;
  if (session.state !== "running") return false;
  if (!starts) return true;
  const latest = session.latestEntry;
  if (!latest || !ENDS_WORK.has(latest.status)) return true;
  return (starts.get(session.key) ?? 0) > (latest.at ?? 0);
}

/** Waiting or silent thresholds for flagging a working chat amber. */
export const WAITING_STUCK_MS = 15 * 60_000;
export const SILENT_STUCK_MS = 25 * 60_000;

export function stuckStateOf(session: OrgSession, now: number): { stuck: boolean; label: string | null } {
  if (session.state === "paused") {
    return { stuck: true, label: "Paused" };
  }
  const latest = session.latestEntry;
  if (latest?.status === "blocked") {
    return { stuck: true, label: "Blocked" };
  }
  if (latest?.status === "waiting" && now - latest.at >= WAITING_STUCK_MS) {
    return { stuck: true, label: "Waiting" };
  }
  const lastActive = Date.parse(session.lastActiveAt ?? "");
  if (Number.isFinite(lastActive) && now - lastActive >= SILENT_STUCK_MS) {
    return { stuck: true, label: "Stuck" };
  }
  return { stuck: false, label: null };
}

export type OrgWorkingItem = {
  key: string;
  agentId: string;
  name: string;
  statusLine: string;
  startedAt: number | null;
  elapsedMs: number;
  stuck: boolean;
  stuckLabel: string | null;
};

export type OrgWorkingGroup = {
  leadKey: string;
  leadAgentId: string;
  leadName: string;
  divisionName: string | null;
  items: OrgWorkingItem[];
  stuckCount: number;
};

export type OrgWorkingView = {
  groups: OrgWorkingGroup[];
  totalWorking: number;
  stuckCount: number;
};

function isLeadSession(session: OrgSession): boolean {
  return session.role === "manager" || session.role === "main" || session.leads.length > 0;
}

/** Walk up `parentKey` to find the lead this working chat belongs under. */
function findLeadFor(session: OrgSession, byKey: ReadonlyMap<string, OrgSession>): OrgSession {
  const seen = new Set<string>([session.key]);
  let cursor = session.parentKey ? byKey.get(session.parentKey) : undefined;
  const fallback = cursor;
  while (cursor && !seen.has(cursor.key)) {
    seen.add(cursor.key);
    if (isLeadSession(cursor)) return cursor;
    cursor = cursor.parentKey ? byKey.get(cursor.parentKey) : undefined;
  }
  return fallback ?? session;
}

/**
 * Every running chat and helper, grouped under its lead, with its one-line status,
 * how long it has been running, and an amber flag when stuck or waiting too long.
 */
export function workingGroupsOf(
  snapshot: Pick<OrgSnapshot, "sessions" | "divisions" | "entries">,
  now: number,
): OrgWorkingView {
  const names = divisionNamesOf(snapshot.sessions, snapshot.divisions);
  const byKey = new Map(snapshot.sessions.map((session) => [session.key, session] as const));
  const starts = runStartsOf(snapshot.entries ?? []);
  const latestHeadlines = new Map<string, { said: string; at: number }>();
  for (const e of snapshot.entries ?? []) {
    if (e.runtime) continue;
    const said = plainHeadline(e.headline);
    if (said && !latestHeadlines.has(e.sessionKey)) {
      latestHeadlines.set(e.sessionKey, { said, at: e.at });
    }
  }

  const groupMap = new Map<string, OrgWorkingGroup>();
  const groupOrder: string[] = [];
  let totalWorking = 0;
  let totalStuck = 0;

  for (const s of snapshot.sessions) {
    if (!isAtWork(s, starts)) continue;
    totalWorking += 1;
    const start = starts.get(s.key) ?? s.latestEntry?.at ?? (activeAt(s) || null);
    const elapsedMs = start ? Math.max(0, now - start) : 0;
    const { stuck, label: stuckLabel } = stuckStateOf(s, now);
    if (stuck) totalStuck += 1;
    const headline = latestHeadlines.get(s.key);
    const statusLine =
      plainHeadline(s.statusLine) ||
      (headline && (!start || headline.at >= start) ? headline.said : "") ||
      (s.latestEntry ? plainHeadline(rowHeadline(s.latestEntry.headline, s.latestEntry.note)) : "") ||
      (stuckLabel ?? "Working");

    const lead = findLeadFor(s, byKey);
    let group = groupMap.get(lead.key);
    if (!group) {
      group = {
        leadKey: lead.key,
        leadAgentId: lead.agentId,
        leadName: nameOf(lead, names),
        divisionName: lead.divisionName ?? s.divisionName ?? null,
        items: [],
        stuckCount: 0,
      };
      groupMap.set(lead.key, group);
      groupOrder.push(lead.key);
    }
    if (stuck) group.stuckCount += 1;
    group.items.push({
      key: s.key,
      agentId: s.agentId,
      name: nameOf(s, names),
      statusLine,
      startedAt: start,
      elapsedMs,
      stuck,
      stuckLabel,
    });
  }

  const groups = groupOrder.map((key) => {
    const g = groupMap.get(key)!;
    g.items.sort((a, b) => Number(b.stuck) - Number(a.stuck) || (b.startedAt ?? 0) - (a.startedAt ?? 0));
    return g;
  });

  return { groups, totalWorking, stuckCount: totalStuck };
}

export type OrgFinishedItem = {
  key: string;
  sessionKey: string;
  title: string;
  who: string;
  division: string | null;
  milestone: boolean;
  at: number;
};

/**
 * The last few significant pieces of completed work from the journal's completed
 * tasks and milestones, matching Live arc's Activity feed (`activity-model.js`).
 */
export function justFinishedOf(
  snapshot: Pick<OrgSnapshot, "sessions" | "divisions" | "entries">,
  limit = 3,
): OrgFinishedItem[] {
  const names = divisionNamesOf(snapshot.sessions, snapshot.divisions);
  const byKey = new Map(snapshot.sessions.map((session) => [session.key, session] as const));
  const sortedEntries = [...(snapshot.entries ?? [])].sort((a, b) => b.at - a.at || b.id - a.id);
  const seen = new Set<string>();
  const out: OrgFinishedItem[] = [];

  for (const e of sortedEntries) {
    if (out.length >= limit) break;
    if (e.runtime || e.status !== "completed" || e.scale === "step") continue;
    const isMilestone = e.scale === "milestone" || e.scale === "goal";
    const dedupKey = e.taskId?.trim() || (isMilestone ? `m:${e.id}` : `entry:${e.id}`);
    if (seen.has(dedupKey)) continue;
    const title = plainHeadline(e.headline) || plainHeadline(rowHeadline(null, e.note));
    if (!title) continue;
    seen.add(dedupKey);
    const session = byKey.get(e.sessionKey);
    const who = session ? nameOf(session, names) : labelName(e.who, names);
    const divId = session?.divisionId ?? e.divisions?.[0] ?? null;
    const division = (divId ? names.get(divId) : null) ?? session?.divisionName ?? null;
    out.push({
      key: dedupKey,
      sessionKey: e.sessionKey,
      title,
      who,
      division,
      milestone: isMilestone,
      at: e.at,
    });
  }

  return out;
}

/** Quick counts for the trigger icon beside the helpers strip. */
export function workingSummaryOf(
  snapshot: Pick<OrgSnapshot, "sessions" | "divisions" | "entries"> | null,
  now: number,
): { working: number; stuck: number } {
  if (!snapshot) return { working: 0, stuck: 0 };
  const view = workingGroupsOf(snapshot, now);
  return { working: view.totalWorking, stuck: view.stuckCount };
}
