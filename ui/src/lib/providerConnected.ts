import { resolveProviderFamily } from "@/components/modelProviders";
import { ALL_PROVIDER_DEFS, setupIdForProvider } from "@/components/setup/provider-defs";
import type { AddAccountOpening } from "@/components/add-account/AddAccountDialog";

/**
 * Whether a provider has an account on this instance (connected, signed out, cooling or switched off all count: the
 * account is there). Families compare as one (`gemini` and `google` are the same Gemini account). With no account rows
 * at all the answer is "unknown", so a list still loading never marks every row.
 */
export function providerHasAccount(provider: string, rows: ReadonlyArray<{ provider: string }> | undefined): boolean | undefined {
  if (!rows || rows.length === 0) return undefined;
  const family = resolveProviderFamily(provider).id;
  return rows.some((row) => resolveProviderFamily(row.provider).id === family);
}

/** Where "Connect" opens Add an account: the provider's own connect step, or the chooser for a provider with no card. */
export function connectOpeningFor(provider: string): AddAccountOpening {
  const setupId = setupIdForProvider({ provider });
  return ALL_PROVIDER_DEFS.some((def) => def.id === setupId)
    ? { step: "connect", providerId: setupId }
    : { step: "choose" };
}
