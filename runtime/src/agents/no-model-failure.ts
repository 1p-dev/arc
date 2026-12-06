/**
 * The refusal for a turn with no model to run on: either no provider is
 * connected, or every connected account was placed in the not-routable list
 * (routable model lists plan, phase 1). One question, asked where the router
 * is primed: did the route drop a provider as not routable?
 */

import type { PlayerOneConfig } from "../config/config.js";
import {
  type ModelFallbackFailureError,
  noConnectedProviderFailure,
  noRoutableModelFailure,
} from "./model-fallback-failure.js";
import { resolveRoute } from "./routing/router.js";

/** True when the default route has no model because every connected account is kept out of automatic use. */
export function routeIsEmptyBecauseNotRoutable(cfg: PlayerOneConfig | undefined): boolean {
  try {
    const route = resolveRoute({ cfg: cfg ?? {}, context: {} });
    return (
      !route.primary &&
      (route.dropped ?? []).some(
        (row) =>
          row.reason === "account_not_routable" ||
          row.reason === "model_not_routable" ||
          row.reason === "not_used_in_arc",
      )
    );
  } catch {
    return false;
  }
}

export function noModelToRunOnFailure(cfg: PlayerOneConfig | undefined): ModelFallbackFailureError {
  return routeIsEmptyBecauseNotRoutable(cfg) ? noRoutableModelFailure() : noConnectedProviderFailure();
}
