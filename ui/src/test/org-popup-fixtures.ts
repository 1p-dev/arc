import type { OrgSession, OrgSnapshot, OrgWaitingItem } from "@/components/org-popup/org-types";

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
    note: "Compaction cache reuse is green and checked. Merge #178?",
    since: NOW - 4 * 60_000,
    headline: "Waits on Sam: merge #178",
    options: ["Merge", "Hold"],
    recommendation: "Merge",
    default: "Hold",
    defaultBy: new Date(NOW + 3_600_000).toISOString(),
    ...over,
  };
}

/** What a manager writes to ask the person something that is hard to undo: the one shape that is a question for them. */
export function ask(over: Partial<OrgWaitingItem> = {}): OrgWaitingItem {
  return waiting({ urgency: "major", ...over });
}

/** A waiting entry that asks nothing: an agent's own note, with none of the question fields. */
export function plain(over: Partial<OrgWaitingItem> = {}): OrgWaitingItem {
  return waiting({ options: undefined, recommendation: undefined, default: undefined, defaultBy: undefined, ...over });
}

export function snapshot(over: Partial<OrgSnapshot> = {}): OrgSnapshot {
  return {
    rootKey: MAI,
    inArc: true,
    sessions: SESSIONS,
    waiting: [ask()],
    recent: [],
    truncated: false,
    waitingTruncated: false,
    at: NOW,
    ...over,
  };
}
