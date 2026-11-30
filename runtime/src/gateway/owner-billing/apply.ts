/**
 * The one server path that sets owner billing on a router or custom connection (A-1129-01, D-1130): the params check,
 * the locked store writers, the cache flush and the log line. `providers.setBilling` and `providers.setModelBilling`
 * (the Accounts page, the operator's own connection only) and the `providers` tool's set_billing (an agent, after its
 * confirm step) both come here, so the page and the tool cannot drift: what one accepts, refuses or writes, the other
 * does too. Who set it is recorded on the entry (`OwnerBillingSetBy`). Billing never changes an account's place.
 */

import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import {
  clearModelOwnerBillingOverrides,
  type OwnerBillingSetBy,
  type OwnerBillingWriteError,
  type OwnerBillingWriteResult,
  setAccountOwnerBilling,
  setModelOwnerBilling,
} from "../../agents/auth-profiles/owner-billing.js";
import { clearModelPicksPlanCache } from "../../agents/model-picks.js";
import { emitCatalogChanged } from "../../agents/providers/events.js";
import type { OwnerBillingView } from "../../canon/owner-billing.js";
import { providerFromProfileId } from "../../canon/provider-account-subject.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  ErrorCodes,
  type ErrorShape,
  errorShape,
  formatValidationErrors,
  validateProvidersSetBillingParams,
  validateProvidersSetModelBillingParams,
} from "../protocol/index.js";
import { forgetProviderOrders } from "../server-methods/kind-positions.js";

const billingLog = createSubsystemLogger("gateway/providers");

export type OwnerBillingApplied =
  | { ok: true; profileId: string; modelId?: string; ownerBilling: OwnerBillingView }
  | { ok: false; error: ErrorShape };

export type OwnerBillingApplyDeps = {
  setAccount?: typeof setAccountOwnerBilling;
  setModel?: typeof setModelOwnerBilling;
  clearModels?: typeof clearModelOwnerBillingOverrides;
  agentDir?: () => string;
  /** The caches billing feeds (model picks, kind positions, the catalogue). */
  invalidate?: (reason: string) => void;
};

function writeErrorShape(error: OwnerBillingWriteError, profileId: string): ErrorShape {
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
    case "invalid_setter":
      return errorShape(ErrorCodes.INVALID_REQUEST, "an agent's billing change needs its confirming session");
    case "unwritten":
      return errorShape(ErrorCodes.UNAVAILABLE, "the account store could not be written");
  }
}

function invalidateBillingCaches(reason: string): void {
  clearModelPicksPlanCache();
  forgetProviderOrders();
  emitCatalogChanged(reason);
}

function byWords(setBy: OwnerBillingSetBy): string {
  return setBy.by === "agent" ? `agent session=${setBy.session}` : "operator";
}

/** `providers.setBilling`'s params: the connection-wide default (`mode`, null clears) and/or clearing every override. */
export async function applyConnectionBilling(
  params: unknown,
  setBy: OwnerBillingSetBy,
  deps: OwnerBillingApplyDeps = {},
): Promise<OwnerBillingApplied> {
  if (!validateProvidersSetBillingParams(params)) {
    return {
      ok: false,
      error: errorShape(
        ErrorCodes.INVALID_REQUEST,
        `invalid providers.setBilling params: ${formatValidationErrors(validateProvidersSetBillingParams.errors)}`,
      ),
    };
  }
  const { profileId, mode, clearModelOverrides } = params;
  if (mode === undefined && clearModelOverrides !== true) {
    return {
      ok: false,
      error: errorShape(ErrorCodes.INVALID_REQUEST, "providers.setBilling requires mode or clearModelOverrides=true"),
    };
  }
  const agentDir = (deps.agentDir ?? resolvePlayerOneCodingAgentDir)();
  let result: OwnerBillingWriteResult | undefined =
    mode !== undefined
      ? await (deps.setAccount ?? setAccountOwnerBilling)({ profileId, mode, agentDir, setBy })
      : undefined;
  if (result && !result.ok) {
    return { ok: false, error: writeErrorShape(result.error, profileId) };
  }
  if (clearModelOverrides === true) {
    result = await (deps.clearModels ?? clearModelOwnerBillingOverrides)({ profileId, agentDir });
    if (!result.ok) {
      return { ok: false, error: writeErrorShape(result.error, profileId) };
    }
  }
  if (!result || !result.ok) {
    return { ok: false, error: errorShape(ErrorCodes.UNAVAILABLE, "the account store could not be written") };
  }
  (deps.invalidate ?? invalidateBillingCaches)("providers.setBilling");
  billingLog.info(
    `evt=owner_billing_set provider=${providerFromProfileId(profileId) ?? "unknown"} profile=${profileId} scope=connection mode=${mode === undefined ? "unchanged" : (mode ?? "not_set")} cleared_models=${clearModelOverrides === true} by=${byWords(setBy)}`,
  );
  return { ok: true, profileId, ownerBilling: result.ownerBilling };
}

/** `providers.setModelBilling`'s params: one per-model override (`mode`, null clears it). */
export async function applyModelBilling(
  params: unknown,
  setBy: OwnerBillingSetBy,
  deps: OwnerBillingApplyDeps = {},
): Promise<OwnerBillingApplied> {
  if (!validateProvidersSetModelBillingParams(params)) {
    return {
      ok: false,
      error: errorShape(
        ErrorCodes.INVALID_REQUEST,
        `invalid providers.setModelBilling params: ${formatValidationErrors(validateProvidersSetModelBillingParams.errors)}`,
      ),
    };
  }
  const { profileId, modelId, mode } = params;
  const written = await (deps.setModel ?? setModelOwnerBilling)({
    profileId,
    modelId,
    mode,
    agentDir: (deps.agentDir ?? resolvePlayerOneCodingAgentDir)(),
    setBy,
  });
  if (!written.ok) {
    return { ok: false, error: writeErrorShape(written.error, profileId) };
  }
  (deps.invalidate ?? invalidateBillingCaches)("providers.setModelBilling");
  billingLog.info(
    `evt=owner_billing_set provider=${providerFromProfileId(profileId) ?? "unknown"} profile=${profileId} scope=model model=${modelId.trim()} mode=${mode ?? "not_set"} by=${byWords(setBy)}`,
  );
  return { ok: true, profileId, modelId: modelId.trim(), ownerBilling: written.ownerBilling };
}
