import type { ModelEffortSpec } from "@/monitors/hooks";

/**
 * UI helpers for the per-model effort surface (catalogue EffortSpec mirror).
 * The clamp mirrors the gateway's canonical clampEffortLevel
 * (easyclaw/src/catalog/curated-models.ts) so passive hints match what the
 * server would actually apply — the server remains the authority (every
 * sessions.patch response carries the clamped truth).
 */

const EFFORT_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;

export const EFFORT_LABELS: Record<string, { full: string; short: string }> = {
  off: { full: "Off", short: "Off" },
  minimal: { full: "Minimal", short: "Min" },
  low: { full: "Low", short: "Low" },
  medium: { full: "Medium", short: "Med" },
  high: { full: "High", short: "High" },
  xhigh: { full: "Extra high", short: "XH" },
  max: { full: "Max", short: "Max" },
  ultra: { full: "Ultra", short: "Ultra" },
  adaptive: { full: "Adaptive", short: "Auto" },
};

export function effortLabel(
  level: string | null | undefined,
  binary: boolean | undefined,
  short = false,
): string | null {
  if (!level) return null;
  if (binary) return level === "off" ? "Off" : "On";
  const entry = EFFORT_LABELS[level];
  return entry ? (short ? entry.short : entry.full) : level;
}

/**
 * Snap a level onto what a model supports: nearest ordinal by rank, higher
 * side winning ties; "adaptive" falls back to the spec default; a non-off
 * request never lands on "off" unless off is all the model has.
 */
export function clampEffortToSpec(level: string, spec: ModelEffortSpec): string {
  if (spec.levels.includes(level)) return level;
  if (level === "adaptive") return spec.default;
  let ordinals = spec.levels.filter((l) => l !== "adaptive");
  if (level !== "off" && ordinals.length > 1) {
    ordinals = ordinals.filter((l) => l !== "off");
  }
  if (ordinals.length === 0) return spec.levels[0] ?? spec.native;
  const rank = (l: string) => EFFORT_ORDER.indexOf(l as (typeof EFFORT_ORDER)[number]);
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

/** True when the spec exposes a user-adjustable control (more than one level). */
export function hasAdjustableEffort(spec: ModelEffortSpec | undefined): spec is ModelEffortSpec {
  return !!spec && spec.levels.length > 1;
}

/**
 * The effort a session at `currentLevel` would LAND ON if switched to a model
 * with `spec` — the passive per-row hint in the model picker. Null when the
 * model has nothing to control.
 */
export function landingEffort(
  currentLevel: string | null | undefined,
  spec: ModelEffortSpec | undefined,
  configuredDefault?: string | null,
): string | null {
  if (!hasAdjustableEffort(spec)) return null;
  return clampEffortToSpec(currentLevel ?? configuredDefault ?? spec.default, spec);
}

/** Resolve the effort shown for a model. Only an explicit session override is
 * sticky across model changes; inherited sessions use each model's configured
 * instance default. */
export function displayedModelEffort(
  activeLevel: string | null | undefined,
  activeLevelIsOverride: boolean | null | undefined,
  spec: ModelEffortSpec | undefined,
  configuredDefault?: string | null,
): string | null {
  return landingEffort(
    activeLevelIsOverride === true ? activeLevel : null,
    spec,
    configuredDefault,
  );
}
