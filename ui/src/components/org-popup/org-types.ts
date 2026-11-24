/**
 * What `arc.tree` and `arc.waiting` answer, as the org pop-up reads them
 * (`runtime/src/arc-live/tree.ts`, `waiting.ts`). The runtime's fields that
 * orchestration adds (T-211471ed0c1c: `headline` and the answer options) are
 * optional here, since an older row carries none of them.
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
  /** The run's state (`running`, `done`, `failed`, `killed`, `timeout`); null before it ran. */
  state: string | null;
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
  /** One to five labels, each at most 40 characters. */
  options?: string[] | null;
  recommendation?: string | null;
  default?: string | null;
  /** ISO time the default applies, only with `default`. */
  defaultBy?: string | null;
};

/** The most `arc.waiting` answers. The pop-up asks for all of it: the entries are filtered here, so a question must not sit past the cut behind newer notes. */
export const WAITING_LIMIT = 200;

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
  waiting: OrgWaitingItem[];
  recent: OrgRecent[];
  truncated: boolean;
  /** The waiting read stopped at its limit, so the waiting list is a part of what waits. */
  waitingTruncated: boolean;
  /** When it was read (ms). */
  at: number;
};
