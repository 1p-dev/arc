import { isBenchableFailureReason } from "../../canon/reason-policy.js";
import { FailoverError } from "../failover-error.js";

/**
 * Ruling 27's SELECTION-stage policy (operator, 2026-08-21: "all fallovers
 * should check the other accounts if they can obviously.. unless it's provider
 * off, it's meant to fan out to all accounts that could serve the model in the
 * chain before quitting").
 *
 * When credential resolution for the selected account throws, the runner's
 * selection loop asks ONE question: is this an ACCOUNT failure -- the error
 * names the account that was just selected and carries a reason that benches
 * an account (canon reason-policy `benchesProfile`: auth, auth_permanent,
 * session_expired, rate_limit, billing, format, unknown) -- or something the
 * next account cannot help with (no profile named, a model-property reason
 * such as context_too_small / model_not_found, or not a failover error at
 * all)? Account-scoped → bench it and try the next usable sibling; otherwise
 * → propagate at once, exactly as before ruling 27.
 *
 * Pure and tiny on purpose: the wiring lives in run.ts's `resolveUsableProfile`
 * (guarded by the unit-collected selection-stage cases); the table lives here
 * (guarded by its own reason-table test). If the wiring breaks, only the
 * selection-stage cases redden; if the table moves, both do.
 */
export type SelectionFailureVerdict = "account_scoped" | "propagate";

export function classifySelectionFailure(params: {
  error: unknown;
  selectedProfileId: string;
}): SelectionFailureVerdict {
  const err = params.error;
  if (!(err instanceof FailoverError)) {
    return "propagate";
  }
  if (err.profileId !== params.selectedProfileId) {
    return "propagate";
  }
  if (err.reason === undefined || !isBenchableFailureReason(err.reason)) {
    return "propagate";
  }
  return "account_scoped";
}
