// A row's effort ladder: which levels are rungs a request can name, and how a
// level the row does not list snaps onto the ones it does.
//
// Pure, with no import but the catalogue format, so the publish gate
// (scripts/models-catalogue/check.mjs) loads it as the runtime does: the
// request contract it holds every row to (request-contract.ts) reads its
// effort through these.

import { EFFORT_LEVEL_ORDER, type EffortLevel, type EffortSpec } from "./catalogue-format.js";

/** `off` is an absence and `adaptive` a delegation; every other level is a rung a request can name. */
export function isEffortRung(level: EffortLevel): boolean {
  return level !== "off" && level !== "adaptive";
}

/**
 * Whether a request may carry a reasoning effort for this row: it lists at
 * least one rung. A row whose levels are only `adaptive` (always-on reasoning
 * at the model's own depth, grok-build-0.1) or only `off` (no reasoning
 * control at all) takes no effort field, and a provider can refuse the field's
 * mere presence (xAI: 400 "does not support parameter reasoningEffort"). The
 * request contract enforces it on every path (request-contract.ts).
 */
export function isEffortAdjustable(spec: Pick<EffortSpec, "levels">): boolean {
  return spec.levels.some(isEffortRung);
}

/**
 * Snap a level onto what the model supports: nearest ordinal by rank, the
 * HIGHER side winning a tie (a user asking xhigh on a 4.6-generation model —
 * whose ladder tops out at max — means "above high": snap up to max, not down
 * to high); "adaptive" falls back to the spec default; fixed models
 * (single-entry levels) always return that entry. A non-off request never
 * silently clamps TO "off" (disabling reasoning is a mode change, not "less"),
 * unless off is all the model has. Clamp-and-notice is the platform policy
 * (operator decision 2026-07-05) — never hard-reject.
 */
export function clampEffortLevel(level: EffortLevel, spec: EffortSpec): EffortLevel {
  if (spec.levels.includes(level)) {
    return level;
  }
  if (level === "adaptive") {
    return spec.default;
  }
  let ordinals = spec.levels.filter((l) => l !== "adaptive");
  if (level !== "off" && ordinals.length > 1) {
    ordinals = ordinals.filter((l) => l !== "off");
  }
  if (ordinals.length === 0) {
    return spec.levels[0] ?? spec.native;
  }
  const rank = (l: EffortLevel) => EFFORT_LEVEL_ORDER.indexOf(l);
  const target = rank(level);
  let best = ordinals[0];
  let bestDist = Number.POSITIVE_INFINITY;
  for (const candidate of ordinals) {
    const dist = Math.abs(rank(candidate) - target);
    if (dist < bestDist || (dist === bestDist && rank(candidate) > rank(best))) {
      best = candidate;
      bestDist = dist;
    }
  }
  return best;
}

/**
 * A row's ladder cut to what one router id takes: with a `ceiling`, the levels
 * above it go, and so does `adaptive` (a channel that tops out at a named level
 * takes no self-calibrated mode); with `withoutOff`, `off` goes (a channel that
 * cannot switch thinking off). Used where a router id serves a model only so far,
 * such as an upstream channel's own `-high` id. The default and native levels
 * snap onto what is left. A ceiling that is not a rung, or a cut that would leave
 * no rung, returns the spec unchanged.
 */
export function capEffortSpec(
  spec: EffortSpec,
  ceiling: EffortLevel | undefined,
  opts?: { withoutOff?: boolean },
): EffortSpec {
  if (ceiling !== undefined && !isEffortRung(ceiling)) {
    return spec;
  }
  const top = ceiling === undefined ? Number.POSITIVE_INFINITY : EFFORT_LEVEL_ORDER.indexOf(ceiling);
  const levels = spec.levels.filter((level) => {
    if (level === "off") {
      return opts?.withoutOff !== true;
    }
    if (level === "adaptive") {
      return ceiling === undefined;
    }
    return EFFORT_LEVEL_ORDER.indexOf(level) <= top;
  });
  if (!levels.some(isEffortRung)) {
    return spec;
  }
  if (levels.length === spec.levels.length) {
    return spec;
  }
  const capped: EffortSpec = { ...spec, levels };
  if (!levels.includes("adaptive")) {
    delete capped.adaptive;
  }
  capped.default = clampEffortLevel(spec.default, capped);
  capped.native = clampEffortLevel(spec.native, capped);
  return capped;
}
