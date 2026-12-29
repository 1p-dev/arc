import { BILLING_LABELS, billingCanCost, billingPhraseFromWire, type BillingPhrase } from "@/lib/billingPhrase";

/** Which account will answer a model in this chat, from `models.list` / `models.get` (#1049 decider, T-1207). */
export interface ModelServedByInfo {
  profileId: string;
  label: string;
  billing: BillingPhrase;
  /** The plan that serves the model, by name, when its provider or its router says which. */
  plan?: string;
}

/** Refusal when the placed account cannot serve and only kept-out accounts remain (#1049 decider, T-1207). */
export interface ModelServingRefusalInfo {
  code: "only_when_picked";
  message: string;
  placedLabel?: string;
  keptOutLabel?: string;
}

export type ModelServedByPresentation =
  | {
      kind: "served";
      profileId: string;
      label: string;
      billing?: BillingPhrase;
      /** "Pay per use" or "Plan, can cost extra" when the serving account can bill; undefined otherwise. */
      payPerUseTag?: string;
    }
  | {
      kind: "refused";
      chipText: string;
      message: string;
      placedLabel?: string;
      keptOutLabel?: string;
    };

export const SERVING_REFUSAL_CHIP = "Won't fall back";

/**
 * Shared serving-account presentation for both the composer picker (`ModelRow`) and the full-screen
 * `ModelPickerModal`. Reads the runtime's `servedBy` and `servingRefusal` fields directly; never derives its own
 * account order or fallback decision.
 */
export function modelServedByPresentation(model: {
  servedBy?: ModelServedByInfo;
  servingRefusal?: ModelServingRefusalInfo;
}): ModelServedByPresentation | null {
  if (model.servingRefusal) {
    return {
      kind: "refused",
      chipText: SERVING_REFUSAL_CHIP,
      message: model.servingRefusal.message,
      ...(model.servingRefusal.placedLabel ? { placedLabel: model.servingRefusal.placedLabel } : {}),
      ...(model.servingRefusal.keptOutLabel ? { keptOutLabel: model.servingRefusal.keptOutLabel } : {}),
    };
  }
  const label = model.servedBy?.label?.trim();
  if (!model.servedBy || !label) {
    return null;
  }
  const billing = billingPhraseFromWire(model.servedBy.billing);
  const payPerUseTag = billing && billingCanCost(billing) ? BILLING_LABELS[billing] : undefined;
  return {
    kind: "served",
    profileId: model.servedBy.profileId,
    label,
    ...(billing ? { billing } : {}),
    ...(payPerUseTag ? { payPerUseTag } : {}),
  };
}
