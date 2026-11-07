/**
 * The default selector, `ranked-walk`
 * (private-repo/1p/plans/hydrated-context-search/sections/02-the-budget.md,
 * "The selector"). One ranking across every area, walked from the top:
 *
 *   - a group the caller switched off, or the lower band, is a pointer;
 *   - what the session already has is left out, unless asked for again;
 *   - a tool that clears the upper band attaches when the agent may load it;
 *   - a skill or a note's span inlines whole when it fits under the aim, and
 *     the ceiling's tolerance lets one more whole item finish;
 *   - past the aim the rest are pointers, counted as left for size when they
 *     cleared the upper band.
 *
 * The soft shares are a lean when areas compete at similar probability:
 * an area over its share yields to the next candidate of another area that
 * is within a hair of it, and otherwise takes the room. Pure.
 */

import {
  registerHydrateSelector,
  type HydrateDecision,
  type HydratePlan,
  type HydrateReason,
  type JudgedCandidate,
  type SelectorInput,
} from "./plan.js";

/** Probabilities this close count as "similar" for the shares' lean. */
const SIMILAR_PROBABILITY = 0.05;

function noteKey(judged: JudgedCandidate): string {
  return judged.candidate.fileKey ?? judged.candidate.id;
}

function alreadyHas(judged: JudgedCandidate, input: SelectorInput): boolean {
  if (input.refresh.has(judged.candidate.id) || input.refresh.has(noteKey(judged))) {
    return false;
  }
  switch (judged.group) {
    case "skills":
      return input.already.skills.has(judged.candidate.id);
    case "tools":
      return input.already.tools.has(judged.candidate.id);
    case "memory":
      return input.already.notes.has(noteKey(judged));
    default:
      return false;
  }
}

export function rankedWalk(input: SelectorInput): HydratePlan {
  const { budget, thresholds, shares } = input;
  const decisions: HydrateDecision[] = [];
  let used = 0;
  let skillsBytes = 0;
  let memoryBytes = 0;
  let toolsAttached = 0;
  let strongLeftForSize = 0;
  let alreadyHad = 0;
  const topProbability = input.judged.length > 0 ? input.judged[0]!.probability : null;

  const pointer = (judged: JudgedCandidate, reason: HydrateReason): HydrateDecision => ({
    judged,
    action: "pointer",
    reason,
    bytes: 0,
  });

  const items = [...input.judged];
  for (let index = 0; index < items.length; index++) {
    const judged = items[index]!;
    const { probability, group, sizeBytes } = judged;

    if (probability < thresholds.lower) {
      decisions.push({ judged, action: "below", reason: "below-threshold", bytes: 0 });
      continue;
    }
    if (alreadyHas(judged, input)) {
      alreadyHad += 1;
      decisions.push({ judged, action: "have", reason: "already-loaded", bytes: 0 });
      continue;
    }
    if (probability < thresholds.upper) {
      decisions.push(pointer(judged, "lower-band"));
      continue;
    }
    const attachable = group === "skills" || group === "tools" || group === "memory";
    if (!attachable || !input.attach.has(group)) {
      decisions.push(pointer(judged, attachable ? "group-off" : "fits"));
      continue;
    }

    if (group === "tools") {
      if (input.attachable && !input.attachable.has(judged.candidate.id)) {
        decisions.push(pointer(judged, "not-attachable"));
        continue;
      }
      if (toolsAttached >= shares.toolsAttached && competesWithOtherArea(items, index)) {
        decisions.push(pointer(judged, "over-aim"));
        strongLeftForSize += 1;
        continue;
      }
      toolsAttached += 1;
      decisions.push({ judged, action: "attach", reason: "fits", bytes: 0 });
      continue;
    }

    if (sizeBytes <= 0) {
      decisions.push(pointer(judged, "size-unknown"));
      continue;
    }
    const areaBytes = group === "skills" ? skillsBytes : memoryBytes;
    const areaShare = group === "skills" ? shares.skillsBytes : shares.memoryBytes;
    const overShare = areaBytes + sizeBytes > areaShare && competesWithOtherArea(items, index);
    const fitsAim = used + sizeBytes <= budget.aimBytes;
    const fitsTolerance = used + sizeBytes <= budget.ceilingBytes + budget.toleranceBytes && used < budget.aimBytes;
    if (!overShare && (fitsAim || fitsTolerance)) {
      used += sizeBytes;
      if (group === "skills") {
        skillsBytes += sizeBytes;
      } else {
        memoryBytes += sizeBytes;
      }
      decisions.push({ judged, action: "inline", reason: "fits", bytes: sizeBytes });
      continue;
    }
    strongLeftForSize += 1;
    decisions.push(pointer(judged, used + sizeBytes > budget.ceilingBytes ? "over-ceiling" : "over-aim"));
  }

  return {
    decisions,
    account: {
      candidateCount: input.judged.length,
      topProbability,
      strongLeftForSize,
      alreadyHad,
      usedBytes: used,
      aimBytes: budget.aimBytes,
    },
  };
}

/** True when the next candidate of a different area scores within a hair of
 *  this one: then an area over its share yields to it. */
function competesWithOtherArea(items: readonly JudgedCandidate[], index: number): boolean {
  const current = items[index]!;
  for (let next = index + 1; next < items.length; next++) {
    const other = items[next]!;
    if (current.probability - other.probability > SIMILAR_PROBABILITY) {
      return false;
    }
    if (other.group !== current.group) {
      return true;
    }
  }
  return false;
}

registerHydrateSelector("ranked-walk", rankedWalk);
