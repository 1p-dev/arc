import type { ModelCapabilityGrade } from "../../config/types.models.js";

/**
 * Model roles -- what a route is FOR. A role names the capability a routed
 * chain serves (chat turns, tool-heavy agent loops, coding, raw passthrough
 * completions, ...). Curated catalogue entries grade themselves per role via
 * `capabilities` (see ModelDefinitionConfig); routes may declare the role they
 * serve. The pair drives picker badges/red warnings and route validation.
 *
 * Extending: add the id here and grade the curated catalogue rows that
 * deviate from "unknown". Nothing else to register.
 */
export const MODEL_ROLES = [
  // `agentic` is the master capability: can the model DRIVE an autonomous
  // tool-using workload (plan, call tools, loop, self-correct)? A model graded
  // `agentic: "limited"` is warned in every picker and is never chosen as an
  // implicit routing default. It is set editorially (see the curated
  // catalogue), informed mainly by tool-use + reasoning strength.
  "agentic",
  "chat",
  "tool-use",
  "coding",
  "reasoning",
  "passthrough",
  "vision",
  // Specialisations: strong multilingual/speech translation; image GENERATION
  // (nano-banana-style models that should never drive chat or agent loops).
  "translate",
  "image",
  // Judgment models (TypeSafe's Jev, and whatever follows it): they answer typed
  // questions -- choice, score, noul -- with probabilities and generate no text.
  // Like image generators they never drive chat or an agent loop; the `decide`
  // tool and the Flowdown judge verb are their only consumers. The id keeps the
  // British spelling by operator ruling (2026-09-17); it is a catalogue fact the
  // UI and the skills share, so do not respell it.
  "judgement",
] as const;

export type ModelRole = (typeof MODEL_ROLES)[number];

export function isKnownRole(role: string): role is ModelRole {
  return (MODEL_ROLES as readonly string[]).includes(role);
}

/** Grade plus "unknown" for models that don't declare the role. */
export type ModelRoleAssessment = ModelCapabilityGrade | "unknown";

/**
 * Single shared grading core -- UI badges, router capability warnings, and the
 * routing tool/skill all call this so a model can never be "fine" on one
 * surface and "unsuitable" on another. Absent capabilities or an undeclared
 * role grade as "unknown" (allowed, no badge) -- the same leniency the
 * context-fit guard applies to unknown context windows.
 */
export function assessModelForRole(
  capabilities: Record<string, ModelCapabilityGrade> | undefined,
  role: string | undefined,
): ModelRoleAssessment {
  if (!role) {
    return "unknown";
  }
  return capabilities?.[role] ?? "unknown";
}

/** Role implied by a routing surface when a rule doesn't declare one. */
export function roleForSurface(surface: string | undefined): ModelRole | undefined {
  return surface === "fold" ? "passthrough" : undefined;
}
