import type { ModelEffortSpec } from "@/monitors/hooks";

/**
 * UI helpers for the per-model effort surface (catalogue EffortSpec mirror).
 * The clamp mirrors the runtime's canonical clampEffortLevel
 * (runtime/src/catalog/curated-models.ts) so passive hints match what the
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

/* -------------------------------------------------------------------------- */
/* The composer picker's effort control (private-repo/1p/plans/ui-shell/ B53, B55)          */
/* -------------------------------------------------------------------------- */

/**
 * The four shapes of the effort control, read off the catalogue row's levels
 * (B55), plus `unknown` for a row with no effort spec at all (an uncurated
 * model), which shows no control either.
 *
 * - `none`: no thinking step (`[]` or `["off"]`). No control, one line saying
 *   so, and the trigger shows the model name alone.
 * - `fixed`: one level that is not off (`["adaptive"]`, `["high"]`). The level
 *   and the row's note.
 * - `switch`: off plus one level (`["off", "high"]`, `["off", "adaptive"]`). A
 *   Thinking switch; on is the other level, "Auto" when it is adaptive.
 * - `bar`: everything else, three or more levels, or two without off (GLM's
 *   `high`/`max`). Off is the first stop when the model allows it, and an
 *   `adaptive` level sits last as "Auto".
 */
export type EffortShape = "none" | "fixed" | "switch" | "bar" | "unknown";

export function effortShape(spec: ModelEffortSpec | undefined): EffortShape {
  if (!spec || !Array.isArray(spec.levels)) return "unknown";
  const { levels } = spec;
  if (levels.length === 0 || (levels.length === 1 && levels[0] === "off")) return "none";
  if (levels.length === 1) return "fixed";
  if (levels.length === 2 && levels.includes("off")) return "switch";
  return "bar";
}

/** The picker's word for a level, as the B53 mock writes it: "Extra" for
 *  xhigh and "Auto" for adaptive, the shared full label otherwise. */
export function effortName(level: string): string {
  if (level === "adaptive") return "Auto";
  if (level === "xhigh") return "Extra";
  return EFFORT_LABELS[level]?.full ?? level;
}

/** The highest level a row offers, for its "context · top effort" hint: the
 *  last level that is neither off nor adaptive, else adaptive itself; null for
 *  a model without a thinking step. */
export function topEffortLevel(spec: ModelEffortSpec | undefined): string | null {
  const levels = spec?.levels ?? [];
  const ordinal = levels.filter((l) => l !== "off" && l !== "adaptive");
  if (ordinal.length > 0) return ordinal[ordinal.length - 1];
  return levels.includes("adaptive") ? "adaptive" : null;
}

/** The effort half of the trigger ("GPT-6 Sol · High"), per B55: nothing for a
 *  model without levels, "Thinking off" or the on level ("Auto") for the
 *  switch, the level otherwise. */
export function triggerEffortText(
  spec: ModelEffortSpec | undefined,
  level: string | null,
): string | null {
  const shape = effortShape(spec);
  if (shape === "none" || shape === "unknown" || !spec) return null;
  if (shape === "fixed") return effortName(spec.levels[0]);
  if (!level) return null;
  if (shape === "switch" && level === "off") return "Thinking off";
  return effortName(level);
}

/**
 * The level a chat runs at on `spec`'s model, as the picker shows it.
 *
 * - While the session's resolved level describes this model (no unconfirmed
 *   model change), it is the gateway's answer, snapped to the model (#721).
 * - After a switch the gateway has not answered for yet, a level the chat
 *   chose itself stays when this model has it; otherwise the model lands on
 *   its own: the route's level for it, then its configured default, then the
 *   catalogue's (the runtime clears a chosen level on a model-only switch).
 * - A one-level model is that level; a model without levels has none.
 */
export function chatEffortFor(params: {
  spec: ModelEffortSpec | undefined;
  activeEffort: string | null;
  activeEffortIsOverride: boolean | null;
  /** True when `activeEffort` was resolved for this very model. */
  effortDescribesModel: boolean;
  /** Where this model lands on the chat's route before the gateway answers
   *  for it: the route's own level for it, else the level routing.test's
   *  ladder resolves for it (an agent or model default included). */
  routeLevel?: string | null;
  /** The model's configured instance default (`configuredEffort`). */
  configuredEffort?: string | null;
}): string | null {
  const { spec } = params;
  const shape = effortShape(spec);
  if (!spec || shape === "none" || shape === "unknown") return null;
  if (shape === "fixed") return spec.levels[0];
  const active = params.activeEffort;
  if (active != null) {
    if (params.effortDescribesModel) return clampEffortToSpec(active, spec);
    if (params.activeEffortIsOverride === true && spec.levels.includes(active)) return active;
  }
  return clampEffortToSpec(params.routeLevel ?? params.configuredEffort ?? spec.default, spec);
}

/**
 * B53: switching models keeps the effort when the new model has it, else the
 * new model takes its own level. Only a level the chat CHOSE is kept (an
 * inherited one already follows each model's default), and keeping it means
 * naming it in the same change, because the runtime clears a chosen level on a
 * model-only switch. Returns the level to send with the switch, or null.
 */
export function effortKeptOnSwitch(
  activeEffort: string | null,
  activeEffortIsOverride: boolean | null,
  nextSpec: ModelEffortSpec | undefined,
): string | null {
  if (activeEffortIsOverride !== true || !activeEffort) return null;
  if (effortShape(nextSpec) !== "bar" && effortShape(nextSpec) !== "switch") return null;
  return nextSpec!.levels.includes(activeEffort) ? activeEffort : null;
}

/**
 * The level argument of a model switch (`selectModel(ref, effort)`), so the
 * request matches what the picker shows (B53):
 *
 * - the chosen level, when the new model has it: sent with the switch;
 * - null, when the new model takes its own level (it lacks the chosen one, or
 *   the chat chose none): a chosen level still drafted or queued comes off
 *   the request, which would otherwise carry it and have the runtime clamp it
 *   onto the new model while the picker shows the new model's own;
 * - undefined, when the new model's levels are not known: the request is left
 *   as it is.
 */
export function effortOnSwitch(
  activeEffort: string | null,
  activeEffortIsOverride: boolean | null,
  nextSpec: ModelEffortSpec | undefined,
): string | null | undefined {
  if (!nextSpec) return undefined;
  return effortKeptOnSwitch(activeEffort, activeEffortIsOverride, nextSpec);
}
