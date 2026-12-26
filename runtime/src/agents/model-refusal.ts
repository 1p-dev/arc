/**
 * A model refused outside the fallback walk: an image or a PDF, a phone reply, a sticker, a side question. The refusal
 * is recorded for a day, for chat as the walk records one or for the call's own kind, and the provider's next model
 * answers in its place, in the same account pool.
 */

import { noteModelRefusedForKind, type RefusalKind } from "../canon/model-kind-refusal.js";
import { isModelRefusalReason } from "../canon/reason-policy.js";
import type { PlayerOneConfig } from "../config/config.js";
import { classifyProviderAccountFailure } from "./cooldown/provider-account-failure.js";
import { modelKey } from "./model-key.js";
import type { ModelRef } from "./model-selection.js";
import type { RoutingContext } from "./routing/providers.js";
import { markRouteModelUnavailable, modelAfterRefusal, recommendedModelAfterRefusal } from "./routing/router.js";

/** Whether `error` refuses the model itself. A limit, an outage or a refused account is not a refusal of the model. */
export function recordModelRefusal(params: {
  provider: string;
  model: string;
  error: unknown;
  /** The call's kind, when it is no chat turn: the refusal is then that kind's alone, and chat keeps the model. */
  kind?: RefusalKind;
}): boolean {
  const { failoverReason } = classifyProviderAccountFailure(params.error);
  if (params.kind) {
    const refused = isModelRefusalReason(failoverReason);
    if (refused) {
      noteModelRefusedForKind(params.kind, modelKey(params.provider, params.model));
    }
    return refused;
  }
  // One account's plan is that account's own record; only a model the provider doesn't know leaves the route.
  if (failoverReason === "model_not_found") {
    markRouteModelUnavailable(params.provider, params.model);
  }
  return isModelRefusalReason(failoverReason);
}

/**
 * The model to ask once more after a direct call on the default model failed. Undefined when the error is no refusal,
 * when anyone chose `ref` by its exact id, or when its provider has no other model to give.
 */
export function defaultModelAfterRefusal(params: {
  cfg: PlayerOneConfig;
  ref: ModelRef;
  error: unknown;
  /** What the call's model was routed as; empty for the instance's own default. */
  context?: RoutingContext;
  /** The pool the call pays from, when it isn't the one `context` resolves to (a phone line's). */
  poolId?: string;
  /** The call's kind, when it is no chat turn (`recordModelRefusal`). */
  kind?: RefusalKind;
}): ModelRef | undefined {
  const { cfg, ref, error, context = {}, poolId, kind } = params;
  // Read before the refusal is recorded, which takes `ref` off the route.
  const next = recommendedModelAfterRefusal({ cfg, context, ref });
  if (!recordModelRefusal({ ...ref, error, ...(kind ? { kind } : {}) }) || !next) {
    return undefined;
  }
  // `next` reads chat's record, which a call of another kind doesn't write.
  return poolId || kind ? modelAfterRefusal({ cfg, poolId, ref })() : next();
}
