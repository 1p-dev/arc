/**
 * What `arc.tree`, `arc.waiting` and `arc.needs` answer, as the org pop-up
 * reads them (`runtime/src/arc-live/`). The journal's `headline` is optional
 * here, since an older row carries none.
 */

export type OrgLatestEntry = {
  id: number;
  at: number;
  kind: string;
  status: string;
  taskId: string | null;
  note: string;
  headline?: string | null;
};

export type OrgSession = {
  key: string;
  parentKey: string | null;
  depth: number;
  agentId: string;
  label: string | null;
  title: string | null;
  /** What the chat is for, in one sentence, from the agent that spawned it; null when nobody described it. */
  description: string | null;
  /** The first line of its first message, trimmed and capped by the server; null before it spoke. */
  firstLine: string | null;
  /** The run's state (`running`, `paused`, `done`, `failed`, `killed`, `timeout`); null before it ran. */
  state: string | null;
  pauseReason?: "disk" | "operator" | null;
  halted: boolean;
  role: string | null;
  divisionId: string | null;
  divisionName: string | null;
  leads: string[];
  statusLine: string | null;
  lastActiveAt: string | null;
  latestEntry: OrgLatestEntry | null;
};

export type OrgUrgency = "routine" | "notable" | "major" | "emergency";

export type OrgWaitingItem = {
  id: number;
  taskId: string | null;
  sessionKey: string;
  label: string | null;
  divisionId: string | null;
  divisionName: string | null;
  status: string;
  kind: string;
  scale: string;
  urgency: OrgUrgency;
  note: string;
  since: number;
  headline?: string | null;
};

/** The most `arc.waiting` answers. The pop-up asks for all of it: the entries are filtered here, so a note must not sit past the cut behind newer ones. */
export const WAITING_LIMIT = 200;

export type OrgNeedUrgency = "urgent" | "normal" | "low";

/**
 * A question an agent asked the person through the operator inbox (`operator.ask`), as `arc.needs` lists it: the
 * same requests the bell holds. The server owns what counts as one; the journal's waiting entries are never questions.
 */
export type OrgNeedItem = {
  /** The operator request's id: what an answer goes to. */
  id: string;
  /** The chat that asked. */
  sessionKey: string;
  label: string | null;
  divisionId: string | null;
  divisionName: string | null;
  question: string;
  /** The asker's own words: its recommendation and what happens with no answer. */
  context: string | null;
  /** The choices, as the asker wrote them; empty when it offered none. */
  options: string[];
  /** The asker's recommended answer: one option's exact text, or a short line of its own; null when it gave none. */
  recommendation: string | null;
  /** When the person last pressed "Explain more" on it (ms), since the asker last changed it; null when they have not. */
  explainRequestedAt: number | null;
  urgency: OrgNeedUrgency;
  /** One-line reason why an Urgent question needs the person now (D7, N-08). */
  reason: string | null;
  since: number;
  /** When it expires unanswered (ms), or null. */
  deadline: number | null;
};

/** The most `arc.needs` answers. Open questions are few, so this is a ceiling the read says it hit (`needsTruncated`). */
export const NEEDS_LIMIT = 200;

export type OrgTreeRead = {
  rootKey: string;
  sessions: OrgSession[];
  divisions: { id: string; name: string }[];
  truncated: boolean;
};

/** A chat in the recent list: from the tree inside an arc, from the session index outside one. */
export type OrgRecent = {
  key: string;
  agentId: string;
  title: string;
  sub: string;
  state: OrgState;
  at: number;
};

export type OrgState = "running" | "waiting" | "failed" | "idle";

/** Everything the pop-up shows at one moment. A snapshot is replaced whole, never patched in place. */
export type OrgSnapshot = {
  rootKey: string;
  /** True when the chat's tree has divisions, which is what makes it an arc. */
  inArc: boolean;
  sessions: OrgSession[];
  /** What the person is asked, from `arc.needs`: the only source of Needs you. */
  needs: OrgNeedItem[];
  /** The needs read stopped at its limit. */
  needsTruncated: boolean;
  /** What waits in the journal: work status, listed under Waiting on others. */
  waiting: OrgWaitingItem[];
  recent: OrgRecent[];
  truncated: boolean;
  /** The waiting read stopped at its limit, so the waiting list is a part of what waits. */
  waitingTruncated: boolean;
  /** When it was read (ms). */
  at: number;
};
