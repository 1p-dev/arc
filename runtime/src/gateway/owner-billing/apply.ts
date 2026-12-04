/**
 * The one server path that sets owner billing on a router or custom connection (A-1129-01, D-1130): the params check,
 * the locked store writers, the cache flush and the log line. `providers.setBilling` and `providers.setModelBilling`
 * (the Accounts page, the operator's own connection only) and the `providers` tool's set_billing (an agent, after its
 * confirm step) both come here, so the page and the tool cannot drift: what one accepts, refuses or writes, the other
 * does too. Who set it is recorded on the entry (`OwnerBillingSetBy`). Billing never changes an account's place.
 */

import { createHash } from "node:crypto";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import {
  accountOwnerBillingView,
  clearModelOwnerBillingOverrides,
  type OwnerBillingSetBy,
  type OwnerBillingWriteError,
  type OwnerBillingWriteResult,
  setAccountOwnerBilling,
  setModelOwnerBilling,
} from "../../agents/auth-profiles/owner-billing.js";
import { loadAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { clearModelPicksPlanCache } from "../../agents/model-picks.js";
import { emitCatalogChanged } from "../../agents/providers/events.js";
import {
  type OwnerBillingMode,
  type OwnerBillingView,
  ownerBillingClearsBillingHold,
} from "../../canon/owner-billing.js";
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
  /** The account's billing as it stands, for the agent guard. */
  readView?: (profileId: string) => OwnerBillingView | undefined;
  /** The account's own stored billing without router inheritance, for the agent guard (review-813 P2-1). */
  readOwnView?: (profileId: string) => OwnerBillingView | undefined;
};

const OPERATOR_ALLOW_NEEDED =
  "an agent's Flat rate or Free needs the operator's Allow on a card: it clears billing holds and reads as costing nothing";

/**
 * An agent's change that would make something stop counting as able to bill is written only with the operator's
 * Allow (`allowedBy`), whatever path brought it here. For a router-derived account that inherits billing, both the
 * effective view and the account's own-only view are checked so inheriting Flat rate never lets an agent write an
 * explicit Free or Flat rate setting onto the account without the operator's card (review-813 P2-1).
 */
function agentNeedsAllow(setBy: OwnerBillingSetBy, change: OwnerBillingChange, deps: OwnerBillingApplyDeps): boolean {
  if (setBy.by !== "agent" || setBy.allowedBy === "operator") {
    return false;
  }
  let cachedStore: ReturnType<typeof loadAuthProfileStore> | undefined;
  const store = () => (cachedStore ??= loadAuthProfileStore());
  const effective = (deps.readView ?? ((id: string) => accountOwnerBillingView(store(), id)))(change.profileId);
  if (effective && ownerBillingChangeNeedsOperator(effective, change)) {
    return true;
  }
  const ownOnly = (
    deps.readOwnView ??
    (deps.readView ? undefined : (id: string) => accountOwnerBillingView(store(), id, { inherit: false }))
  )?.(change.profileId);
  return ownOnly ? ownerBillingChangeNeedsOperator(ownOnly, change) : false;
}

/** One owner-billing change, as the RPCs and the tool take it: a connection's default and/or its overrides, or a model's. */
export type OwnerBillingChange = {
  profileId: string;
  /** Undefined: the default is left as it is. null: cleared (Not set). */
  mode?: OwnerBillingMode | null;
  /** A per-model setting instead of the connection's. */
  modelId?: string;
  clearModelOverrides?: boolean;
};

type Effective = OwnerBillingMode | "not_set";

function modelEntryOf(view: OwnerBillingView, modelId: string) {
  if (Object.hasOwn(view.models, modelId)) {
    return view.models[modelId];
  }
  const lower = modelId.toLowerCase();
  return Object.entries(view.models).find(([key]) => key.trim().toLowerCase() === lower)?.[1];
}

/**
 * Whether a change makes something stop counting as able to bill: a model or the connection that was Pay per use or
 * Not set comes out Flat rate or Free. That clears its approval cards and billing holds and zeroes its recorded cost,
 * so from an agent it needs the operator's Allow on a card (`account-billing`), never only the agent's own confirm.
 * Pay per use and Not set only add holds.
 */
export function ownerBillingChangeNeedsOperator(view: OwnerBillingView, change: OwnerBillingChange): boolean {
  const clears = (mode: Effective) => ownerBillingClearsBillingHold(mode);
  const oldDefault: Effective = view.default?.mode ?? "not_set";
  if (change.modelId) {
    const before: Effective = modelEntryOf(view, change.modelId)?.mode ?? oldDefault;
    const after: Effective = change.mode === null || change.mode === undefined ? oldDefault : change.mode;
    return clears(after) && !clears(before);
  }
  const newDefault: Effective = change.mode === undefined ? oldDefault : change.mode === null ? "not_set" : change.mode;
  if (clears(newDefault) && !clears(oldDefault)) {
    return true;
  }
  return (
    change.clearModelOverrides === true &&
    clears(newDefault) &&
    Object.values(view.models).some((entry) => !clears(entry.mode))
  );
}

/**
 * The account's whole billing setting as shown, as one digest: a confirm token or a card binds to it, so a change made
 * in between (on the page, or by another chat) asks again and writes nothing.
 */
export function ownerBillingDigest(profileId: string, view: OwnerBillingView): string {
  const models = Object.entries(view.models)
    .map(([key, entry]) => [key, entry.mode, entry.by, entry.at])
    .toSorted((a, b) => String(a[0]).localeCompare(String(b[0])));
  const d = view.default;
  return createHash("sha256")
    .update(JSON.stringify([profileId, d ? [d.mode, d.by, d.at] : null, models]))
    .digest("hex");
}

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
  return setBy.by === "agent"
    ? `agent session=${setBy.session}${setBy.allowedBy ? ` allowed_by=${setBy.allowedBy}` : ""}`
    : "operator";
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
  if (agentNeedsAllow(setBy, { profileId, mode, clearModelOverrides }, deps)) {
    return { ok: false, error: errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_ALLOW_NEEDED) };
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
  if (agentNeedsAllow(setBy, { profileId, modelId, mode }, deps)) {
    return { ok: false, error: errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_ALLOW_NEEDED) };
  }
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
