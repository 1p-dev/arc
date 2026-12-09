/**
 * Routing and effort overrides for the fresh-install onboarding greeting turn
 * (`onboarding-kickoff`, T-1208).
 *
 * Only the single `onboarding-kickoff` typed system-entry turn runs on the
 * `cheap` routing need and low effort. Subsequent operator turns in
 * `agent:main:aa:onboarding` carry no `onboarding-kickoff` entry and return to
 * the normal route and effort automatically.
 */
import { modelKey } from "../agents/model-key.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import type { ThinkLevel } from "../agents/model-selection.js";
import type { AttemptThinkingRoute } from "../agents/thinking-resolution.js";
import { splitTrailingThinkingLevel } from "../canon/chain-entry.js";
import { ONBOARDING_KICKOFF_TYPE } from "../platform/onboarding-constants.js";

export function isOnboardingKickoffSystemEntry(entry: { type?: string } | undefined): boolean {
  return entry?.type === ONBOARDING_KICKOFF_TYPE;
}

/**
 * Attach `need: "cheap"` and `attended: true` to `routingContext` for the
 * onboarding greeting turn only. Reuses `resolveRoute`'s existing need tier so
 * connected providers pick their cheapest graded model (with `pickEffort` low /
 * minimal) and ungraded/single-model providers fall back safely to the base
 * model instead of refusing.
 */
export function applyOnboardingKickoffRouting<T extends Record<string, unknown>>(
  context: T,
  inputSystemEntry: { type?: string } | undefined,
): T & { need?: "cheap"; attended?: boolean } {
  if (!isOnboardingKickoffSystemEntry(inputSystemEntry)) {
    return context;
  }
  return {
    ...context,
    need: "cheap" as const,
    attended: true,
  };
}

/**
 * Low-effort fallback for the onboarding greeting turn. When the resolved
 * route already carries a per-entry effort (for example `pickEffort` `minimal`
 * or `low` on a graded cheap pick), preserve it rather than raising `minimal`
 * to `low`. When a single-model or ungraded fallback has no route effort,
 * supply `"low"` so it does not default to `"high"`.
 */
export function resolveOnboardingKickoffThinkingOnce(params: {
  inputSystemEntry: { type?: string } | undefined;
  route?: AttemptThinkingRoute;
  provider: string;
  model: string;
  once?: ThinkLevel;
  explicit?: ThinkLevel;
}): ThinkLevel | undefined {
  if (!isOnboardingKickoffSystemEntry(params.inputSystemEntry)) {
    return params.once;
  }
  if (params.once !== undefined || params.explicit !== undefined) {
    return params.once;
  }
  const bareModel = splitTrailingAuthProfile(splitTrailingThinkingLevel(params.model).ref).model;
  const key = modelKey(params.provider, bareModel);
  if (params.route?.thinking?.[key] !== undefined) {
    return undefined;
  }
  return "low";
}
