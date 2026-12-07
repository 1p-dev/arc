import { ACCOUNT_USE_STORE_KEY_LIST } from "../../canon/account-use.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import type { AuthProfileStore } from "./types.js";

type StoreWithAccounts = AuthProfileStore & {
  accounts?: Record<string, unknown>;
};

function sameStrings(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * Remove references that cannot resolve against the store's credential set.
 *
 * This mutates only reference indexes. Operator removal tombstones and every
 * other foreign top-level key are deliberately left untouched.
 */
export function reconcileAuthProfileStoreReferences(store: AuthProfileStore): boolean {
  let changed = false;

  if (store.order) {
    for (const [provider, profileIds] of Object.entries(store.order)) {
      const providerKey = normalizeProviderIdForAuth(provider);
      const seen = new Set<string>();
      const reconciled = (Array.isArray(profileIds) ? profileIds : []).filter((profileId) => {
        if (seen.has(profileId)) {
          return false;
        }
        seen.add(profileId);
        const profile = store.profiles[profileId];
        return profile !== undefined && normalizeProviderIdForAuth(profile.provider) === providerKey;
      });
      if (reconciled.length === 0) {
        delete store.order[provider];
        changed = true;
      } else if (!sameStrings(profileIds, reconciled)) {
        store.order[provider] = reconciled;
        changed = true;
      }
    }
    if (Object.keys(store.order).length === 0) {
      store.order = undefined;
      changed = true;
    }
  }

  if (store.lastGood) {
    for (const [provider, profileId] of Object.entries(store.lastGood)) {
      const profile = store.profiles[profileId];
      if (!profile || normalizeProviderIdForAuth(profile.provider) !== normalizeProviderIdForAuth(provider)) {
        delete store.lastGood[provider];
        changed = true;
      }
    }
    if (Object.keys(store.lastGood).length === 0) {
      store.lastGood = undefined;
      changed = true;
    }
  }

  if (store.usageStats) {
    for (const profileId of Object.keys(store.usageStats)) {
      if (!(profileId in store.profiles)) {
        delete store.usageStats[profileId];
        changed = true;
      }
    }
    if (Object.keys(store.usageStats).length === 0) {
      store.usageStats = undefined;
      changed = true;
    }
  }

  // An operator disable dies with its row: a removed account's disable has
  // nothing left to govern (the removal tombstone carries the identity).
  if (store.operatorDisabled) {
    for (const profileId of Object.keys(store.operatorDisabled)) {
      if (!(profileId in store.profiles)) {
        delete store.operatorDisabled[profileId];
        changed = true;
      }
    }
    if (Object.keys(store.operatorDisabled).length === 0) {
      store.operatorDisabled = undefined;
      changed = true;
    }
  }

  // A place dies with its row, like the disable.
  if (store.accountPlace) {
    for (const profileId of Object.keys(store.accountPlace)) {
      if (!(profileId in store.profiles)) {
        delete store.accountPlace[profileId];
        changed = true;
      }
    }
    if (Object.keys(store.accountPlace).length === 0) {
      store.accountPlace = undefined;
      changed = true;
    }
  }

  if (store.accountKindPlaces) {
    for (const profileId of Object.keys(store.accountKindPlaces)) {
      if (!(profileId in store.profiles)) {
        delete store.accountKindPlaces[profileId];
        changed = true;
      }
    }
    if (Object.keys(store.accountKindPlaces).length === 0) {
      store.accountKindPlaces = undefined;
      changed = true;
    }
  }

  // So does the operator's yes: a key added again later under the same id asks again.
  if (store.accountYes) {
    for (const profileId of Object.keys(store.accountYes)) {
      if (!(profileId in store.profiles)) {
        delete store.accountYes[profileId];
        changed = true;
      }
    }
    if (Object.keys(store.accountYes).length === 0) {
      store.accountYes = undefined;
      changed = true;
    }
  }

  // And the account-use switches (agent use, Use in Arc, unattended, others): an account added again later under the
  // same id starts on its default.
  for (const key of ACCOUNT_USE_STORE_KEY_LIST) {
    const map = store[key];
    if (!map) {
      continue;
    }
    for (const profileId of Object.keys(map)) {
      if (!(profileId in store.profiles)) {
        delete map[profileId];
        changed = true;
      }
    }
    if (Object.keys(map).length === 0) {
      store[key] = undefined;
      changed = true;
    }
  }

  // And owner-set router/custom billing: a removed profile leaves no stale billing override behind.
  if (store.ownerBilling) {
    for (const profileId of Object.keys(store.ownerBilling)) {
      if (!(profileId in store.profiles)) {
        delete store.ownerBilling[profileId];
        changed = true;
      }
    }
    if (Object.keys(store.ownerBilling).length === 0) {
      store.ownerBilling = undefined;
      changed = true;
    }
  }

  const storeWithAccounts = store as StoreWithAccounts;
  const accounts = storeWithAccounts.accounts;
  if (accounts && typeof accounts === "object" && !Array.isArray(accounts)) {
    for (const profileId of Object.keys(accounts)) {
      if (!(profileId in store.profiles)) {
        delete accounts[profileId];
        changed = true;
      }
    }
    if (Object.keys(accounts).length === 0) {
      delete storeWithAccounts.accounts;
      changed = true;
    }
  }

  return changed;
}
