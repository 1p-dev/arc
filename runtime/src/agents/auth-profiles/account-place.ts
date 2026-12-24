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
import { type BillingPhrase, phraseCanBill } from "../../canon/billing-phrase.js";
import { isFixtureProvider } from "../../canon/fixture-providers.js";
import { providerConsumerLabel } from "../../canon/provider-account-subject.js";
import { accountUseOf } from "../../canon/routing-kinds.js";
import { billingPhraseOfCredentialForProvider } from "../model-billing.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { resetKeptOutProviderCache } from "../routing/kept-out-providers.js";
import { clearAllowedModelsOfProvider } from "../routing/store.js";
import { accountUsableInArc } from "./account-use-refusal.js";
import { dropYesInStore, writeYesInStore, yesRecord, type YesSource } from "./account-yes.js";
import { accountOwnerBillingSetting } from "./owner-billing-read.js";
import {
  billingPhraseOfStoredProfile,
  isKeylessStoredProfile,
  profileIdsOfProvider,
  readAccountPlace,
  readAccountYes,
  servedKindsOfStoredProfile,
  storedAccountPlace,
  storedProfileCanBill,
} from "./routability.js";
import { updateAuthProfileStoreWithLock } from "./store.js";
import type { AuthProfileStore } from "./types.js";
import { virtualAccountServesModel } from "./virtual-account-fields.js";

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
  yesPhrase?: BillingPhrase,
): void {
  // A call's lists are written under the account's Live calls use (canon `accountUseOf`): nothing is kept under them.
  const use = accountUseOf(kind);
  writePlaceOnly(store, profileId, use, place);
  if (place !== "routable") {
    dropYesInStore(store, profileId, use);
  } else if (yes) {
    writeYesInStore(store, profileId, use, yesRecord(yes, yesPhrase ?? billingPhraseOfStoredProfile(store, profileId)));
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
  /** Optional check evaluated atomically inside the locked store update before writing. */
  beforeWrite?: (store: AuthProfileStore) => boolean;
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
      if (params.beforeWrite && !params.beforeWrite(store)) {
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

/** Thrown when allowing a model finds active accounts for the provider, none already on, and none matching the row's billing. */
export class NoMatchingAccountForModelError extends Error {
  readonly code = "no_matching_account" as const;
  constructor(provider: string) {
    super(
      `No ${providerConsumerLabel(provider)} account bills the way this model is shown, so nothing was switched on. To use one anyway, switch it on in Accounts & Pools, where you can see how each account bills.`,
    );
    this.name = "NoMatchingAccountForModelError";
  }
}

/**
 * When the operator allows a model for a kind (its "always" switch), the account it bills is placed for the kind too,
 * so a kind's page and the account's Used for panel can never disagree (Frank, 2026-11-16: Jev listed as used
 * automatically for Decisions while TypeSafe's account was not placed for Decisions). The operator answered the
 * page's billing question before the allow is written. When an account of the provider is already on for the kind,
 * nothing is written; otherwise the provider's first matching account, in the account order, is placed. A provider
 * with no active account, and a fixture provider (never used by itself), are left. Returns the account placed, if any.
 */
export async function placeAccountForAllowedModel(params: {
  provider: string;
  kind: RoutableKind;
  modelId?: string;
  rowPhrase: BillingPhrase;
  /** Where the operator allowed the model: the model-allow card, or the kind page's switch. */
  via: Extract<AccountYesVia, "model-allow" | "page">;
  /** Runs after placement; if it throws, the placed account's prior place and yes are restored. */
  commit?: () => void;
  agentDir?: string;
  now?: number;
}): Promise<string | undefined> {
  const provider = normalizeProviderIdForAuth(params.provider);
  if (!provider || isFixtureProvider(provider)) {
    params.commit?.();
    return undefined;
  }
  let placed: string | undefined;
  let noMatch = false;
  let undo: ((store: AuthProfileStore) => void) | undefined;
  await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: (store) => {
      const now = params.now ?? Date.now();
      const ids = profileIdsOfProvider(store, provider).filter(
        (id) =>
          accountUsableInArc(store, id) &&
          !isOperatorDisableActive(store.operatorDisabled?.[id], now) &&
          servedKindsOfStoredProfile(store, id).includes(params.kind) &&
          (!params.modelId || virtualAccountServesModel(store.profiles[id], params.modelId)),
      );
      const on = ids.some(
        (id) =>
          resolveAccountRoutability({ kind: params.kind, place: readAccountPlace(store, id, params.kind) }).routable,
      );
      if (ids.length === 0 || on) {
        return false;
      }
      const order = store.order?.[provider] ?? [];
      const ordered = [...order.filter((id) => ids.includes(id)), ...ids.filter((id) => !order.includes(id))];
      const phraseOf = (id: string) =>
        billingPhraseOfCredentialForProvider({
          provider: params.provider,
          credential: store.profiles[id],
          ownerBilling: accountOwnerBillingSetting(store, id),
          modelId: params.modelId,
          keyless: isKeylessStoredProfile(store, id),
        });
      placed =
        ordered.find((id) => !phraseCanBill(phraseOf(id))) ?? ordered.find((id) => phraseOf(id) === params.rowPhrase);
      if (!placed) {
        noMatch = true;
        return false;
      }
      const target = placed;
      const use = accountUseOf(params.kind);
      const prevPlace = storedAccountPlace(store, target, params.kind);
      const prevYes = readAccountYes(store, target, params.kind);
      const hadKindEntry = Boolean(store.accountKindPlaces?.[target]);
      undo = (s) => {
        writePlaceOnly(s, target, use, prevPlace);
        const entry = use !== "chat" && !hadKindEntry ? s.accountKindPlaces?.[target] : undefined;
        if (
          entry &&
          Object.keys(entry.places ?? {}).length === 0 &&
          Object.keys(entry).every((k) => k === "places" || entry[k as keyof typeof entry] === undefined)
        ) {
          delete s.accountKindPlaces?.[target];
        }
        if (prevYes) {
          writeYesInStore(s, target, use, prevYes);
        } else {
          dropYesInStore(s, target, use);
        }
      };
      const yesPhrase =
        params.modelId && !storedProfileCanBill(store, placed, params.modelId)
          ? billingPhraseOfStoredProfile(store, placed, params.modelId)
          : undefined;
      writePlaceInStore(store, placed, params.kind, "routable", { via: params.via, now }, yesPhrase);
      return true;
    },
  });
  if (noMatch) {
    throw new NoMatchingAccountForModelError(params.provider);
  }
  resetKeptOutProviderCache();
  try {
    params.commit?.();
  } catch (err) {
    if (undo) {
      await updateAuthProfileStoreWithLock({ agentDir: params.agentDir, updater: (s) => (undo!(s), true) });
      resetKeptOutProviderCache();
    }
    throw err;
  }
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
  /** Optional check evaluated atomically inside the locked store update before clearing. */
  beforeWrite?: (store: AuthProfileStore) => boolean;
  agentDir?: string;
}): Promise<boolean> {
  const kind = params.kind ?? "chat";
  let cleared = false;
  await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: (store) => {
      if (params.beforeWrite && !params.beforeWrite(store)) {
        return false;
      }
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
