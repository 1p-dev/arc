import type { AgentExecutionKind } from "../canon/agent-execution-kind.js";

/**
 * How an agent looks. Its name is not here: it is the row's `name`. The name,
 * emoji and picture are the agent's contact card's; the theme is the
 * registration's.
 */
export type GatewayAgentIdentity = {
  theme?: string;
  /** The card's emoji. */
  emoji?: string;
  /** The card's picture, a bare `/__avatars__/shared/<key>?v=...` path this instance serves. */
  avatarUrl?: string;
};

export type GatewayAgentRow = {
  id: string;
  /** The agent's name, always present: its contact card's (`agents/agent-name.ts`). */
  name: string;
  /** The id of the agent's contact card (local or imported), which holds its name, emoji and picture. */
  contactId?: string;
  identity?: GatewayAgentIdentity;
  /**
   * How this agent's turns are executed. Absent means the entry declares a kind
   * this build does not recognise, which a reader must NOT treat as local.
   * Vocabulary owned by `canon/agent-execution-kind.ts`; the UI copy in
   * `ui/src/monitors/agents.ts` is pinned by
   * `canon/agent-execution-kind.ui-parity.test.ts`.
   */
  executionKind?: AgentExecutionKind;
  /**
   * A harness agent's harness and its settings, from its row of
   * `agent_harness` (`agents/agent-harness/store.ts`); absent for every other
   * agent. Its `executionKind` is then `acp`.
   */
  harness?: GatewayAgentHarness;
  /**
   * Plain notice for an agent whose stored harness this image no longer runs
   * (e.g. Gemini CLI, D-1215); absent for every other agent.
   */
  unavailableHarnessNotice?: string;
};

/** What the roster says of a harness agent's harness (plan `harness-agents`, part 2). */
export type GatewayAgentHarness = {
  id: string;
  /** The harness's name as the pages say it (`Claude Code`), from its definition; the id for one Arc does not define. */
  displayName: string;
  /** Where the UI serves the harness's mark from, from its definition; absent for a harness with none. */
  logo?: string;
  /**
   * The colour its picture is composed on (a six-digit hex), from its definition: the card draws the picture whole on
   * it, clear of its title. Absent for a harness whose picture is not composed from a mark.
   */
  avatarTint?: string;
  /** One of the two agents every installation has (`claude`, `codex`), which cannot be deleted. */
  seeded: boolean;
  machine: string | null;
  /**
   * Its home on this installation, absolute: where its sessions start, and
   * where a folder a start names must be (`agents/agent-harness/start-target.ts`).
   * Absent when `machine` names a computer paired through Sidekick: its
   * sessions there start in a folder of its own on that computer.
   */
  home?: string;
  /**
   * What it may change (`agents/agent-harness/scope.ts`): nothing (read-only), its folder, or anything (install
   * tools and change any file, with its harness's sandbox off). `reach` and `readOnly` are the same fact as stored.
   */
  mayChange: "nothing" | "folder" | "anything";
  reach: "folder" | "computer";
  readOnly: boolean;
  model: string | null;
  models: string[];
  mcpServers: string[];
  /** Its default reasoning effort, in its harness's own words, or null for its harness's own. */
  effort: string | null;
  /**
   * The routing profile its sessions take their models from (`agents/routing/profiles.ts`), or null for its harness's
   * built-in one (`builtInRoutingProfile`).
   */
  routingProfile: string | null;
  /** Its harness's built-in routing profile, which `routingProfile: null` reads as. */
  builtInRoutingProfile: string;
  /** Shared machine-seat lock held by each live session process, or null when unset. */
  seat?: {
    resource: string;
    seats: number;
    onFull: "queue" | "refuse";
    waitMinutes?: number;
  } | null;
  /**
   * True for a harness on the person's own sign-in on its computer (Antigravity CLI): Arc routes none of its models, so
   * it has no routing profile to show or choose (`readRoutingProfiles` lists none for it). Absent for every other.
   */
  ownSignIn?: true;
  /**
   * For a harness on its own sign-in: the folder under its computer account's home its CLI runs in, so its sign-in,
   * quota and conversations are that folder's. Absent for that account's own home.
   */
  signInHome?: string;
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
