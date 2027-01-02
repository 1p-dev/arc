/**
 * Read-only `temporaryFallback` for a chat pinned to Player One AI once the plan model is gone
 * (`plan_model_gone`). Never mutates the session row; called by `chat.ts` using its resolved route.
 */

import { parsePinnedModelOverride } from "../agents/auth-profiles/payer-affinity.js";
import { ensureAuthProfileStore, getAuthStoreLoadError } from "../agents/auth-profiles/store.js";
import type { TemporaryFallbackNotice } from "../agents/routing/route-decision.js";
import type { ResolvedRoute } from "../agents/routing/router.js";
import { isPlayerOneAiModel, playerOneLegacyTrialModelRef } from "../canon/player-one-plans.js";
import { isCuratedModel } from "../catalog/curated-models.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { splitExplicitModelRef } from "./model-overrides.js";

function canonicalPlanPin(provider: string, model: string): { provider: string; model: string } | undefined {
  const ref = playerOneLegacyTrialModelRef(provider, model) ?? { provider, model };
  return isPlayerOneAiModel(ref.provider, ref.model) ? ref : undefined;
}

function isPlanRef(ref: string): boolean {
  const parsed = splitExplicitModelRef(ref);
  return parsed !== undefined && canonicalPlanPin(parsed.provider, parsed.model) !== undefined;
}

export function resolveGonePlanPinFallback(params: {
  entry: SessionEntry | undefined;
  route: ResolvedRoute | undefined;
}): TemporaryFallbackNotice | undefined {
  const { entry, route } = params;
  if (!entry || entry.acp || !entry.modelOverride?.trim()) {
    return undefined;
  }
  const cleanModel = parsePinnedModelOverride(entry.modelOverride.trim()).model;
  const rawProvider = entry.providerOverride?.trim();
  const pin = rawProvider
    ? {
        provider: rawProvider,
        // path-comparison-allow: a provider prefix on a model ref, not a filesystem path
        model: cleanModel.toLowerCase().startsWith(`${rawProvider.toLowerCase()}/`)
          ? cleanModel.slice(rawProvider.length + 1).trim()
          : cleanModel,
      }
    : splitExplicitModelRef(cleanModel);
  const canonical = pin ? canonicalPlanPin(pin.provider, pin.model) : undefined;
  if (!pin || !canonical || isCuratedModel(canonical.provider, canonical.model)) {
    return undefined;
  }
  try {
    ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    if (getAuthStoreLoadError() !== undefined) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  let fallbackModel = "";
  if (route && route.source !== "none") {
    const primaryRef = `${route.primary.provider}/${route.primary.model}`;
    fallbackModel = !isPlanRef(primaryRef) ? primaryRef : (route.fallbacks.find((ref) => !isPlanRef(ref)) ?? "");
  }
  return {
    active: true,
    pinnedModel: `${pin.provider}/${pin.model}`,
    fallbackModel,
    reason: "plan_model_gone",
    pinGone: true,
  };
}
