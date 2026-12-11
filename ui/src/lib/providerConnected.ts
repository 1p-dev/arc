import { resolveProviderFamily } from "@/components/modelProviders";
import { setupIdForProvider } from "@/components/setup/provider-defs";
import type { AddAccountOpening } from "@/components/add-account/AddAccountDialog";
import type { ConnectableProvider } from "@/lib/providerConnectCards";
import { providerDefs } from "@/components/setup/provider-defs";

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

/** Where "Connect" opens Add an account: the provider's own connect step when installed, or the chooser otherwise. */
export function connectOpeningFor(
  provider: string,
  availableRows?: readonly ConnectableProvider[],
): AddAccountOpening {
  if (availableRows && availableRows.length > 0) {
    const defs = providerDefs(availableRows);
    const setupId = setupIdForProvider({ provider }, defs);
    return defs.some((def) => def.id === setupId)
      ? { step: "connect", providerId: setupId }
      : { step: "choose" };
  }
  const setupId = setupIdForProvider({ provider });
  return setupId ? { step: "connect", providerId: setupId } : { step: "choose" };
}
