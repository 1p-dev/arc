/**
 * The operator's switch on a whole provider, as the providers store holds it, and the words every refusal uses. A leaf:
 * the account order reads it, and so does everything that starts a model call (`agents/provider-off.ts`).
 */

import { isProviderSwitchedOff, resolveOperatorDisabledProviderIds } from "../../canon/availability.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { isVirtualAccountCredential } from "../auth-profiles/virtual-account-fields.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { readProviders } from "./store.js";

/**
 * The operator-off provider set for run-primary admission, read once
 * per command from the providers store through the canon derivation. Fail-
 * open on store trouble: an unreadable store must never refuse every model.
 */
export function readOperatorDisabledProviderIds(): ReadonlySet<string> {
  try {
    return resolveOperatorDisabledProviderIds(readProviders(), normalizeProviderIdForAuth);
  } catch {
    return new Set();
  }
}

/** The one calm sentence for a refused switched-off provider. Every
 * surface that refuses -- the run-primary gate, the session patch, the /model
 * directive, the agent tool relaying the runtime -- says exactly this, so the
 * operator meets one voice and the remedy by name. Callers pass already-
 * sanitised ids where the text reaches a log. `modelProvider` is the model's
 * own provider when the one switched off is the router its account is behind. */
export function formatProviderSwitchedOffRefusal(provider: string, model?: string, modelProvider = provider): string {
  const use = model ? `"${modelProvider}/${model}"` : "it";
  return `Provider "${provider}" is switched off. Re-enable it under Admin → Accounts & Pools to use ${use}.`;
}

/** The switched-off router `profileId` is reached through, or undefined. */
export function switchedOffRouterOf(
  store: Pick<AuthProfileStore, "profiles">,
  profileId: string,
  switchedOff?: ReadonlySet<string>,
): string | undefined {
  const credential = store.profiles?.[profileId]; // secret-scan-ok -- typed runtime value
  if (!isVirtualAccountCredential(credential)) {
    return undefined;
  }
  const router = store.profiles[credential.via.connectionProfileId]?.provider ?? credential.via.adapter;
  return isProviderSwitchedOff(router, switchedOff ?? readOperatorDisabledProviderIds(), normalizeProviderIdForAuth)
    ? router
    : undefined;
}
