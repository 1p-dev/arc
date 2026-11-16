/**
 * An account's place for each kind, kept with the credentials (routable model
 * lists plan, phase 1, and the routing experience, section 05): `routable` is
 * picked by Player One by itself for the kind and used as failover,
 * `not_routable` only when it is chosen on purpose. Deliberately its own store
 * key, beside the account order and the account switch: not inside
 * `usageStats`, whose resets belong to failure bookkeeping, and not the switch
 * (`operatorDisabled`), since a not-routable account still serves when named.
 *
 * Chat's place is the old `accountPlace` field and every other kind's is in
 * `accountKindPlaces` (types.ts); `readAccountPlace` in routability.ts is the
 * one reader, and this module the one writer of both.
 *
 * An account never placed for a kind has no entry and takes the default
 * (canon/account-routability.ts). Placing an account on its default is stored
 * as written: the operator's word then holds when the default changes.
 *
 * SWITCHING AN ACCOUNT OFF FOR A KIND IS THE LAST WORD: when it was the
 * provider's last account on for that kind, the models the operator allowed one
 * by one for the kind are switched off with it (they ran on the provider's
 * accounts), and the answer says which.
 */

import {
  type AccountPlace,
  type AccountYesVia,
  resolveAccountRoutability,
  type RoutableKind,
} from "../../canon/account-routability.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
import { isFixtureProvider } from "../../canon/fixture-providers.js";
import { accountUseOf } from "../../canon/routing-kinds.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { resetKeptOutProviderCache } from "../routing/kept-out-providers.js";
import { clearAllowedModelsOfProvider } from "../routing/store.js";
import { dropYesInStore, writeYesInStore, yesRecord, type YesSource } from "./account-yes.js";
import {
  billingPhraseOfStoredProfile,
  profileIdsOfProvider,
  readAccountPlace,
  servedKindsOfStoredProfile,
  storedAccountPlace,
} from "./routability.js";
import { updateAuthProfileStoreWithLock } from "./store.js";
import type { AuthProfileStore } from "./types.js";

/** What a place write did: whether the account exists, and the models the cascade switched off. */
export type PlaceWriteResult = { found: boolean; clearedAllowed: string[] };

export type { YesSource };

/**
 * Put one account's place for one kind into the store in hand (the caller holds the lock). `undefined` takes it back
 * to the default. THE ONE WRITER of the operator's yes too (production sweep, phase 2): a use switched on with `yes`
 * records who, when, from where and how it bills now; a use moved down or back to the default loses its yes, so
 * switching it on again asks again; a use switched on without `yes` keeps the yes it has, if any.
 */
export function writePlaceInStore(
  store: AuthProfileStore,
  profileId: string,
  kind: RoutableKind,
  place: AccountPlace | undefined,
  yes?: YesSource,
): void {
  // A call's lists are written under the account's Live calls use (canon `accountUseOf`): nothing is kept under them.
  const use = accountUseOf(kind);
  writePlaceOnly(store, profileId, use, place);
  if (place !== "routable") {
    dropYesInStore(store, profileId, use);
  } else if (yes) {
    writeYesInStore(store, profileId, use, yesRecord(yes, billingPhraseOfStoredProfile(store, profileId)));
  }
}

function writePlaceOnly(
  store: AuthProfileStore,
  profileId: string,
  kind: RoutableKind,
  place: AccountPlace | undefined,
): void {
  if (kind === "chat") {
    if (place === undefined) {
      if (store.accountPlace) {
        delete store.accountPlace[profileId];
        if (Object.keys(store.accountPlace).length === 0) {
          store.accountPlace = undefined;
        }
      }
    } else {
      store.accountPlace = { ...store.accountPlace, [profileId]: place };
    }
    return;
  }
  const entry = store.accountKindPlaces?.[profileId];
  if (place === undefined) {
    if (entry?.places) {
      delete entry.places[kind];
    }
    return;
  }
  store.accountKindPlaces = {
    ...store.accountKindPlaces,
    [profileId]: { ...entry, places: { ...entry?.places, [kind]: place } },
  };
}

/**
 * Whether any account of the provider is still on for the kind: not switched
 * off by the operator, and not placed out. A lapsed sign-in still counts; an
 * account the operator disabled does not.
 */
function providerHasAccountOn(store: AuthProfileStore, provider: string, kind: RoutableKind, now: number): boolean {
  return profileIdsOfProvider(store, provider).some(
    (id) =>
      !isOperatorDisableActive(store.operatorDisabled?.[id], now) &&
      resolveAccountRoutability({ kind, place: readAccountPlace(store, id, kind) }).routable,
  );
}

/**
 * Place one account for one kind (chat when not said). `place` undefined takes
 * the account back to the default for the kind. Returns whether the account
 * exists, and, when this switched the provider's last account off for the kind,
 * the models that were allowed one by one and are now switched off with it.
 */
export async function placeAccountForKind(params: {
  profileId: string;
  kind?: RoutableKind;
  place: AccountPlace | undefined;
  /** The operator's yes, when this write is theirs: recorded with a use switched on. */
  yes?: YesSource;
  agentDir?: string;
  now?: number;
}): Promise<PlaceWriteResult> {
  const kind = params.kind ?? "chat";
  let found = false;
  let provider: string | undefined;
  let lastOff = false;
  await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: (store) => {
      if (!Object.hasOwn(store.profiles, params.profileId)) {
        return false;
      }
      found = true;
      writePlaceInStore(store, params.profileId, kind, params.place, params.yes);
      provider = store.profiles[params.profileId]?.provider;
      lastOff =
        params.place === "not_routable" &&
        provider !== undefined &&
        !providerHasAccountOn(store, provider, kind, params.now ?? Date.now());
      return true;
    },
  });
  resetKeptOutProviderCache();
  const clearedAllowed =
    lastOff && provider ? clearAllowedModelsOfProvider(kind, normalizeProviderIdForAuth(provider)) : [];
  return { found, clearedAllowed };
}

/**
 * When the operator allows a model for a kind (its "always" switch), the account it bills is placed for the kind too,
 * so a kind's page and the account's Used for panel can never disagree (Frank, 2026-11-16: Jev listed as used
 * automatically for Decisions while TypeSafe's account was not placed for Decisions). The operator answered the
 * page's billing question before the allow is written. When an account of the provider is already on for the kind,
 * nothing is written; otherwise the provider's first account, in the account order, is placed. A provider with no
 * account, and a fixture provider (never used by itself), are left. Returns the account placed, if any.
 */
export async function placeAccountForAllowedModel(params: {
  provider: string;
  kind: RoutableKind;
  /** Where the operator allowed the model: the model-allow card, or the kind page's switch. */
  via: Extract<AccountYesVia, "model-allow" | "page">;
  agentDir?: string;
  now?: number;
}): Promise<string | undefined> {
  const provider = normalizeProviderIdForAuth(params.provider);
  if (!provider || isFixtureProvider(provider)) {
    return undefined;
  }
  let placed: string | undefined;
  await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: (store) => {
      const now = params.now ?? Date.now();
      // Only the accounts that serve the kind count, and only one the operator has not switched off is placed.
      const ids = profileIdsOfProvider(store, provider).filter(
        (id) =>
          !isOperatorDisableActive(store.operatorDisabled?.[id], now) &&
          servedKindsOfStoredProfile(store, id).includes(params.kind),
      );
      const on = ids.some(
        (id) =>
          resolveAccountRoutability({ kind: params.kind, place: readAccountPlace(store, id, params.kind) }).routable,
      );
      if (ids.length === 0 || on) {
        return false;
      }
      const order = store.order?.[provider] ?? [];
      placed = [...order.filter((id) => ids.includes(id)), ...ids.filter((id) => !order.includes(id))][0];
      if (!placed) {
        return false;
      }
      writePlaceInStore(store, placed, params.kind, "routable", { via: params.via, now });
      return true;
    },
  });
  resetKeptOutProviderCache();
  return placed;
}

/** Place one account for one kind. Returns false when the profile does not exist. */
export async function setAccountPlace(params: {
  profileId: string;
  place: AccountPlace;
  kind?: RoutableKind;
  yes?: YesSource;
  agentDir?: string;
}): Promise<boolean> {
  return (await placeAccountForKind(params)).found;
}

/** Take the account back to the default for a kind. Returns false when no place was standing. */
export async function clearAccountPlace(params: {
  profileId: string;
  kind?: RoutableKind;
  agentDir?: string;
}): Promise<boolean> {
  const kind = params.kind ?? "chat";
  let cleared = false;
  await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: (store) => {
      // What is written, not the rule's answer: a missing entry of a key with stored places reads as held.
      if (storedAccountPlace(store, params.profileId, kind) === undefined) {
        return false;
      }
      cleared = true;
      writePlaceInStore(store, params.profileId, kind, undefined);
      return true;
    },
  });
  resetKeptOutProviderCache();
  return cleared;
}

/** What confirming the last step of adding an account did. */
export type ConfirmPlacesResult = {
  found: boolean;
  /** The step was open and is now closed. */
  closed: boolean;
  /** The places as they stand for each kind the account serves. */
  places: Partial<Record<RoutableKind, AccountPlace>>;
};

/**
 * Confirm the last step of adding an account: the places the person set for
 * the kinds it serves are stored, a held use that the person did not switch on
 * stays off, and the step closes. A use the person left out of `places` that
 * was not held keeps the place it has. Returns what stands.
 */
export async function confirmAccountPlaces(params: {
  profileId: string;
  places: Partial<Record<RoutableKind, AccountPlace>>;
  /** Where the operator confirmed: the last step of adding, or the use_for card while that step was open. */
  via: Extract<AccountYesVia, "add" | "use-for">;
  agentDir?: string;
  now?: number;
}): Promise<ConfirmPlacesResult> {
  let found = false;
  let closed = false;
  const standing: Partial<Record<RoutableKind, AccountPlace>> = {};
  await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: (store) => {
      if (!Object.hasOwn(store.profiles, params.profileId)) {
        return false;
      }
      found = true;
      for (const kind of servedKindsOfStoredProfile(store, params.profileId)) {
        const chosen = params.places[kind];
        if (chosen) {
          writePlaceInStore(store, params.profileId, kind, chosen, { via: params.via, now: params.now });
        }
        standing[kind] = readAccountPlace(store, params.profileId, kind) ?? "routable";
      }
      const entry = store.accountKindPlaces?.[params.profileId];
      if (entry?.stepOpenAt !== undefined) {
        closed = true;
        const { stepOpenAt: _closed, ...rest } = entry;
        store.accountKindPlaces = { ...store.accountKindPlaces, [params.profileId]: rest };
      }
      return true;
    },
  });
  resetKeptOutProviderCache();
  return { found, closed, places: standing };
}
