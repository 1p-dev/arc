import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import {
  clearModelOwnerBillingOverrides,
  type OwnerBillingWriteError,
  setAccountOwnerBilling,
  setModelOwnerBilling,
} from "../../agents/auth-profiles/owner-billing.js";
import { clearModelPicksPlanCache } from "../../agents/model-picks.js";
import { emitCatalogChanged } from "../../agents/providers/events.js";
import { providerFromProfileId } from "../../canon/provider-account-subject.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateProvidersSetBillingParams,
  validateProvidersSetModelBillingParams,
} from "../protocol/index.js";
import { isOperatorCaller } from "./agent-config-writer.js";
import { forgetProviderOrders } from "./kind-positions.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * Operator-only billing setting for router and custom connections (A-1129-01,
 * D-1130, canon `owner-billing.ts`). Admin-scoped AND strictly gated by
 * `isOperatorCaller(client)` so agent tools over loopback, internal runtime
 * capabilities, and non-owner apps can never flip a pay-per-use connection to
 * Flat rate or Free to bypass approval cards.
 */

const billingLog = createSubsystemLogger("gateway/providers");

const OPERATOR_ONLY =
  "changing how a router or custom connection bills is the operator's on Admin -> Accounts; agents cannot change it";

function writeErrorShape(error: OwnerBillingWriteError, profileId: string) {
  switch (error) {
    case "unknown_account":
      return errorShape(ErrorCodes.INVALID_REQUEST, `unknown provider account: ${profileId}`);
    case "not_configurable":
      return errorShape(
        ErrorCodes.INVALID_REQUEST,
        `${profileId} is not a router or custom connection, so its billing is not operator-configurable here`,
      );
    case "invalid_mode":
      return errorShape(ErrorCodes.INVALID_REQUEST, "billing mode must be pay_per_use, flat_rate, free, or null");
    case "invalid_model_id":
      return errorShape(ErrorCodes.INVALID_REQUEST, "invalid model id for billing override");
    case "too_many_models":
      return errorShape(ErrorCodes.INVALID_REQUEST, "too many per-model billing overrides on this account");
    case "unwritten":
      return errorShape(ErrorCodes.UNAVAILABLE, "the account store could not be written");
  }
}

function invalidateBillingCaches(reason: string): void {
  clearModelPicksPlanCache();
  forgetProviderOrders();
  emitCatalogChanged(reason);
}

export const providerBillingHandlers: GatewayRequestHandlers = {
  /** Sets or clears the connection-wide default billing mode (and/or clears all model overrides). */
  "providers.setBilling": async ({ params, respond, client }) => {
    if (!isOperatorCaller(client)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_ONLY));
      return;
    }
    if (!validateProvidersSetBillingParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.setBilling params: ${formatValidationErrors(validateProvidersSetBillingParams.errors)}`,
        ),
      );
      return;
    }
    const { profileId, mode, clearModelOverrides } = params;
    if (mode === undefined && clearModelOverrides !== true) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "providers.setBilling requires mode or clearModelOverrides=true"),
      );
      return;
    }
    try {
      const agentDir = resolvePlayerOneCodingAgentDir();
      let result =
        mode !== undefined
          ? await setAccountOwnerBilling({ profileId, mode, agentDir })
          : undefined;
      if (result && !result.ok) {
        respond(false, undefined, writeErrorShape(result.error, profileId));
        return;
      }
      if (clearModelOverrides === true) {
        result = await clearModelOwnerBillingOverrides({ profileId, agentDir });
        if (!result.ok) {
          respond(false, undefined, writeErrorShape(result.error, profileId));
          return;
        }
      }
      if (!result || !result.ok) {
        respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, "the account store could not be written"));
        return;
      }
      invalidateBillingCaches("providers.setBilling");
      billingLog.info(
        `evt=owner_billing_set provider=${providerFromProfileId(profileId) ?? "unknown"} profile=${profileId} scope=connection mode=${mode === undefined ? "unchanged" : (mode ?? "not_set")} cleared_models=${clearModelOverrides === true} by=operator`,
      );
      respond(true, { ok: true, profileId, ownerBilling: result.ownerBilling }, undefined);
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
    if (!validateProvidersSetModelBillingParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.setModelBilling params: ${formatValidationErrors(validateProvidersSetModelBillingParams.errors)}`,
        ),
      );
      return;
    }
    const { profileId, modelId, mode } = params;
    try {
      const written = await setModelOwnerBilling({
        profileId,
        modelId,
        mode,
        agentDir: resolvePlayerOneCodingAgentDir(),
      });
      if (!written.ok) {
        respond(false, undefined, writeErrorShape(written.error, profileId));
        return;
      }
      invalidateBillingCaches("providers.setModelBilling");
      billingLog.info(
        `evt=owner_billing_set provider=${providerFromProfileId(profileId) ?? "unknown"} profile=${profileId} scope=model model=${modelId.trim()} mode=${mode ?? "not_set"} by=operator`,
      );
      respond(true, { ok: true, profileId, modelId: modelId.trim(), ownerBilling: written.ownerBilling }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
};
