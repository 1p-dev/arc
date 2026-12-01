import type { OrgNeedItem, OrgSession, OrgSnapshot, OrgWaitingItem } from "@/components/org-popup/org-types";

export const NOW = Date.parse("2026-11-23T21:00:00Z");
export const MAI = "agent:main:chat:mai";
export const ARCM = "agent:manager:chat:arc";
export const UIM = "agent:manager:chat:ui";
export const ADA = "agent:coder:subagent:ada";

export function session(key: string, over: Partial<OrgSession> = {}): OrgSession {
  return {
    key,
    parentKey: null,
    depth: 0,
    agentId: "main",
    label: key.split(":").pop() ?? key,
    title: null,
    description: null,
    firstLine: null,
    state: "done",
    halted: false,
    role: null,
    divisionId: "mgmt",
    divisionName: "Management",
    leads: [],
    statusLine: null,
    lastActiveAt: new Date(NOW - 60_000).toISOString(),
    latestEntry: null,
    ...over,
  };
}

/** Mai above the arc manager above the UI manager above Ada: four levels, in an arc. */
export const SESSIONS: OrgSession[] = [
  session(MAI, { title: "Mai", role: "main", state: "running", statusLine: "Briefing the UI manager" }),
  session(ARCM, { title: "Arc manager", role: "manager", parentKey: MAI, depth: 1, state: "running", statusLine: "Collecting what waits on Sam" }),
  session(UIM, { title: "UI manager", role: "manager", parentKey: ARCM, depth: 2, divisionId: "ui", divisionName: "Arc UI", statusLine: "Directing Ada" }),
  session(ADA, { title: "Ada", role: "worker", parentKey: UIM, depth: 3, divisionId: "ui", divisionName: "Arc UI", state: "failed", statusLine: "Lint failed" }),
];

/** Thirty helpers under Mai, helper n last heard from n minutes ago: the three oldest run, and helper 25 wrote half a minute ago. */
export const helper = (n: number) => `agent:coder:subagent:helper-${n}`;
export const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
export const RUNNING_HELPERS = [28, 29, 30];
export const CROWD: OrgSession[] = [
  session(MAI, { title: "Mai", role: "main", state: "running", statusLine: "Briefing the helpers" }),
  ...range(1, 30).map((n) =>
    session(helper(n), {
      agentId: "coder",
      title: `Helper ${n}`,
      role: "worker",
      parentKey: MAI,
      depth: 1,
      state: RUNNING_HELPERS.includes(n) ? "running" : "done",
      lastActiveAt: new Date(NOW - n * 60_000).toISOString(),
      latestEntry: n === 25 ? { id: 25, at: NOW - 30_000, kind: "status", status: "active", taskId: "notes", note: "Writing the launch notes." } : null,
    }),
  ),
];
/** The order the helpers take: running first by latest activity, then helper 25, then the rest by latest activity. */
export const CROWD_ORDER = [28, 29, 30, 25, ...range(1, 24), 26, 27];

/** A journal entry that waits: work status. It is never a question, whatever it says or who wrote it. */
export function waiting(over: Partial<OrgWaitingItem> = {}): OrgWaitingItem {
  return {
    id: 1,
    taskId: "T-1",
    sessionKey: ARCM,
    label: "arc-manager",
    divisionId: "mgmt",
    divisionName: "Management",
    status: "waiting",
    kind: "status",
    scale: "task",
    urgency: "routine",
    note: "Compaction cache reuse is green and checked. Waiting for the runner.",
    since: NOW - 4 * 60_000,
    headline: "Waits on the runner",
    ...over,
  };
}

/** A question an agent asked the person through the operator inbox, as `arc.needs` lists it. */
export function need(over: Partial<OrgNeedItem> = {}): OrgNeedItem {
  return {
    id: "req-1",
    sessionKey: ARCM,
    label: "arc-manager",
    divisionId: "mgmt",
    divisionName: "Management",
    question: "Merge #178 into main?",
    context: "I recommend Merge: the tests pass on afl. With no answer by 22:00 I hold the release.",
    options: ["Merge", "Hold"],
    recommendation: null,
    explainRequestedAt: null,
    urgency: "normal",
    reason: null,
    since: NOW - 4 * 60_000,
    deadline: NOW + 3_600_000,
    ...over,
  };
}

export function snapshot(over: Partial<OrgSnapshot> = {}): OrgSnapshot {
  return {
    rootKey: MAI,
    inArc: true,
    sessions: SESSIONS,
    needs: [need()],
    needsTruncated: false,
    waiting: [],
    recent: [],
    truncated: false,
    waitingTruncated: false,
    at: NOW,
    ...over,
  };
}
