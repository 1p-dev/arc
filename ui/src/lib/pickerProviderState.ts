import { isSubscriptionServed, providerRow } from "@/components/modelProviders";
import type { AccountKind } from "@/lib/accountKind";
import { isModelSwitchedOff } from "@/lib/modelAvailability";
import { accountKindFor, chainEntryProvider } from "@/lib/providerAccountKind";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";

export interface ResolvedPickerProviderState {
  /** Effective `ProviderMeta` row for this provider. */
  row: ProviderMeta | undefined;
  /** Account kind for the provider group header and fallback row label. */
  accountKind: AccountKind | undefined;
  /** True when the effective subscription plan is switched off in Arc; never true when an account in this group is in use. */
  offInArc: boolean;
}

function normaliseProvider(provider: string | null | undefined): string {
  return (provider ?? "").trim().toLowerCase();
}

/** True when this specific model row carries a pool-scoped refusal naming a placed account. */
export function hasPoolPlacedRefusal(model: Pick<ModelChoice, "servingRefusal">): boolean {
  return Boolean(model.servingRefusal?.placedLabel?.trim());
}

/**
 * Resolve the effective provider row, account kind and off-in-Arc flag for one
 * provider inside a model picker.
 *
 * Defaults to the base `collapseProviderRows` result everywhere unless the
 * caller explicitly opts in (`allowSwitchedOffPlan: true`) and all of these
 * hold, proving the switched-off placed subscription label is certainly true
 * for this picker:
 *
 * 1. Caller opted in: not a coding-harness surface, the pool is known (models
 *    were read for that pool), and no chat's or job's picked account can apply.
 * 2. No live model of this provider is actively served (`servedBy`), and at
 *    least one live model carries a pool-scoped refusal naming a placed account
 *    (`servingRefusal.placedLabel`).
 * 3. This chat/picker is not pinned to or running on this provider (fallbacks
 *    included): `chat.activity` omits `@profile` and `accountBilling` can be
 *    empty or report `in_your_plan` while a picked key cools.
 * 4. The switched-off placed account is a subscription plan (never an API key),
 *    and every placed off-in-Arc account of this provider is a subscription.
 */
export function resolvePickerProviderState(params: {
  provider: string;
  legacyRows: Map<string, ProviderMeta>;
  pickerRows: Map<string, ProviderMeta>;
  allProviders: readonly ProviderMeta[] | null | undefined;
  models: readonly ModelChoice[];
  allowSwitchedOffPlan?: boolean;
  activeRefs?: readonly (string | null | undefined)[];
}): ResolvedPickerProviderState {
  const legacyRow = providerRow(params.legacyRows, params.provider);
  const baseState: ResolvedPickerProviderState = {
    row: legacyRow,
    accountKind: accountKindFor(legacyRow),
    offInArc: legacyRow?.uses?.arc?.allowed === false,
  };

  if (!params.allowSwitchedOffPlan) return baseState;

  const target = normaliseProvider(params.provider);
  const providerModels = params.models.filter((m) => normaliseProvider(m.provider) === target);

  if (providerModels.some((m) => !isModelSwitchedOff(m) && Boolean(m.servedBy))) {
    return baseState;
  }

  if (!providerModels.some((m) => !isModelSwitchedOff(m) && hasPoolPlacedRefusal(m))) {
    return baseState;
  }

  const usesProvider = (params.activeRefs ?? []).some((rawRef) => {
    if (!rawRef) return false;
    const refProvider = chainEntryProvider(rawRef, params.models);
    return refProvider !== undefined && normaliseProvider(refProvider) === target;
  });
  if (usesProvider) {
    return baseState;
  }

  const pickerRow = providerRow(params.pickerRows, params.provider);
  if (
    !pickerRow ||
    pickerRow.uses?.arc?.allowed !== false ||
    accountKindFor(pickerRow) !== "subscription" ||
    !isSubscriptionServed(pickerRow)
  ) {
    return baseState;
  }

  const placedOffKinds = new Set(
    (params.allProviders ?? [])
      .filter(
        (row) =>
          normaliseProvider(row.provider) === target &&
          (!row.source || row.source === "profile") &&
          row.place !== "not_routable" &&
          row.uses?.arc?.allowed === false,
      )
      .map((row) => accountKindFor(row)),
  );
  if (placedOffKinds.size !== 1 || !placedOffKinds.has("subscription")) {
    return baseState;
  }

  return {
    row: pickerRow,
    accountKind: "subscription",
    offInArc: true,
  };
}
