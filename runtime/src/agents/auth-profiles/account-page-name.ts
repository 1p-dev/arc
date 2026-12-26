import { accountDisplayName, authProfileDisplayName } from "../../canon/account-name.js";
import { accountLabelFromProfileId, providerFromProfileId } from "../../canon/provider-account-subject.js";
import { providerPageName } from "../../canon/provider-page-name.js";
import { readStoredAccounts, storedAccountIdentityForProfile } from "./accounts.js";
import type { AuthProfileStore } from "./types.js";
import { isVirtualAccountCredential } from "./virtual-account-fields.js";

type AccountFacts = {
  /** What the Accounts page calls it: the operator's name, else the email, else the provider. */
  name: string;
  /** What can tell it from another account of that name, the most telling first. */
  hints: Array<string | undefined>;
};

const fold = (value: string | undefined) => value?.trim().toLowerCase();
const words = (value: unknown) => (typeof value === "string" ? value.trim() || undefined : undefined);

function factsOf(store: AuthProfileStore, profileId: string): AccountFacts {
  const credential = store.profiles[profileId]; // secret-scan-ok -- names only
  const router = isVirtualAccountCredential(credential) ? credential : undefined;
  const stored = readStoredAccounts(store)[profileId];
  // A router's slot can pass to another account: what was stored for the one before it isn't this one's, as on the page.
  const isStoredCurrent = !router || words(stored?.details?.viaRef) === router.via.ref;
  const email =
    words(router?.display?.email) ??
    (isStoredCurrent ? storedAccountIdentityForProfile(store, profileId)?.email : undefined);
  const provider = providerPageName(credential?.provider ?? providerFromProfileId(profileId) ?? profileId);
  return {
    name: accountDisplayName({ accountName: authProfileDisplayName(credential), email, providerName: provider }),
    hints: [
      provider,
      words(router?.display?.orgName) ?? (isStoredCurrent ? words(stored?.orgName) : undefined),
      router ? `via ${router.via.label}` : "added directly",
      accountLabelFromProfileId(profileId),
    ],
  };
}

/**
 * One account for a decision that can't be undone: called what the Accounts page calls it, and when another account
 * reads the same, with the first thing that tells it from all of those, at worst its profile id.
 */
export function distinctAccountName(store: AuthProfileStore, profileId: string): string {
  const own = factsOf(store, profileId);
  const others = Object.keys(store.profiles)
    .filter((id) => id !== profileId)
    .map((id) => factsOf(store, id));
  const alike = others.filter((other) => fold(other.name) === fold(own.name));
  if (alike.length === 0) {
    return own.name;
  }
  const hint = own.hints.find(
    (value, index) =>
      value &&
      fold(value) !== fold(own.name) &&
      alike.every((other) => fold(other.hints[index]) !== fold(value)) &&
      // An operator may have named another account just that.
      others.every((other) => fold(other.name) !== fold(`${own.name} (${value})`)),
  );
  return `${own.name} (${hint ?? profileId})`;
}
