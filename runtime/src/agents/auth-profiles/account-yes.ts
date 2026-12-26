/**
 * The operator's yes to an account's use, kept beside its place (production sweep, phase 2: Frank, 2026-11-16, the
 * operator's yes to every use that bills is recorded). One record per account and kind (canon `AccountYes`): who,
 * when, from where and how the use billed then. The place writer (account-place.ts) and the add-time placements
 * (routability.ts) write it through here; `readAccountPlace` reads it. A leaf: it imports no reader, so both can.
 */

import type { AccountYes, AccountYesVia, RoutableKind } from "../../canon/account-routability.js";
import type { BillingPhrase } from "../../canon/billing-phrase.js";
import {
  OWNER_BILLING_BY_OPERATOR,
  OWNER_BILLING_MAX_MODELS_PER_ACCOUNT,
  type OwnerBillingEntry,
  type OwnerBillingModelYes,
} from "../../canon/owner-billing.js";
import { accountUseOf } from "../../canon/routing-kinds.js";
import type { AuthProfileStore } from "./types.js";

/**
 * The operator's yes to the use a write switches on, and where it came from. The operator's paths pass it; a write
 * without it records nothing, so a use that bills it switches on waits for their OK.
 */
export type YesSource = { via: AccountYesVia; now?: number };

/** The record of a yes, with how the use bills now. The upgrade's is the upgrade's; every other is the operator's. */
export function yesRecord(source: YesSource, phrase: BillingPhrase): AccountYes {
  return {
    by: source.via === "upgrade" ? "upgrade" : "operator",
    at: source.now ?? Date.now(),
    via: source.via,
    phrase,
  };
}

/** Record a yes for one use in the store in hand (the caller holds the lock). */
export function writeYesInStore(
  store: AuthProfileStore,
  profileId: string,
  kind: RoutableKind,
  record: AccountYes,
): void {
  // Under the account's use: a call's lists are its Live calls use (canon `accountUseOf`), whoever writes.
  const use = accountUseOf(kind);
  store.accountYes = { ...store.accountYes, [profileId]: { ...store.accountYes?.[profileId], [use]: record } };
}

/** Withdraw the yes for one use: it was moved down or back to the default, so switching it on again asks again. */
export function dropYesInStore(store: AuthProfileStore, profileId: string, kind: RoutableKind): void {
  const use = accountUseOf(kind);
  const entry = store.accountYes?.[profileId];
  if (!entry?.[use]) {
    return;
  }
  const { [use]: _dropped, ...rest } = entry;
  const others = { ...store.accountYes };
  if (Object.keys(rest).length > 0) {
    others[profileId] = rest;
  } else {
    delete others[profileId];
  }
  store.accountYes = Object.keys(others).length > 0 ? others : undefined;
}

/** Rewrite one account's per-model billing entries in the store in hand; `change` returns the entry to keep. */
function mapModelEntries(
  store: AuthProfileStore,
  profileId: string,
  change: (modelId: string, entry: OwnerBillingEntry) => OwnerBillingEntry,
): void {
  const setting = store.ownerBilling?.[profileId];
  if (!setting?.models) {
    return;
  }
  const models = Object.fromEntries(
    Object.entries(setting.models).map(([modelId, entry]) => [modelId, change(modelId, entry)]),
  );
  store.ownerBilling = { ...store.ownerBilling, [profileId]: { ...setting, models } };
}

/**
 * Record the operator's yes to one model that bills for one use, on the model's own billing entry. One that bills though
 * nobody set its billing (a local Ollama's cloud model) gets an entry, Pay per use as it bills, so its yes is kept, asked
 * for again and withdrawn like any other's.
 */
export function writeModelYesInStore(
  store: AuthProfileStore,
  profileId: string,
  modelId: string,
  kind: RoutableKind,
  record: OwnerBillingModelYes,
): void {
  const wanted = modelId.trim().toLowerCase();
  const setting = store.ownerBilling?.[profileId];
  if (!Object.keys(setting?.models ?? {}).some((id) => id.trim().toLowerCase() === wanted)) {
    const entry: OwnerBillingEntry = {
      mode: "pay_per_use",
      by: OWNER_BILLING_BY_OPERATOR,
      at: new Date(record.at).toISOString(),
      yes: { [accountUseOf(kind)]: record },
    };
    store.ownerBilling = {
      ...store.ownerBilling,
      [profileId]: { ...setting, models: { ...setting?.models, [modelId.trim()]: entry } },
    };
    return;
  }
  mapModelEntries(store, profileId, (id, entry) =>
    entry.mode === "pay_per_use" && id.trim().toLowerCase() === wanted
      ? { ...entry, yes: { ...entry.yes, [accountUseOf(kind)]: record } }
      : entry,
  );
}

/** Whether the account can keep a yes for this model: one more billing entry than the most it may have would be lost. */
export function hasRoomForModelYes(store: AuthProfileStore, profileId: string, modelId: string | undefined): boolean {
  const ids = Object.keys(store.ownerBilling?.[profileId]?.models ?? {}).map((id) => id.trim().toLowerCase());
  return ids.length < OWNER_BILLING_MAX_MODELS_PER_ACCOUNT || ids.includes(modelId?.trim().toLowerCase() ?? "");
}

/** Take back a yes that made its model's entry: the entry goes with it, unless another use has a yes on it by now. */
export function forgetModelYesEntryInStore(
  store: AuthProfileStore,
  profileId: string,
  kind: RoutableKind,
  modelId: string,
): void {
  dropModelYesInStore(store, profileId, kind, modelId);
  const setting = store.ownerBilling?.[profileId];
  const wanted = modelId.trim().toLowerCase();
  const models = Object.fromEntries(
    Object.entries(setting?.models ?? {}).filter(([id, entry]) => id.trim().toLowerCase() !== wanted || entry.yes),
  );
  const { models: _models, ...others } = setting ?? {};
  const next = { ...others, ...(Object.keys(models).length > 0 ? { models } : {}) };
  const all = { ...store.ownerBilling, [profileId]: next };
  if (Object.keys(next).length === 0) {
    delete all[profileId];
  }
  store.ownerBilling = Object.keys(all).length > 0 ? all : undefined;
}

/** Withdraw the yes for one use from one model of the account, or from every model when none is named. */
export function dropModelYesInStore(
  store: AuthProfileStore,
  profileId: string,
  kind: RoutableKind,
  modelId?: string,
): void {
  const use = accountUseOf(kind);
  const wanted = modelId?.trim().toLowerCase();
  mapModelEntries(store, profileId, (id, entry) => {
    if (!entry.yes?.[use] || (wanted !== undefined && id.trim().toLowerCase() !== wanted)) {
      return entry;
    }
    const { [use]: _dropped, ...others } = entry.yes;
    const { yes: _yes, ...rest } = entry;
    return Object.keys(others).length > 0 ? { ...rest, yes: others } : rest;
  });
}
