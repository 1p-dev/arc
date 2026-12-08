import { managedAccountsConnectionProblem } from "../../agents/providers/connect-checks.js";
import { emitCatalogChanged } from "../../agents/providers/events.js";
import { applyRetarget, planRetarget } from "../../agents/providers/retarget/retarget.js";
import { liveRetargetStores } from "../../agents/providers/retarget/stores.js";
import { ErrorCodes, errorShape, formatValidationErrors, validateProvidersRetargetParams } from "../protocol/index.js";
import { isOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * `providers.retarget` (router plan B-7): move every place that names one provider connection onto another. Admin
 * scope, and the operator's own connection alone (`isOperatorCaller`), since it moves where chats bill and an agent's
 * tool reaches the gateway over the loopback with the same scope; an agent moves them with the `providers` tool's
 * retarget, which asks it to confirm.
 *
 * Without `fingerprint` it is the dry run: the plan, changing nothing. With the fingerprint a dry run returned it
 * applies exactly that plan, or writes nothing and answers the new plan when anything changed since.
 */

const OPERATOR_ONLY =
  "moving a connection's references is the operator's here; an agent moves them with the providers tool's retarget, which asks it to confirm";

export const providersRetargetHandlers: GatewayRequestHandlers = {
  "providers.retarget": async ({ params, respond, client }) => {
    if (!isOperatorCaller(client)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_ONLY));
      return;
    }
    if (!validateProvidersRetargetParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.retarget params: ${formatValidationErrors(validateProvidersRetargetParams.errors)}`,
        ),
      );
      return;
    }
    const { from, to, fingerprint } = params;
    // Nothing is moved onto a provider whose accounts only its own service makes (Player One Trial): its references
    // follow its plan, never a hand-made move.
    const managedTarget = managedAccountsConnectionProblem({ id: to });
    if (managedTarget) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, managedTarget));
      return;
    }
    try {
      const stores = liveRetargetStores();
      if (!fingerprint) {
        respond(true, { ok: true, dryRun: true, plan: await planRetarget(stores, { from, to }) }, undefined);
        return;
      }
      const result = await applyRetarget(stores, { from, to, fingerprint });
      if (!result.ok) {
        if (result.applied.length > 0) {
          emitCatalogChanged("providers.retarget");
        }
        respond(
          false,
          { plan: result.plan, applied: result.applied },
          errorShape(ErrorCodes.INVALID_REQUEST, `${result.error}: ${result.message}`),
        );
        return;
      }
      emitCatalogChanged("providers.retarget");
      respond(true, { ok: true, dryRun: false, plan: result.plan, applied: result.applied }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
};
