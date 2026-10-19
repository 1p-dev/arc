import type { AgentExecutionKind } from "../canon/agent-execution-kind.js";

export type GatewayAgentIdentity = {
  name?: string;
  theme?: string;
  emoji?: string;
  avatar?: string;
  avatarUrl?: string;
};

export type GatewayAgentRow = {
  id: string;
  name?: string;
  identity?: GatewayAgentIdentity;
  /**
   * How this agent's turns are executed. Absent means the entry declares a kind
   * this build does not recognise, which a reader must NOT treat as local.
   * Vocabulary owned by `canon/agent-execution-kind.ts`; the UI copy in
   * `ui/src/monitors/agents.ts` is pinned by
   * `canon/agent-execution-kind.ui-parity.test.ts`.
   */
  executionKind?: AgentExecutionKind;
};

export type SessionsListResultBase<TDefaults, TRow> = {
  ts: number;
  path: string;
  /** Total sessions matching the filter (before skip/limit). */
  total: number;
  /** Sessions in this page (after skip + limit). */
  count: number;
  defaults: TDefaults;
  sessions: TRow[];
  /** Present when more sessions match: pass it back as `cursor` for the next page. */
  nextCursor?: string;
};

export type SessionsPatchResultBase<TEntry> = {
  ok: true;
  path: string;
  key: string;
  entry: TEntry;
};
