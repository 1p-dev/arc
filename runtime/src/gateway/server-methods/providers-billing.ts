import { applyConnectionBilling, applyModelBilling } from "../owner-billing/apply.js";
import { applyRouterBilling } from "../owner-billing/router-batch.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { isOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * The operator's billing setting for router and custom connections on Accounts (A-1129-01, D-1130, canon
 * `owner-billing.ts`). Admin-scoped AND gated by `isOperatorCaller(client)`: an agent's tool reaches the gateway over
 * the loopback with the same scope, and an agent sets billing only through the `providers` tool's set_billing, which
 * asks it to confirm and then takes the same path (`gateway/owner-billing/apply.ts`).
 */

const OPERATOR_ONLY =
  "this is the operator's own setting on Admin -> Accounts; an agent sets billing with the providers tool's set_billing, which asks it to confirm";

export const providerBillingHandlers: GatewayRequestHandlers = {
  /** Sets or clears the connection-wide default billing mode (and/or clears all model overrides). */
  "providers.setBilling": async ({ params, respond, client }) => {
    if (!isOperatorCaller(client)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_ONLY));
      return;
    }
    try {
      const applied = await applyConnectionBilling(params, { by: "operator" });
      if (!applied.ok) {
        respond(false, undefined, applied.error);
        return;
      }
      respond(true, { ok: true, profileId: applied.profileId, ownerBilling: applied.ownerBilling }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  /**
   * Sets the accounts behind one router to Flat rate at once (router full integration S6), bound to the list the
   * confirm showed: a changed list writes nothing and answers `details.reason: "router_billing_changed"`.
   */
  "providers.setRouterBilling": async ({ params, respond, client }) => {
    if (!isOperatorCaller(client)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_ONLY));
      return;
    }
    try {
      const applied = await applyRouterBilling(params);
      if (!applied.ok) {
        respond(false, undefined, applied.error);
        return;
      }
      respond(true, { ok: true, set: applied.set, failed: applied.failed }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  /** Sets or clears one per-model billing override on a router or custom connection. */
  "providers.setModelBilling": async ({ params, respond, client }) => {
    if (!isOperatorCaller(client)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_ONLY));
      return;
    }
    try {
      const applied = await applyModelBilling(params, { by: "operator" });
      if (!applied.ok) {
        respond(false, undefined, applied.error);
        return;
      }
      respond(
        true,
        { ok: true, profileId: applied.profileId, modelId: applied.modelId, ownerBilling: applied.ownerBilling },
        undefined,
      );
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
};
