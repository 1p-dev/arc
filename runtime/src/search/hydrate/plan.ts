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
 *
 * The row shares are not applied yet: pointer rows cost no budget, and the
 * result caps them only by the caller's `limit`, best first (ten by default,
 * as a ranked search shows), so no area leans on another for a row.
 */
export const HYDRATE_SOFT_SHARES = {
  skillsBytes: 30_000,
  memoryBytes: 15_000,
  toolsAttached: 5,
  chatRows: 3,
  fileRows: 3,
  otherRows: 2,
  /** Probabilities this close count as similar, so the areas compete. */
  similarProbability: 0.05,
} as const;

/**
 * One memory note's span (sections/02-the-budget.md, "The selector"; the
 * per-note ceiling is open there, to be set from the probe set). A span at or
 * under the ceiling inlines whole when it fits; a larger one, or one the room
 * left cannot hold, comes in part, its opening cut at a line boundary, when at
 * least the minimum part fits; otherwise it is a pointer. A span read is at
 * most READ_CHAR_CEILING (12,000) characters, so only the largest come in part.
 */
export const HYDRATE_NOTE_LIMITS = {
  /** The most one note may put into a result. */
  ceilingBytes: 8_000,
  /** The smallest opening worth inlining: about thirty lines of prose. */
  minPartBytes: 1_500,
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
  /** Note keys (`noteKey`): the span's id, path and lines, as the record keeps them. */
  notes: ReadonlySet<string>;
  /**
   * The files those spans came from (`noteFileOf`). A note is had when any
   * span of its file is in the window: Fold's span for one file moves between
   * searches (1-45, then 1-60), and keying by span alone sent the overlap
   * again on every search (Frank, 2026-11-07). Absent reads as none.
   */
  noteFiles?: ReadonlySet<string>;
};

export const EMPTY_ALREADY_HAVE: AlreadyHave = {
  skills: new Set(),
  tools: new Set(),
  notes: new Set(),
  noteFiles: new Set(),
};

/**
 * A note's file, from its key or id: the path without the trailing line span
 * (`/notes/x.md:1-40` is `/notes/x.md`; `fold:<slug> <path>:9-75` is
 * `fold:<slug> <path>`). A key without a span is its own file.
 */
export function noteFileOf(key: string): string {
  return key.replace(/:\d+(?:-\d+)?$/, "");
}

// ---------------------------------------------------------------------------
// What the session has, as the selector and the fetch both read it
// ---------------------------------------------------------------------------

/**
 * The key the record keeps a note under: the candidate's id, which is the path
 * with the lines (`/notes/x.md:1-40`, or `fold:<slug> <path>:<lines>`) and the
 * reference the result's header shows. Whether a note is had goes by its file
 * (`noteFileOf`), so lines 1-40 inlined make every later span of that file had
 * until a compaction or a refresh.
 */
export function noteKey(judged: JudgedCandidate): string {
  return judged.candidate.id;
}

/**
 * Whether the caller asked for this item again (`refresh`): by its id (a
 * skill's or tool's name, a note's reference as the header shows it), or, for a
 * note, by its file's path, which asks again for every span of that file.
 */
export function isRefreshed(judged: JudgedCandidate, refresh: ReadonlySet<string>): boolean {
  const { id, fileKey } = judged.candidate;
  return refresh.has(id) || (fileKey !== undefined && refresh.has(fileKey));
}

/**
 * Whether the session's window already holds this item and the caller did not
 * ask for it again. The selector leaves such an item out ("have"), and the
 * fetch does not read what will be left out, so the two never disagree about
 * an item: one the selector may inline was always fetched.
 */
export function sessionHolds(judged: JudgedCandidate, already: AlreadyHave, refresh: ReadonlySet<string>): boolean {
  if (isRefreshed(judged, refresh)) {
    return false;
  }
  switch (judged.group) {
    case "skills":
      return already.skills.has(judged.candidate.id);
    case "tools":
      return already.tools.has(judged.candidate.id);
    case "memory": {
      const key = noteKey(judged);
      return already.notes.has(key) || (already.noteFiles?.has(noteFileOf(key)) ?? false);
    }
    default:
      return false;
  }
}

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
  /** Attached or inlined whole: it fit. */
  | "fits"
  /** The result had reached the aim, or the room under it was too small. */
  | "over-aim"
  /** Whole, it would end past the ceiling and its tolerance. */
  | "over-ceiling"
  /** A note's span is larger than one note may take (HYDRATE_NOTE_LIMITS). */
  | "note-ceiling"
  /** Its area was past its soft share while another area competed. */
  | "over-share"
  | "lower-band"
  | "group-off"
  /** Its kind is never attached or inlined (a chat, a job, an agent...). */
  | "pointer-only"
  | "not-attachable"
  | "already-loaded"
  | "below-threshold"
  | "size-unknown";

export type HydrateDecision = {
  judged: JudgedCandidate;
  action: HydrateAction;
  reason: HydrateReason;
  /**
   * Bytes the result spends on it (0 for a tool, a pointer or an omission).
   * For "inline-part", the most the opening may take: the span is cut to
   * this many bytes at a line boundary (`openingOf` in span.ts).
   */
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
  /** Pointer rows past the caller's `limit`, left off the result; set by the tool, not the selector. */
  pointersNotShown?: number;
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
