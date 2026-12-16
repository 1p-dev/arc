/**
 * What `arc.tree` and `journal.query` answer, as the organisation pop-up reads
 * them (`runtime/src/arc-live/`, `runtime/src/journal/rpc.ts`).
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

export type OrgJournalWait = {
  kind: string;
  ref: string;
};

/** One journal entry as `journal.query` answers it (`runtime/src/journal/rpc.ts`). */
export type OrgJournalEntry = {
  id: number;
  at: number;
  who: string;
  sessionKey: string;
  managerKey: string | null;
  rootKey: string;
  kind: string;
  scale: string;
  urgency: OrgUrgency;
  status: string;
  taskId: string | null;
  note: string;
  headline?: string | null;
  waitsOn?: OrgJournalWait | null;
  role: string | null;
  divisions: string[];
  currentStatus: string | null;
  runtime: boolean;
};

export type OrgDivision = {
  id: string;
  name: string;
  leadKey?: string | null;
};

export type OrgTreeRead = {
  rootKey: string;
  sessions: OrgSession[];
  divisions: OrgDivision[];
  truncated: boolean;
};

export type OrgState = "running" | "waiting" | "failed" | "idle";

/** Everything the pop-up shows at one moment. A snapshot is replaced whole, never patched in place. */
export type OrgSnapshot = {
  rootKey: string;
  /** True when the chat's tree has divisions, which is what makes it an arc. */
  inArc: boolean;
  sessions: OrgSession[];
  divisions: OrgDivision[];
  /** Recent journal entries from `journal.query` (`scope: "tree", history: true, runtime: true`). */
  entries: OrgJournalEntry[];
  truncated: boolean;
  /** When it was read (ms). */
  at: number;
};
