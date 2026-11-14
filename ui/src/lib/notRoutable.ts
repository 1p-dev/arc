/**
 * What the product says about a model kept out of automatic use (the routable
 * model lists plan, phase 3). The copy lives here, beside the concept, and not
 * in the availability module: a not-routable model is not unavailable. It
 * serves when chosen on purpose, so no surface treats it as "can't use".
 *
 * `models.list` carries the verdict as `notRoutable`: level "model" means the
 * operator put the model in the Not routable list on Agent Models; level
 * "account" means every account of its provider is kept out (phase 1).
 */

export interface ModelNotRoutable {
  level: "account" | "model";
  reason: string;
}

export interface NotRoutablePresentation {
  /** The chip's word. */
  chip: string;
  /** The hover or hint sentence. */
  title: string;
}

export const NOT_ROUTABLE_CHIP = "Not routable";

export function notRoutablePresentation(notRoutable: ModelNotRoutable | undefined): NotRoutablePresentation | undefined {
  if (!notRoutable) return undefined;
  return {
    chip: NOT_ROUTABLE_CHIP,
    title:
      notRoutable.level === "account"
        ? "Its accounts are kept out of automatic use. Works when you pick it."
        : "Never chosen automatically. Works when you pick it.",
  };
}

/** The plain line under a model in the lower list on Agent Models. */
export const KEPT_OUT_NOTE = "Kept out of automatic use";
