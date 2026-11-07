/**
 * The selector seam of the hydrated context_search
 * (private-repo/1p/plans/hydrated-context-search/sections/02-the-budget.md).
 *
 * A judged candidate carries a probability and a size. The selector is one
 * pure decision: judged candidates, the budget, what the session already has,
 * and which groups the caller allows in, to a plan saying what to attach, what
 * to inline, what to point at and why. The tool renders the plan.
 *
 * The selector is replaceable: implementations register by name and the
 * configured name picks one (`resolveHydrateSelector`). This file holds the
 * types, the registry and the numbers; the default selector lives in
 * `select.ts`. Nothing here does I/O.
 */

import type { Candidate, CandidateKind } from "../context-search-candidates.js";

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

/**
 * The budget a result works to (Frank, 2026-11-07): an aim it tries to stay
 * well under, and a ceiling with a little tolerance so a whole item can finish
 * rather than be dropped a few bytes short.
 */
export const HYDRATE_BUDGET_DEFAULTS = {
  aimBytes: 50_000,
  ceilingBytes: 60_000,
  /** How far past the ceiling one item may run to come in whole. */
  toleranceBytes: 4_000,
  /** What the agent may ask for at most, whatever it says. */
  maxAimBytes: 200_000,
} as const;

/**
 * Soft shares of the aim, a lean when areas compete at similar probability,
 * never a wall (decision: one ranking across areas). Bytes for the inlined
 * kinds, a count for tools, rows for the pointer kinds.
 */
export const HYDRATE_SOFT_SHARES = {
  skillsBytes: 30_000,
  memoryBytes: 15_000,
  toolsAttached: 5,
  chatRows: 3,
  fileRows: 3,
  otherRows: 2,
} as const;

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------

/** The source groups the judge answers one at a time, and the selector merges. */
export const HYDRATE_GROUPS = ["skills", "tools", "memory", "text", "other"] as const;
export type HydrateGroup = (typeof HYDRATE_GROUPS)[number];

/** Which groups a result may attach or inline; the rest are pointers. */
export const ATTACHABLE_GROUPS = ["skills", "tools", "memory"] as const;
export type AttachableGroup = (typeof ATTACHABLE_GROUPS)[number];

export function groupOfKind(kind: CandidateKind): HydrateGroup {
  switch (kind) {
    case "skill":
      return "skills";
    case "tool":
    case "toolset":
      return "tools";
    case "memory":
    case "note":
    case "file":
    case "commit":
      return "memory";
    case "chat":
    case "job":
    case "task":
      return "text";
    default:
      return "other";
  }
}

// ---------------------------------------------------------------------------
// Candidates as the selector sees them
// ---------------------------------------------------------------------------

export type JudgedCandidate = {
  candidate: Candidate;
  /** The judge's probability that the agent needs this in hand. */
  probability: number;
  /** The size inlining or attaching it would cost, in bytes; 0 when unknown. */
  sizeBytes: number;
  group: HydrateGroup;
};

/** What this session's record says is already in the model's window. */
export type AlreadyHave = {
  skills: ReadonlySet<string>;
  tools: ReadonlySet<string>;
  /** Note keys: `fileKey` or id, each with the content hash it had. */
  notes: ReadonlySet<string>;
};

export const EMPTY_ALREADY_HAVE: AlreadyHave = {
  skills: new Set(),
  tools: new Set(),
  notes: new Set(),
};

export type HydrateBudget = {
  aimBytes: number;
  ceilingBytes: number;
  toleranceBytes: number;
};

export type SelectorInput = {
  judged: readonly JudgedCandidate[];
  budget: HydrateBudget;
  already: AlreadyHave;
  /** Groups the caller allows to attach or inline; others are pointers. */
  attach: ReadonlySet<AttachableGroup>;
  /** Names the caller asked for again, even if the record says loaded. */
  refresh: ReadonlySet<string>;
  /** Tools the calling agent may load at all (allowlist), or null when unknown. */
  attachable: ReadonlySet<string> | null;
  thresholds: { upper: number; lower: number };
  shares: typeof HYDRATE_SOFT_SHARES;
};

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

export type HydrateAction =
  /** A tool to attach through the tools_load path. */
  | "attach"
  /** A skill body or a note's span, whole. */
  | "inline"
  /** A note's span in part, with the reference to the rest. */
  | "inline-part"
  /** Today's ranked row, with the size. */
  | "pointer"
  /** Left out: the session already has it. */
  | "have"
  /** Left out: under the lower threshold. */
  | "below";

export type HydrateReason =
  | "fits"
  | "over-aim"
  | "over-ceiling"
  | "lower-band"
  | "group-off"
  | "not-attachable"
  | "already-loaded"
  | "below-threshold"
  | "size-unknown";

export type HydrateDecision = {
  judged: JudgedCandidate;
  action: HydrateAction;
  reason: HydrateReason;
  /** Bytes the result spends on it (0 for a tool, a pointer or an omission). */
  bytes: number;
};

/** What the opening line can say that the rows do not show. */
export type HydrateAccount = {
  candidateCount: number;
  /** Highest probability the judge gave, or null when nothing was judged. */
  topProbability: number | null;
  /** Items in the upper band left as pointers for size. */
  strongLeftForSize: number;
  /** Items left out because the session already has them. */
  alreadyHad: number;
  usedBytes: number;
  aimBytes: number;
};

export type HydratePlan = {
  decisions: readonly HydrateDecision[];
  account: HydrateAccount;
};

// ---------------------------------------------------------------------------
// The seam
// ---------------------------------------------------------------------------

export type HydrateSelector = (input: SelectorInput) => HydratePlan;

export const DEFAULT_HYDRATE_SELECTOR = "ranked-walk";

const selectors = new Map<string, HydrateSelector>();

/** Register a selector under a name; registering a name again replaces it. */
export function registerHydrateSelector(name: string, selector: HydrateSelector): void {
  selectors.set(name, selector);
}

/**
 * The selector the configuration names, else the default. An unknown name
 * falls back to the default rather than failing the search, since the plan is
 * what the agent waits on.
 */
export function resolveHydrateSelector(name?: string): HydrateSelector {
  const picked = (name && selectors.get(name)) || selectors.get(DEFAULT_HYDRATE_SELECTOR);
  if (!picked) {
    throw new Error(`no hydrate selector registered as ${DEFAULT_HYDRATE_SELECTOR}`);
  }
  return picked;
}

export function registeredHydrateSelectors(): string[] {
  return [...selectors.keys()];
}
