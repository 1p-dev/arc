import type { OrgJournalEntry, OrgSession, OrgSnapshot } from "@/components/org-popup/org-types";

export const NOW = Date.parse("2026-12-15T13:30:00Z");
export const MIN = 60_000;
export const MAI = "agent:main:chat:mai";
export const LUMI = "agent:arc-ui-manager:subagent:lead-ui";
export const WREN = "agent:arc-runtime-manager:subagent:lead-runtime";
export const MOSS = "agent:ops-manager:subagent:lead-ops";
export const ADA = "agent:coder:subagent:ada";
export const HAWK = "agent:reviewer:subagent:hawk";
export const CODEX = "agent:codex:acp:roll";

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
    pauseReason: null,
    halted: false,
    role: null,
    divisionId: "arc-ui",
    divisionName: "Arc UI",
    leads: [],
    statusLine: null,
    lastActiveAt: new Date(NOW - 2 * MIN).toISOString(),
    latestEntry: null,
    ...over,
  };
}

export function journalEntry(over: Partial<OrgJournalEntry> = {}): OrgJournalEntry {
  return {
    id: 1,
    at: NOW - 10 * MIN,
    who: "Ada",
    sessionKey: ADA,
    managerKey: LUMI,
    rootKey: MAI,
    kind: "status",
    scale: "task",
    urgency: "routine",
    status: "active",
    taskId: null,
    note: "Working on task.",
    headline: null,
    waitsOn: null,
    role: "worker",
    divisions: ["arc-ui"],
    currentStatus: null,
    runtime: false,
    ...over,
  };
}

export const DIVISIONS = [
  { id: "arc-ui", name: "Arc UI", leadKey: LUMI },
  { id: "arc-runtime", name: "Arc Runtime", leadKey: WREN },
  { id: "ops", name: "Ops", leadKey: MOSS },
];

export const SESSIONS: OrgSession[] = [
  session(MAI, { title: "ARC 1p", role: "main", divisionId: null, divisionName: null, state: "done" }),
  session(LUMI, {
    parentKey: MAI,
    depth: 1,
    agentId: "arc-ui-manager",
    title: "Arc UI lead",
    role: "manager",
    divisionId: "arc-ui",
    divisionName: "Arc UI",
    leads: ["arc-ui"],
    state: "done",
  }),
  session(WREN, {
    parentKey: MAI,
    depth: 1,
    agentId: "arc-runtime-manager",
    title: "Arc Runtime lead",
    role: "manager",
    divisionId: "arc-runtime",
    divisionName: "Arc Runtime",
    leads: ["arc-runtime"],
    state: "done",
  }),
  session(ADA, {
    parentKey: LUMI,
    depth: 2,
    agentId: "coder",
    title: "Inbox reply bar",
    role: "worker",
    divisionId: "arc-ui",
    divisionName: "Arc UI",
    state: "running",
    statusLine: "Wiring quick reply buttons into thread",
    lastActiveAt: new Date(NOW - 2 * MIN).toISOString(),
  }),
  session(HAWK, {
    parentKey: WREN,
    depth: 2,
    agentId: "reviewer",
    title: "Session compaction checks",
    role: "worker",
    divisionId: "arc-runtime",
    divisionName: "Arc Runtime",
    state: "running",
    statusLine: "Waiting on test runner lock",
    lastActiveAt: new Date(NOW - 26 * MIN).toISOString(),
    latestEntry: {
      id: 42,
      at: NOW - 34 * MIN,
      kind: "status",
      status: "waiting",
      taskId: "compaction-checks",
      headline: "Waiting on test runner lock",
      note: "Waiting for runner slot.",
    },
  }),
];

export const ENTRIES: OrgJournalEntry[] = [
  journalEntry({ id: 105, at: NOW - 8 * MIN, sessionKey: ADA, status: "active", runtime: true, note: "Run started." }),
  journalEntry({ id: 104, at: NOW - 42 * MIN, sessionKey: HAWK, status: "active", runtime: true, note: "Run started." }),
  journalEntry({
    id: 103,
    at: NOW - 14 * MIN,
    sessionKey: ADA,
    managerKey: LUMI,
    status: "completed",
    scale: "task",
    taskId: "sidebar-helpers",
    headline: "Sidebar shows four helpers before More",
    divisions: ["arc-ui"],
  }),
  journalEntry({
    id: 102,
    at: NOW - 38 * MIN,
    sessionKey: ADA,
    managerKey: LUMI,
    status: "completed",
    scale: "task",
    taskId: "activity-feed",
    headline: "Activity feed grouped by day",
    divisions: ["arc-ui"],
  }),
  journalEntry({
    id: 101,
    at: NOW - 68 * MIN,
    sessionKey: WREN,
    managerKey: MAI,
    role: "manager",
    status: "completed",
    scale: "milestone",
    taskId: "unified-inbox",
    headline: "Unified inbox ready for review",
    divisions: ["arc-runtime"],
  }),
];

export function snapshot(over: Partial<OrgSnapshot> = {}): OrgSnapshot {
  return {
    rootKey: MAI,
    inArc: true,
    sessions: SESSIONS,
    divisions: DIVISIONS,
    entries: ENTRIES,
    truncated: false,
    at: NOW,
    ...over,
  };
}
