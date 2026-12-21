/**
 * What the product says about a model kept out of automatic use (the routable
 * model lists plan, phase 3). The copy lives here, beside the concept, and not
 * in the availability module: a not-routable model is not unavailable. It
 * serves when chosen on purpose, so no surface treats it as "can't use".
 *
 * `models.list` carries the verdict as `notRoutable`: level "model" means the
 * operator switched the model off on Agent Models; level "account" means every
 * account of its provider is kept out for chat (phase 1).
 */

export interface ModelNotRoutable {
  level: "account" | "model";
  reason: string;
  /**
   * The operator allowed the model, but its account bills and was never allowed for chat, so Player One does not use
   * it by itself until they allow the account (the runtime's canon `needsOk`). `needsOkAccount` names that account.
   */
  needsOk?: true;
  needsOkAccount?: string;
}

export interface NotRoutablePresentation {
  /** The chip's word. */
  chip: string;
  /** The hover or hint sentence. */
  title: string;
}

/** The pages say "used automatically" and "only when you pick it" (the routing experience, section 05, "The words"). */
export const NOT_ROUTABLE_CHIP = "Only when picked";

import type { ModelAvailabilityVerdict } from "@/lib/modelAvailability";

export function notRoutablePresentation(notRoutable: ModelNotRoutable | undefined): NotRoutablePresentation | undefined {
  if (!notRoutable) return undefined;
  return {
    chip: NOT_ROUTABLE_CHIP,
    title:
      notRoutable.level === "account"
        ? "Player One does not use it by itself: its account is used for chat only when you pick it."
        : "Player One does not use it by itself: you switched it off for automatic use. It still works when you pick it.",
  };
}

const NON_PICK_ONLY_VERDICT_REASONS = new Set([
  "cooldown_account_model",
  "cooldown_account",
  "connection_unreachable",
  "auth_expired",
  "billing_hold",
]);

/**
 * Prefer unified `verdict` ("Only when picked" when enabled & pickable but not
 * automatic for policy reasons, never for transient cooldowns), falling back
 * cleanly to legacy `notRoutable` when `verdict` is absent.
 */
export function modelNotRoutablePresentation(model: {
  verdict?: ModelAvailabilityVerdict;
  notRoutable?: ModelNotRoutable;
}): NotRoutablePresentation | undefined {
  if (model.verdict) {
    if (
      model.verdict.enabled &&
      (model.verdict.pickable || model.verdict.reason === "only_when_picked_model") &&
      !model.verdict.automatic &&
      !NON_PICK_ONLY_VERDICT_REASONS.has(model.verdict.reason)
    ) {
      return {
        chip: NOT_ROUTABLE_CHIP,
        title:
          model.verdict.pickable && model.verdict.explanation
            ? model.verdict.explanation
            : "Player One does not use it by itself: you switched it off for automatic use.",
      };
    }
    return undefined;
  }
  return notRoutablePresentation(model.notRoutable);
}
