/**
 * A stored account named the way every operator-facing surface names it:
 * "Claude (D3)". Precedence is the canon's (canon/provider-account-subject.ts):
 * the operator's own account name, then the sign-in email, then the profile
 * id's tail. The email rung is why this reads the accounts map rather than the
 * credential alone: an operator who never named an account still recognises
 * the address they signed in with.
 *
 * The store-coupled half of that rule, in one place, so the health projection
 * and the reconnect outcome name an account identically. Its own module rather
 * than accounts.ts because accounts.ts sits under the auth-profile store, and
 * every seam that loads the store would otherwise carry the subject canon too.
 */

import { authProfileDisplayName } from "../../canon/account-name.js";
import { describeProviderAccount, type DescribedProviderAccount } from "../../canon/provider-account-subject.js";
import { storedAccountIdentityForProfile } from "./accounts.js";
import type { AuthProfileStore } from "./types.js";

function readViaLabel(credential: unknown): string | undefined {
  if (!credential || typeof credential !== "object") {
    return undefined;
  }
  const via = (credential as { via?: unknown }).via;
  if (!via || typeof via !== "object" || Array.isArray(via)) {
    return undefined;
  }
  const label = (via as { label?: unknown }).label;
  return typeof label === "string" && label.trim() ? label.trim() : undefined;
}

export function describeStoredProviderAccount(
  store: AuthProfileStore,
  profileId: string,
  provider: string,
): DescribedProviderAccount {
  const credential = store.profiles[profileId]; // secret-scan-ok -- metadata only
  const email = storedAccountIdentityForProfile(store, profileId)?.email;
  const accountName = authProfileDisplayName(credential);
  const viaLabel = readViaLabel(credential);
  return describeProviderAccount({
    provider,
    profileId,
    ...(accountName ? { accountName } : {}),
    ...(email ? { email } : {}),
    ...(viaLabel ? { viaLabel } : {}),
  });
}
