import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { isVirtualAccountCredential } from "../agents/auth-profiles/virtual-account-fields.js";
import { formatProviderSwitchedOffRefusal, readOperatorDisabledProviderIds } from "../agents/model-selection.js";
import { normalizeProviderIdForAuth } from "../agents/provider-id.js";
import { isProviderSwitchedOff } from "../canon/availability.js";
import { ProtocolRequestError } from "./protocol-proxy-errors.js";

/**
 * A provider the operator switched off on Accounts serves no forwarded request, whichever key asks: a harness session
 * already open, a new one, or an app's own API key. The switch is read on every request, so it holds from the next one
 * and the provider serves again as soon as it is back on. The answer is a 403 with the reason and the fix: no other
 * account, model or provider is tried in its place.
 *
 * A router is a provider too: the accounts behind one that is switched off serve nothing either.
 */

/** The switched-off router `profileId` is reached through, or undefined. */
export function switchedOffRouterOf(
  store: AuthProfileStore,
  profileId: string,
  switchedOff: ReadonlySet<string> = readOperatorDisabledProviderIds(),
): string | undefined {
  const credential = store.profiles[profileId];
  if (switchedOff.size === 0 || !isVirtualAccountCredential(credential)) {
    return undefined;
  }
  const router = store.profiles[credential.via.connectionProfileId]?.provider ?? credential.via.adapter;
  return isProviderSwitchedOff(router, switchedOff, normalizeProviderIdForAuth) ? router : undefined;
}

/** Throws the 403 when `provider` is switched off, or when every one of `accounts` is behind a switched-off router. */
export function refuseSwitchedOffProvider(params: {
  provider: string;
  modelId?: string;
  /** The accounts the request may be served on; none given asks only about the provider itself. */
  accounts?: { store: AuthProfileStore; ids: readonly string[] };
}): void {
  const switchedOff = readOperatorDisabledProviderIds();
  if (switchedOff.size === 0) {
    return;
  }
  const { provider, accounts } = params;
  const refuse = (off: string): never => {
    throw new ProtocolRequestError(403, formatProviderSwitchedOffRefusal(off, params.modelId, provider));
  };
  if (isProviderSwitchedOff(provider, switchedOff, normalizeProviderIdForAuth)) {
    refuse(provider);
  }
  const routers = (accounts?.ids ?? []).map((id) =>
    accounts ? switchedOffRouterOf(accounts.store, id, switchedOff) : undefined,
  );
  const [first] = routers;
  if (first && routers.every(Boolean)) {
    refuse(first);
  }
}
