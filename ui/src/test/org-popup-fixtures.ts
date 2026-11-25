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
    urgency: "normal",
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
