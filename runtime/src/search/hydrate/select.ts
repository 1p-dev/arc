/**
 * The default selector, `ranked-walk`
 * (private-repo/1p/plans/hydrated-context-search/sections/02-the-budget.md,
 * "The selector"). One ranking across every area, walked best first:
 *
 *   - under the lower threshold an item is left out, and so is what the
 *     session already has, unless the caller named it in `refresh`;
 *   - the lower band is pointers, whatever the room;
 *   - in the upper band, a kind that is never inlined (a chat, a job, an
 *     agent) is a pointer, and so is a group the caller switched off;
 *   - a tool attaches when the agent may load it;
 *   - a skill inlines whole or not at all;
 *   - a note's span inlines whole when it fits and is within the per-note
 *     ceiling; otherwise its opening comes in part, cut to the room left
 *     under the aim, when at least the minimum part fits; otherwise it is a
 *     pointer;
 *   - an item that starts under the aim may finish past it, up to the ceiling
 *     and its tolerance, to come in whole; past the aim nothing more inlines.
 *
 * The soft shares are a lean, not a wall: an area past its share yields to
 * another area competing at a similar probability, and otherwise takes the
 * room. Skills and memory compete for bytes; tools cost a place in the tools
 * array rather than bytes, and past their count yield to either. Pure.
 */

import {
  ATTACHABLE_GROUPS,
  HYDRATE_NOTE_LIMITS,
  registerHydrateSelector,
  sessionHolds,
  type AttachableGroup,
  type HydrateDecision,
  type HydrateGroup,
  type HydratePlan,
  type HydrateReason,
  type JudgedCandidate,
  type SelectorInput,
  namedThenBest,
} from "./plan.js";

type Placement = Pick<HydrateDecision, "action" | "reason" | "bytes">;

/** What the walk has spent so far: bytes overall and per area, tools by count. */
type Spent = { used: number; skills: number; memory: number; tools: number };

/** Whether a later item of a rival area competes with this one. */
type Competes = (rival: (group: HydrateGroup) => boolean) => boolean;

/** Pointer reasons that mean "left out for room", for the account line. */
const LEFT_FOR_SIZE: ReadonlySet<HydrateReason> = new Set(["over-aim", "over-ceiling", "over-share"]);

const pointer = (reason: HydrateReason): Placement => ({ action: "pointer", reason, bytes: 0 });

function isAttachableGroup(group: HydrateGroup): group is AttachableGroup {
  return (ATTACHABLE_GROUPS as readonly string[]).includes(group);
}

/** The one "have" predicate, shared with the fetch (plan.ts). */
function alreadyHas(judged: JudgedCandidate, input: SelectorInput): boolean {
  return sessionHolds(judged, input.already, input.refresh);
}

/** An item that can still take part in the result: upper band, a group the
 *  caller lets in, not already had. Only such an item competes. */
function canTakePart(judged: JudgedCandidate, input: SelectorInput): boolean {
  return (
    judged.probability >= input.thresholds.upper &&
    isAttachableGroup(judged.group) &&
    input.attach.has(judged.group) &&
    !alreadyHas(judged, input)
  );
}

/** True when a later item of a rival area that can take part scores within
 *  `similarProbability` of this one. A named source's item yields to no item
 *  of a source the call did not name: those come after it in the walk. */
function competesWith(
  items: readonly JudgedCandidate[],
  index: number,
  input: SelectorInput,
  rival: (group: HydrateGroup) => boolean,
): boolean {
  const current = items[index];
  for (let next = index + 1; next < items.length; next++) {
    const other = items[next];
    if (current.candidate.named && !other.candidate.named) {
      return false;
    }
    if (current.probability - other.probability > input.shares.similarProbability) {
      return false;
    }
    if (rival(other.group) && canTakePart(other, input)) {
      return true;
    }
  }
  return false;
}

function placeTool(judged: JudgedCandidate, input: SelectorInput, spent: Spent, competes: Competes): Placement {
  if (input.attachable && !input.attachable.has(judged.candidate.id)) {
    return pointer("not-attachable");
  }
  if (spent.tools >= input.shares.toolsAttached && competes((group) => group !== "tools")) {
    return pointer("over-share");
  }
  spent.tools += 1;
  return { action: "attach", reason: "fits", bytes: 0 };
}

function placeSkill(judged: JudgedCandidate, input: SelectorInput, spent: Spent, competes: Competes): Placement {
  const { budget, shares } = input;
  const size = judged.sizeBytes;
  if (size <= 0) {
    return pointer("size-unknown");
  }
  if (spent.used >= budget.aimBytes) {
    return pointer("over-aim");
  }
  if (spent.used + size > budget.ceilingBytes + budget.toleranceBytes) {
    return pointer("over-ceiling");
  }
  if (spent.skills + size > shares.skillsBytes && competes((group) => group === "memory")) {
    return pointer("over-share");
  }
  spent.used += size;
  spent.skills += size;
  return { action: "inline", reason: "fits", bytes: size };
}

function placeNote(judged: JudgedCandidate, input: SelectorInput, spent: Spent, competes: Competes): Placement {
  const { budget, shares } = input;
  const size = judged.sizeBytes;
  if (size <= 0) {
    return pointer("size-unknown");
  }
  const room = budget.aimBytes - spent.used;
  if (room <= 0) {
    return pointer("over-aim");
  }
  const whole =
    size <= HYDRATE_NOTE_LIMITS.ceilingBytes && spent.used + size <= budget.ceilingBytes + budget.toleranceBytes;
  // A part is cut to the room under the aim: only a whole item may run past it.
  const bytes = whole ? size : Math.min(HYDRATE_NOTE_LIMITS.ceilingBytes, room);
  if (!whole && bytes < HYDRATE_NOTE_LIMITS.minPartBytes) {
    return pointer("over-aim");
  }
  if (spent.memory + bytes > shares.memoryBytes && competes((group) => group === "skills")) {
    return pointer("over-share");
  }
  spent.used += bytes;
  spent.memory += bytes;
  if (whole) {
    return { action: "inline", reason: "fits", bytes };
  }
  const reason = size > HYDRATE_NOTE_LIMITS.ceilingBytes ? "note-ceiling" : "over-ceiling";
  return { action: "inline-part", reason, bytes };
}

/** Skills about finding and loading things: the search itself does that work. */
const DISCOVERY_SKILLS: ReadonlySet<string> = new Set([
  "context-search-basics",
  "skill-loading",
  "tool-loading",
  "search-index",
  "search-router",
  "fold-memory",
  "player-one-context-search",
]);

export function isDiscoverySkill(name: string): boolean {
  return DISCOVERY_SKILLS.has(name);
}

function place(items: readonly JudgedCandidate[], index: number, input: SelectorInput, spent: Spent): Placement {
  const judged = items[index];
  const { probability, group } = judged;
  if (probability < input.thresholds.lower) {
    return { action: "below", reason: "below-threshold", bytes: 0 };
  }
  if (alreadyHas(judged, input)) {
    return { action: "have", reason: "already-loaded", bytes: 0 };
  }
  if (probability < input.thresholds.upper) {
    return pointer("lower-band");
  }
  if (!isAttachableGroup(group)) {
    return pointer("pointer-only");
  }
  // A skill that teaches searching or loading is a pointer, never inlined: the
  // search is already running, and on mai (2026-11-08) a brief to open signed
  // agreements got search-index inlined twice despite the judge's framing.
  if (group === "skills" && isDiscoverySkill(judged.candidate.id)) {
    return pointer("pointer-only");
  }
  if (!input.attach.has(group)) {
    return pointer("group-off");
  }
  const competes: Competes = (rival) => competesWith(items, index, input, rival);
  switch (group) {
    case "tools":
      return placeTool(judged, input, spent, competes);
    case "skills":
      return placeSkill(judged, input, spent, competes);
    case "memory":
      return placeNote(judged, input, spent, competes);
  }
}

export function rankedWalk(input: SelectorInput): HydratePlan {
  // A named source's items first, then best first (`namedThenBest`).
  const items = input.judged.toSorted(namedThenBest);
  const spent: Spent = { used: 0, skills: 0, memory: 0, tools: 0 };
  let strongLeftForSize = 0;
  let alreadyHad = 0;
  const decisions: HydrateDecision[] = items.map((judged, index) => {
    const placement = place(items, index, input, spent);
    if (placement.action === "have") {
      alreadyHad += 1;
    }
    // A tool past its count is not left out for size: it costs no bytes.
    if (placement.action === "pointer" && LEFT_FOR_SIZE.has(placement.reason) && judged.group !== "tools") {
      strongLeftForSize += 1;
    }
    return { judged, ...placement };
  });

  // Rescue below-threshold rows as pointers for any named source that cleared
  // no row at or above `thresholds.lower`, so unrelated unnamed hits never
  // drop a named source to zero.
  const floor = input.thresholds.floor;
  const floorRows = input.thresholds.floorRows ?? 0;
  if (floor !== undefined && floorRows > 0) {
    const namedSourceKey = (decision: HydrateDecision) =>
      decision.judged.candidate.sources.find((tag) => tag.startsWith("fold:")) ?? decision.judged.candidate.source;
    const representedSources = new Set<string>();
    for (const decision of decisions) {
      if (decision.judged.candidate.named && decision.action !== "below") {
        representedSources.add(namedSourceKey(decision));
      }
    }
    const rescuedPerSource = new Map<string, number>();
    for (let index = 0; index < decisions.length; index++) {
      const decision = decisions[index];
      if (decision.action !== "below" || !decision.judged.candidate.named) {
        continue;
      }
      const source = namedSourceKey(decision);
      if (representedSources.has(source) || decision.judged.probability < floor) {
        continue;
      }
      const taken = rescuedPerSource.get(source) ?? 0;
      if (taken >= floorRows) {
        continue;
      }
      decisions[index] = { ...decision, action: "pointer", reason: "below-threshold", bytes: 0 };
      rescuedPerSource.set(source, taken + 1);
    }
  }

  return {
    decisions,
    account: {
      candidateCount: items.length,
      topProbability: items.length > 0 ? Math.max(...items.map((item) => item.probability)) : null,
      strongLeftForSize,
      alreadyHad,
      usedBytes: spent.used,
      aimBytes: input.budget.aimBytes,
    },
  };
}

registerHydrateSelector("ranked-walk", rankedWalk);
