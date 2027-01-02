/**
 * Which of a provider's accounts Player One may pick by itself, read from the
 * auth profile store already in hand (routable model lists plan, phase 1).
 *
 * The rule is the canon's (`canon/account-routability.ts`): an account's stored
 * place is the whole answer, and the place is decided once, when the account is
 * added (`newAccountPlace`, called by the store's add). This module reads the
 * place, and gathers what the add-time rule reads. It reads no file and takes no
 * wall clock beyond the injectable `now`, so the router, the account order and
 * the fallback walk can all ask it on the turn path.
 *
 * A leaf on purpose, like `account-plan-predicate.ts`: it imports neither the
 * auth-profiles barrel nor the config module.
 */

import type { AccountKind } from "../../canon/account-kind.js";
import { authProfileDeclinedPlan, authProfileOnPlan } from "../../canon/account-plan.js";
import {
  type AccountPlace,
  type AccountRoutability,
  type AccountYes,
  type NewAccountPlacement,
  type NotRoutableReason,
  lastStepIsOpen,
  placementsForNewAccount,
  placeOfUnstoredKind,
  placeWithOperatorYes,
  resolveAccountRoutability,
  type RoutableKind,
} from "../../canon/account-routability.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
import {
  type BillingPhrase,
  billingPhraseOfRow,
  credentialDrawsPaidExtra,
  paidExtraAnswered,
  phraseCanBill,
} from "../../canon/billing-phrase.js";
import { isFixtureProvider } from "../../canon/fixture-providers.js";
import { isMachineSignInProvider } from "../../canon/machine-sign-in.js";
import { type DecidingLevel, resolveRowRoutability } from "../../canon/model-routability.js";
import { findOwnerBillingModelEntry } from "../../canon/owner-billing.js";
import { isPlayerOnePlanAccount, isPlayerOneTrialAccount } from "../../canon/player-one-plans.js";
import { isVoiceOnlyProvider } from "../../canon/player-one-voice.js";
import { providerConsumerLabel } from "../../canon/provider-account-subject.js";
import { accountUseOf, isLiveDiscoveredChatProvider } from "../../canon/routing-kinds.js";
import {
  curatedAutoModelRows,
  curatedProviderAccount,
  curatedProviderBillingFacts,
  curatedProviderIds,
} from "../../catalog/curated-models.js";
import { kindsServedByAccount } from "../../catalog/provider-offers.js";
import { accountKindForCredential } from "../account-plan-predicate.js";
import { isNonSecretApiKeyMarker } from "../model-auth-markers.js";
import { runsOnOllamaCloud } from "../ollama-defaults.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "../provider-id.js";
import { describeConnectionUnavailable } from "../providers/provider-access-message.js";
import { isRouterParentProvider } from "../providers/router-parent.js";
import { type TurnContextInput, refusalMayNameAccounts } from "../turn-use-scope.js";
import { accountUseRefusal, accountUseSubject, isRouterConnectionAccount } from "./account-use-refusal.js";
import { writeYesInStore, yesRecord, type YesSource } from "./account-yes.js";
import { evaluateStoredCredentialEligibility, isManagedInfrastructureCredential } from "./credential-state.js";
import { mayCredentialExtensionServe } from "./extension-ready.js";
import {
  accountOwnerBillingSetting,
  modelYesOf,
  resolveStoredProfileOwnerBilling,
  supportsOwnerBillingProvider,
} from "./owner-billing-read.js";
import type { AuthProfileStore } from "./types.js";
import {
  isProfileDisabledUpstream,
  isVirtualAccountCredential,
  virtualAccountServesModel,
  virtualProfilesNotServingModel,
} from "./virtual-account-fields.js";

/**
 * THE ONE READER of an account's place (routing experience): where the account
 * is placed for `kind`, or undefined when it never was (routable). Chat's place
 * is the old `accountPlace` field, kept as it was so a rollback reads it; every
 * other kind's is in `accountKindPlaces`. Nothing else reads either field. A kind
 * an account with stored places has no entry for is one it gained after they were
 * decided: the canon answers for it (`placeOfUnstoredKind`), held while it bills.
 * Once the instance keeps the operator's yes (`accountYesSince`), a use that bills
 * is automatic only with one recorded (canon `placeWithOperatorYes`).
 *
 * `provider` is the one the model runs on. A coding plan and the vendor's ordinary models can share one key, stored under
 * either name (`normalizeProviderIdForAuth`): a yes given to the plan covers the plan's models only, and with no yes the
 * use waits when either of them bills. A caller that asks about a model must name its provider: left out, the key is
 * judged as the provider it is stored under bills.
 *
 * A model that bills on an account that otherwise adds nothing to a bill ({@link modelBillsApart}) follows its account,
 * unless it still waits for a yes of its own ({@link modelWaitsForYes}). A plan that says it charges past its allowance
 * stays where it was: it is the same account.
 */
export function readAccountPlace(
  store: AuthProfileStore,
  profileId: string,
  kind: RoutableKind,
  modelId?: string,
  provider?: string,
): AccountPlace | undefined {
  // A call's lists are read under the account's Live calls use (canon `accountUseOf`).
  const use = accountUseOf(kind);
  const follows =
    modelBillsApart(store, profileId, modelId, provider) && !modelWaitsForYes(store, profileId, use, modelId, provider);
  const judged = follows ? undefined : modelId;
  const beforeYes = placeBeforeYes(store, profileId, use, judged);
  const yes = readAccountYes(store, profileId, use);
  return placeWithOperatorYes({
    place: beforeYes,
    yesKept: store.accountYesSince !== undefined,
    yes,
    // D-1130 + Astra review conservative ruling:
    // - For unplaced uses (including unplaced chat and gained non-chat kinds),
    //   take the MORE conservative of base credential billing and effective
    //   billing (`base || effective`): Flat rate/Free still never turn on
    //   unplaced keys, agent-cleared traces stay conservative, AND an explicit
    //   `pay_per_use` override on a virtual sign-in is held behind consent.
    // - Already-placed "routable" uses follow effective billing (Flat rate/Free
    //   clear their billing hold unless authoritative `paidExtra` is on).
    canBill: () =>
      !planSaysItChargesPast(store, profileId, use) &&
      (beforeYes === undefined
        ? storedProfileConservativeCanBill(store, profileId, judged) ||
          storedProfileCanBill(store, profileId, judged, provider)
        : yes
          ? storedProfileCanBill(store, profileId, judged, provider)
          : storedProfileCanBillEitherWay(store, profileId, judged, provider)),
  });
}

/**
 * Whether a plan that was on has said that use past its allowance bills. Where a provider's silence already counts as
 * able to bill (`PAID_EXTRA_PROVIDERS`), one never placed was held until it answered, so its first answer switches nothing
 * on: only a stored place or the operator's yes shows that it was on.
 */
function planSaysItChargesPast(store: AuthProfileStore, profileId: string, kind: RoutableKind): boolean {
  const credential = store.profiles?.[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  const heldInSilence = credentialDrawsPaidExtra({ provider: credential?.provider });
  return (
    paidExtraAnswered(credential) &&
    billingPhraseOfStoredProfile(store, profileId) === "plan_can_cost_extra" &&
    (!heldInSilence ||
      storedAccountPlace(store, profileId, kind) === "routable" ||
      readAccountYes(store, profileId, kind) !== undefined)
  );
}

/**
 * Whether the operator has this account on for a use: placed there, or never placed and held by nothing once their yes
 * is kept (a sign-in has no stored place). Not while the last step of adding it is open.
 */
export function accountIsOnFor(store: AuthProfileStore, profileId: string, kind: RoutableKind, provider?: string) {
  const place = readAccountPlace(store, profileId, kind, undefined, provider);
  const on = place === "routable" || (place === undefined && store.accountYesSince !== undefined);
  return on && !isPlaceStepOpen(store, profileId);
}

/** Whether this model can bill on an account that otherwise adds nothing to a bill. */
export function modelBillsApart(
  store: AuthProfileStore,
  profileId: string,
  modelId: string | undefined,
  provider?: string,
): boolean {
  return (
    modelId !== undefined &&
    store.profiles?.[profileId] !== undefined &&
    supportsOwnerBillingProvider(store.profiles[profileId].provider, store.profiles[profileId]) &&
    storedProfileCanBill(store, profileId, modelId, provider) &&
    !storedProfileCanBillEitherWay(store, profileId, undefined, provider)
  );
}

/** One a local Ollama passes on to Ollama Cloud: it keeps a yes of its own, also while its account is on. */
function isLocalOllamaCloudModel(store: AuthProfileStore, profileId: string, modelId: string | undefined): boolean {
  return runsOnOllamaCloud(modelId) && isKeylessStoredProfile(store, profileId);
}

/** Whether switching this account on also starts models set to Pay per use, so it is the operator's to do. */
export function startsPerUseModels(store: AuthProfileStore, profileId: string): boolean {
  return Object.entries(accountOwnerBillingSetting(store, profileId)?.models ?? {}).some(
    ([modelId, { mode }]) => mode === "pay_per_use" && !isLocalOllamaCloudModel(store, profileId, modelId),
  );
}

/**
 * Whether such a model still waits for the operator's yes for a use: on an account that isn't on for it, and one a local
 * Ollama passes on to Ollama Cloud. Where nobody set the model's billing, a yes to the account's use that was given to
 * uses that bill covers it.
 */
export function modelWaitsForYes(
  store: AuthProfileStore,
  profileId: string,
  kind: RoutableKind,
  modelId: string | undefined,
  provider?: string,
): boolean {
  if (!modelBillsApart(store, profileId, modelId, provider) || modelYesOf(store, profileId, modelId, kind)) {
    return false;
  }
  if (!isLocalOllamaCloudModel(store, profileId, modelId) && accountIsOnFor(store, profileId, kind, provider)) {
    return false;
  }
  const yes = readAccountYes(store, profileId, kind);
  const setForModel = findOwnerBillingModelEntry(accountOwnerBillingSetting(store, profileId), modelId) !== undefined;
  return setForModel || !yes || !phraseCanBill(yes.phrase);
}

/** The operator has a router's plain connection on. Whether it serves anything: `routing/plain-connection-serves.ts`. */
export function isPlainConnectionOn(store: AuthProfileStore, connectionProfileId: string): boolean {
  return store.accountPlace?.[connectionProfileId] === "routable";
}

/** The operator's yes recorded for an account's use, if any (canon `AccountYes`); a call's lists read Live calls'. */
export function readAccountYes(store: AuthProfileStore, profileId: string, kind: RoutableKind): AccountYes | undefined {
  return store.accountYes?.[profileId]?.[accountUseOf(kind)];
}

/** Whether one stored account can bill from its credential and catalogue alone (ignoring ownerBilling). */
function storedProfileBaseCanBill(store: AuthProfileStore, profileId: string, modelId?: string): boolean {
  const entry = store.profiles?.[profileId];
  if (!entry) {
    return true;
  }
  return phraseCanBill(
    billingPhraseOfRow({
      accountKind: accountKindForCredential(entry.provider, entry),
      keyless: isKeylessStoredProfile(store, profileId, modelId),
      chargedApart: credentialDrawsPaidExtra(entry),
    }),
  );
}

/**
 * Conservative billing check for unplaced uses and gained non-chat kinds:
 * takes `base || effective` so `Flat rate`/`Free` never turn on unplaced API
 * keys (D-1130) AND an explicit `pay_per_use` override on a virtual sign-in
 * still holds unplaced/gained uses behind operator consent.
 */
function storedProfileConservativeCanBill(store: AuthProfileStore, profileId: string, modelId?: string): boolean {
  return storedProfileBaseCanBill(store, profileId, modelId) || storedProfileCanBill(store, profileId, modelId);
}

/** The place the stored entries give, before the operator's yes is asked: the stored place, or the gained-kind answer. */
function placeBeforeYes(
  store: AuthProfileStore,
  profileId: string,
  kind: RoutableKind,
  modelId?: string,
): AccountPlace | undefined {
  const unstored = everyUseWaits(store, profileId) ? "not_routable" : undefined;
  if (kind === "chat") {
    return store.accountPlace?.[profileId] ?? unstored;
  }
  const record = store.accountKindPlaces?.[profileId];
  const stored = record?.places?.[kind] ?? unstored;
  if (stored !== undefined || !record) {
    return stored;
  }
  return placeOfUnstoredKind({
    hasStoredPlaces: true,
    canBill:
      !planSaysItChargesPast(store, profileId, kind) && storedProfileConservativeCanBill(store, profileId, modelId),
  });
}

/**
 * What is written for an account's place for `kind`, for the writers (a clear asks whether there is anything to
 * clear): the stored value alone, never the gained-kind answer `readAccountPlace` gives for a missing entry.
 */
export function storedAccountPlace(
  store: AuthProfileStore,
  profileId: string,
  kind: RoutableKind,
): AccountPlace | undefined {
  const use = accountUseOf(kind);
  return use === "chat" ? store.accountPlace?.[profileId] : store.accountKindPlaces?.[profileId]?.places?.[use];
}

/** Whether the last step of adding this account is still open: its uses that can bill are held off. */
export function isPlaceStepOpen(store: AuthProfileStore, profileId: string): boolean {
  return store.accountKindPlaces?.[profileId]?.stepOpenAt !== undefined;
}

/** Whether every use of this account waits for the operator's answer in the open step, one that cannot bill included. */
export function everyUseWaits(store: AuthProfileStore, profileId: string): boolean {
  return isPlaceStepOpen(store, profileId) && store.accountKindPlaces?.[profileId]?.everyUseWaits === true;
}

/** Whether coding harnesses leave this account alone while Chat on it is off (`AccountKindPlaces.harnessesWaitForChat`). */
export function harnessesWaitForChat(store: AuthProfileStore, profileId: string): boolean {
  return (
    store.accountKindPlaces?.[profileId]?.harnessesWaitForChat === true &&
    readAccountPlace(store, profileId, "chat") === "not_routable"
  );
}

/**
 * Whether the operator has still to say if this account is on a plan: an agent connected it, on a provider whose
 * accounts are on one unless declined, and every use of it waits for that answer.
 */
export function planQuestionOpen(authStore: AuthProfileStore, profileId: string): boolean {
  const credential = authStore.profiles?.[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  return (
    credential !== undefined &&
    everyUseWaits(authStore, profileId) &&
    curatedProviderAccount(credential.provider)?.planUnlessDeclined === true &&
    !authProfileOnPlan(credential) &&
    !authProfileDeclinedPlan(credential)
  );
}

/**
 * What is saved about this account being on a plan, for a key whose provider asks the operator: an account never
 * answered reads as it counts (`planUnlessDeclined`: on one). Undefined where nobody is asked, and while the question
 * is still open ({@link planQuestionOpen}).
 */
export function savedPlanAnswer(authStore: AuthProfileStore, profileId: string): boolean | undefined {
  const credential = authStore.profiles?.[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  if (
    credential?.type !== "api_key" ||
    isVirtualAccountCredential(credential) ||
    isPlayerOnePlanAccount(profileId) ||
    planQuestionOpen(authStore, profileId)
  ) {
    return undefined;
  }
  const account = curatedProviderAccount(credential.provider);
  if (account?.planUnlessDeclined === true) {
    return !authProfileDeclinedPlan(credential);
  }
  return account?.accountPlan === true ? authProfileOnPlan(credential) : undefined;
}

/**
 * The plan accounts that would cover each use of this account if it were not on a plan itself, by kind. The free trial
 * is no cover for chat: it gives way to the person's own account.
 */
export function planAccountsCovering(
  store: AuthProfileStore,
  profileId: string,
  now?: number,
): Partial<Record<RoutableKind, string[]>> {
  const coverage = planCoverage({ store, excludeProfileId: profileId, now });
  const routerParents = routerParentProfileIds(store.profiles ?? {});
  return Object.fromEntries(
    servedKindsOfStoredProfile(store, profileId).flatMap((kind) => {
      const ids = (coverage.get(kind) ?? []).filter(
        (id) => !routerParents.has(id) && !(kind === "chat" && isPlayerOneTrialAccount(id)),
      );
      return ids.length > 0 ? [[kind, ids]] : [];
    }),
  );
}

/** The kinds a stored account serves: a key every kind its provider offers, a sign-in the kinds a plan runs. */
export function servedKindsOfStoredProfile(store: AuthProfileStore, profileId: string): RoutableKind[] {
  const credential = store.profiles?.[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  // A sign-in held on a computer serves no kind of Arc's: only its own harness's agents use it.
  // Platform-managed infrastructure credentials (e.g. the platform Groq key for voice transcription)
  // are never operator chat/media accounts: transcription reads them directly, never through routing.
  if (!credential || credential.type === "machine" || isManagedInfrastructureCredential(credential)) {
    return [];
  }
  // Virtual accounts backed by a VirtualAccountAdapter declare the exact kinds
  // they can serve over their adapter wire (`credential.servedKinds`).
  if (isVirtualAccountCredential(credential)) {
    return [...credential.servedKinds];
  }
  const signIn = credential.type === "oauth" || credential.type === "token";
  const kinds = kindsServedByAccount({
    provider: credential.provider,
    signIn,
  });
  // A router connection never makes images itself: they go out on its copies (each with its own served kinds), and
  // the image dispatcher skips the connection (`isRouterParentProvider`). Its card and placement say the same.
  return kinds.includes("image-generation") && isRouterConnectionProfile(store, profileId)
    ? kinds.filter((kind) => kind !== "image-generation")
    : kinds;
}

/**
 * Whether this stored account is a router connection: a copy names it (`via.connectionProfileId`), or its provider is
 * a router parent (`isRouterParentProvider`, which also answers before the router's first sync, with no copies yet).
 */
function isRouterConnectionProfile(store: AuthProfileStore, profileId: string): boolean {
  const credential = store.profiles?.[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  if (!credential || isVirtualAccountCredential(credential)) {
    return false;
  }
  return isRouterConnectionAccount(store, profileId) || isRouterParentProvider(credential.provider);
}

/** The accounts a provider has in the store, in store order. */
export function profileIdsOfProvider(store: AuthProfileStore, provider: string): string[] {
  const providerKey = normalizeProviderIdForAuth(provider);
  return Object.entries(store.profiles ?? {})
    .filter(([, credential]) => normalizeProviderIdForAuth(credential.provider) === providerKey)
    .map(([profileId]) => profileId);
}

/**
 * The kind of one stored account ("api", "subscription" or "included"), or undefined when the rule has no answer. For a
 * model of `provider`, when that provider runs on this account's key (a coding plan on the vendor's ordinary key).
 */
export function accountKindOfStoredProfile(
  store: AuthProfileStore,
  profileId: string,
  modelId?: string,
  provider?: string,
): AccountKind | undefined {
  const credential = store.profiles?.[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  if (!credential) {
    return undefined;
  }
  const sharesKey =
    provider !== undefined && normalizeProviderIdForAuth(provider) === normalizeProviderIdForAuth(credential.provider);
  return accountKindForCredential(
    sharesKey ? normalizeProviderId(provider) : credential.provider,
    credential,
    accountOwnerBillingSetting(store, profileId),
    modelId,
  );
}

/**
 * Whether a provider has chat models: it is not the voice-only provider, and
 * either the catalogue lists chat rows for it or has no file for it (a custom
 * endpoint the operator added, which serves chat).
 */
export function providerServesChat(provider: string): boolean {
  const normalized = provider.trim().toLowerCase();
  // A sign-in held on a computer serves only its own harness, never chat through Arc (canon `machine-sign-in.ts`).
  if (isVoiceOnlyProvider(provider) || isMachineSignInProvider(normalized)) {
    return false;
  }
  return (
    isLiveDiscoveredChatProvider(normalized) ||
    curatedAutoModelRows(provider).length > 0 ||
    curatedProviderBillingFacts(normalized) === undefined
  );
}

/**
 * Accounts that could serve at all: used in Arc (`account-use.ts` `accountUseRefusal`, the one decider), an installed
 * extension/adapter and a credential that is not expired or malformed.
 */
function servingProfileIds(store: AuthProfileStore, provider: string, now: number): string[] {
  return profileIdsOfProvider(store, provider).filter((profileId) => {
    if (accountUseRefusal(store, profileId) || isProfileDisabledUpstream(store, profileId)) {
      return false;
    }
    const credential = store.profiles[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
    if (!mayCredentialExtensionServe(credential)) {
      return false;
    }
    const eligibility = evaluateStoredCredentialEligibility({ credential, now });
    return eligibility.eligible;
  });
}

/**
 * The verdict for each account of one provider that could serve, keyed by
 * profile id: the stored place, nothing else.
 */
export function resolveProviderAccountRoutability(params: {
  store: AuthProfileStore;
  provider: string;
  kind: RoutableKind;
  modelId?: string;
  now?: number;
}): Map<string, AccountRoutability> {
  const now = params.now ?? Date.now();
  const verdicts = new Map<string, AccountRoutability>();
  for (const profileId of servingProfileIds(params.store, params.provider, now)) {
    verdicts.set(
      profileId,
      resolveAccountRoutability({
        kind: params.kind,
        place: readAccountPlace(params.store, profileId, params.kind, params.modelId, params.provider),
      }),
    );
  }
  return verdicts;
}

/**
 * Who chose the account's provider (Frank, 2026-11-14: "any other part of the
 * automatic system cannot use non-routable models by its own choice"):
 * `automatic`, Player One by itself from a kind's list; `on-purpose`, a call
 * that names the model or the account; `allowed`, a model the operator allowed
 * that Player One chose by itself, which a kept-out account serves only if it
 * cannot bill (Frank, 2026-11-16: allowing a model is not the yes for an
 * account that bills).
 */
export type AccountUse = "automatic" | "on-purpose" | "allowed";

/**
 * A key pick for a kind refused because Player One chose the provider by itself and every account it could take is
 * kept out of the kind (`partitionRoutableProfiles`): the provider access seam's `kept-out`, as an error the walks
 * record and pass over like any other provider that cannot serve.
 */
export class AccountKeptOutError extends Error {
  readonly reason = "kept-out" as const;
  readonly provider: string;
  readonly kind: RoutableKind;
  constructor(provider: string, kind: RoutableKind) {
    // The provider access seam's own words for `kept-out`, so every refusal of the kind reads the same.
    super(describeConnectionUnavailable(provider, "kept-out"));
    this.name = "AccountKeptOutError";
    this.provider = provider;
    this.kind = kind;
  }
}

/**
 * The accounts of a provider that may be picked by themselves, plus the ones
 * kept out and why. `named` accounts (the user's own pin for a chat) are chosen
 * on purpose and always stay. When nothing in the order is routable:
 *
 * 1. the routable accounts among `outside` that serve the kind answer: the
 *    provider's usable accounts a stale stored order leaves out, as the caller
 *    found and ordered them (`resolveAuthProfileOrderForUse`), so a kept-out
 *    key never serves while a routable account could;
 * 2. else an `automatic` use gets nothing, and `refused` says it was the
 *    kept-out accounts that stopped it (the caller words it as the provider
 *    access seam's `kept-out`);
 * 3. else the order is returned whole: the order of a provider a choice on
 *    purpose already named (a pin on one of its models), which may use it. A
 *    caller that does not say who chose (chat's account picks, which sit
 *    behind the router's and the walk's own judging) gets this too.
 *
 * `only` narrows the accounts step 1 may add to those the call can carry (an
 * API-key-only call), as the order was narrowed before it came here.
 */
export function partitionRoutableProfiles(params: {
  store: AuthProfileStore;
  provider: string;
  kind: RoutableKind;
  /** Optional model id on `provider` for per-model owner billing checks. */
  modelId?: string;
  /** The order to filter, as `resolveAuthProfileOrder` built it. */
  order: readonly string[];
  named?: readonly string[];
  /** The account named for the call is switched off (`named-account-off.ts`): no kept-out account serves in its place. */
  namedOff?: boolean;
  use?: AccountUse;
  /** The provider's usable accounts the order leaves out, in the order to try them. Absent: none is considered. */
  outside?: readonly string[];
  only?: (profileId: string) => boolean;
  /**
   * Optional set of accounts belonging to the turn's active pool (or lazy reader resolved only when a refusal is
   * built); narrows which accounts are named in `onlyWhenPicked` refusal wording without changing which account is
   * chosen or refused.
   */
  visibleAccounts?: ReadonlySet<string> | (() => ReadonlySet<string> | undefined);
  now?: number;
}): {
  routable: string[];
  keptOut: Array<{ profileId: string; reason: NotRoutableReason }>;
  refused?: true;
  /** The refusal was "only when you pick it is never a fallback" (T-1207), with what to say. */
  onlyWhenPicked?: OnlyWhenPickedRefusal;
} {
  const verdicts = resolveProviderAccountRoutability({
    store: params.store,
    provider: params.provider,
    kind: params.kind,
    ...(params.modelId ? { modelId: params.modelId } : {}),
    now: params.now,
  });
  const named = new Set(params.named ?? []);
  const routable: string[] = [];
  const keptOut: Array<{ profileId: string; reason: NotRoutableReason }> = [];
  // An account off in Arc or paused in its router serves nothing, named or not: it leaves the order before any place.
  const order = params.order.filter(
    (profileId) => !accountUseRefusal(params.store, profileId) && !isProfileDisabledUpstream(params.store, profileId),
  );
  for (const profileId of order) {
    let verdict = verdicts.get(profileId);
    if (!verdict) {
      const cred = params.store.profiles?.[profileId];
      if (
        cred &&
        mayCredentialExtensionServe(cred) &&
        evaluateStoredCredentialEligibility({ credential: cred, now: params.now }).eligible
      ) {
        verdict = resolveAccountRoutability({
          kind: params.kind,
          place: readAccountPlace(params.store, profileId, params.kind, params.modelId, params.provider),
        });
      }
    }
    if (!verdict || verdict.routable || named.has(profileId)) {
      routable.push(profileId);
    } else {
      keptOut.push({ profileId, reason: verdict.reason });
    }
  }
  if (routable.length > 0) {
    return { routable, keptOut };
  }
  const inOrder = new Set(order);
  const outside = (params.outside ?? []).filter(
    (profileId) =>
      !inOrder.has(profileId) &&
      verdicts.get(profileId)?.routable === true &&
      (params.only?.(profileId) ?? true) &&
      servedKindsOfStoredProfile(params.store, profileId).includes(params.kind),
  );
  if (outside.length > 0) {
    return { routable: outside, keptOut };
  }
  if (params.use === "automatic") {
    return { routable: [], keptOut, refused: true };
  }
  // "Only when you pick it" is never a fallback (Frank, 7 Dec 12:55, T-1207): while an account of the provider is
  // placed for the kind, usable or not, its kept-out siblings serve nothing but their own pick (`named`).
  const onlyWhenPicked = onlyWhenPickedRefusal({
    store: params.store,
    provider: params.provider,
    kind: params.kind,
    ...(params.modelId ? { modelId: params.modelId } : {}),
    keptOut: order,
    ...(params.visibleAccounts ? { visibleAccounts: params.visibleAccounts } : {}),
  });
  if (onlyWhenPicked) {
    return { routable: [], keptOut, refused: true, onlyWhenPicked };
  }
  if (params.namedOff) {
    return { routable: [], keptOut };
  }
  if (params.use === "allowed") {
    // A row the operator allowed, chosen by itself: only a kept-out account that cannot bill may serve it.
    const free = order.filter(
      (profileId) => !storedProfileCanBillEitherWay(params.store, profileId, params.modelId, params.provider),
    );
    return free.length > 0 ? { routable: free, keptOut } : { routable: [], keptOut, refused: true };
  }
  return { routable: [...order], keptOut: [] };
}

/**
 * The accounts of `provider` placed for `kind` (and serving `modelId`), read over EVERY stored account of the
 * provider: off in Arc, cooling, expired or uninstalled included. Only the place is read (with the operator's yes,
 * `readAccountPlace`), so an account switched off in Arc still counts as the one the operator placed.
 */
export function placedAccountsForKind(params: {
  store: AuthProfileStore;
  provider: string;
  kind: RoutableKind;
  modelId?: string;
}): string[] {
  return profileIdsOfProvider(params.store, params.provider).filter((profileId) => {
    if (!servedKindsOfStoredProfile(params.store, profileId).includes(params.kind)) {
      return false;
    }
    if (params.modelId && !virtualAccountServesModel(params.store.profiles[profileId], params.modelId)) {
      return false;
    }
    return resolveAccountRoutability({
      kind: params.kind,
      place: readAccountPlace(params.store, profileId, params.kind, params.modelId, params.provider),
    }).routable;
  });
}

/** A model pick refused because the accounts left could serve it only as a fallback (T-1207). */
export type OnlyWhenPickedRefusal = {
  code: "only_when_picked";
  kind: RoutableKind;
  /** The accounts placed for the kind, none of which can serve now. */
  placed: string[];
  /** The "only when you pick it" accounts that are never their fallback. */
  keptOut: string[];
  /** Pool-scoped subset of `placed` eligible to be named in refusal wording; absent when unscoped. */
  namedPlaced?: string[];
  /** Pool-scoped subset of `keptOut` eligible to be named in refusal wording; absent when unscoped. */
  namedKeptOut?: string[];
};

/**
 * THE ONE DECIDER of "only when you pick it is never a fallback" (Frank, 7 Dec 12:55, T-1207). A model picked without
 * naming an account may use a provider's kept-out accounts only when no account of the provider is placed for the
 * kind at all (the provider's only way in, Frank's 14 Nov "if the user picks it it's ok"). While one is placed, off in
 * Arc, cooling or unusable, the kept-out accounts are its fallback, which they never are: refused. Only a pick of the
 * account itself (`model@profile`, the picker's account row) uses it. `keptOut` is the candidates that would serve;
 * answers undefined when none is kept out or nothing is placed.
 *
 * When `visibleAccounts` names the turn's active pool, the refusal decision stays install-wide (so no account choice or
 * refusal changes), while `namedPlaced` and `namedKeptOut` keep the refusal wording inside the turn's pool so it never
 * names another pool's account.
 */
export function onlyWhenPickedRefusal(params: {
  store: AuthProfileStore;
  provider: string;
  kind: RoutableKind;
  modelId?: string;
  keptOut: readonly string[];
  visibleAccounts?: ReadonlySet<string> | (() => ReadonlySet<string> | undefined);
}): OnlyWhenPickedRefusal | undefined {
  const keptOut = params.keptOut.filter(
    (profileId) =>
      resolveAccountRoutability({
        kind: params.kind,
        place: readAccountPlace(params.store, profileId, params.kind, params.modelId, params.provider),
      }).routable === false,
  );
  if (keptOut.length === 0) {
    return undefined;
  }
  // Every placed account counts, one the call can't carry too (a sign-in on a key-only call): the rule is "placed for
  // the kind, usable or not".
  const placed = placedAccountsForKind({
    store: params.store,
    provider: params.provider,
    kind: params.kind,
    ...(params.modelId ? { modelId: params.modelId } : {}),
  }).filter((profileId) => !keptOut.includes(profileId));
  if (placed.length === 0) {
    return undefined;
  }
  const visible = typeof params.visibleAccounts === "function" ? params.visibleAccounts() : params.visibleAccounts;
  return {
    code: "only_when_picked",
    kind: params.kind,
    placed,
    keptOut,
    ...(visible ? { namedPlaced: placed.filter((id) => visible.has(id)) } : {}),
    ...(visible ? { namedKeptOut: keptOut.filter((id) => visible.has(id)) } : {}),
  };
}

/**
 * The refusal in plain words, by the accounts' labels: why the placed account can't serve, and that the other is used
 * only when picked. "xAI (me@) is switched off in Arc. xAI (API key) is used for chat only when you pick it, …"
 * When the refusal is pool-scoped (`namedPlaced` / `namedKeptOut`), only accounts in the turn's pool are named.
 */
/** What an outsider is told when "only when you pick it" leaves nothing to fall back on: the reason alone. */
const ONLY_WHEN_PICKED_FOR_OUTSIDER = "This isn't used automatically in this chat.";
const ONLY_WHEN_PICKED_FOR_OUTSIDER_CHAT = "This model isn't used automatically in this chat.";

export function onlyWhenPickedMessage(
  store: AuthProfileStore,
  refusal: OnlyWhenPickedRefusal,
  turn?: TurnContextInput,
): string {
  // Worded for whoever reads it (T-1207 Done Gate), the turn joined with the run's scope as the doors judge it: an
  // outsider's turn, an unknown one, or a sandboxed session is told the reason only, never the operator's account
  // labels, the picker or the Used for panel, which only the operator can use.
  if (!refusalMayNameAccounts(turn)) {
    return refusal.kind === "chat" ? ONLY_WHEN_PICKED_FOR_OUTSIDER_CHAT : ONLY_WHEN_PICKED_FOR_OUTSIDER;
  }
  const placedId = (refusal.namedPlaced ?? refusal.placed)[0];
  const keptOutId = (refusal.namedKeptOut ?? refusal.keptOut)[0];
  const kind = refusal.kind === "chat" ? "chat" : "this";
  const why = placedId
    ? (() => {
        const placedName = accountUseSubject(store, placedId);
        return accountUseRefusal(store, placedId)
          ? `${placedName} is switched off in Arc.`
          : `${placedName} can't serve this right now.`;
      })()
    : undefined;
  if (!keptOutId) {
    if (why) {
      return `${why} Other accounts are used for ${kind} only when you pick them, so Arc won't fall back to them.`;
    }
    return `No account in this chat's account pool is set to serve ${kind} automatically, so Arc won't fall back to accounts that are used only when you pick them.`;
  }
  const otherName = accountUseSubject(store, keptOutId);
  const prefix = why ? `${why} ` : "";
  // Labels only, never a profile id (an id can hold an email), and no ready-made pick: a pay-per-use account is the
  // operator's own choice (D-1206, 7 Dec 00:14). The model picker chooses a model, never an account, so it isn't named.
  return (
    `${prefix}${otherName} is used for ${kind} only when you pick it, so Arc won't fall back to it.` +
    ` To let Arc use it, switch ${kind === "chat" ? "Chat" : "it"} on in its Used for panel under Admin → Accounts & Pools.`
  );
}

/**
 * A provider's answer for an automatic choice. Kept out, `canBill` says whether any account that keeps it out can add
 * to a bill (canon `phraseCanBill`): an allowed model lifts only an account that cannot (canon `resolveRowRoutability`).
 */
export type ProviderRoutability =
  | { routable: true }
  | {
      routable: false;
      reason: NotRoutableReason;
      keptOut: string[];
      canBill: boolean;
      /** Every account that could serve is off in Arc (Use in Arc, T-1206): nothing lifts it, picked or allowed. */
      notUsedInArc?: true;
    };

/**
 * How one stored account (or one model on it) bills: explicit owner billing first, else its kind's phrase. `provider`
 * is the one the model runs on, when that is not the account's own ({@link accountKindOfStoredProfile}).
 */
export function billingPhraseOfStoredProfile(
  store: AuthProfileStore,
  profileId: string,
  modelId?: string,
  provider?: string,
): BillingPhrase {
  const resolvedOwner = resolveStoredProfileOwnerBilling(store, profileId, modelId);
  return billingPhraseOfRow({
    accountKind: accountKindOfStoredProfile(store, profileId, modelId, provider),
    keyless: isKeylessStoredProfile(store, profileId, modelId),
    // A plan account whose provider said usage past the plan bills (canon `PAID_EXTRA_METADATA_KEY`).
    chargedApart: credentialDrawsPaidExtra(store.profiles?.[profileId]),
    ...(resolvedOwner.mode !== "not_set" ? { ownerBilling: resolvedOwner.mode } : {}),
  });
}

/**
 * The account the operator's OK would allow for a kind, for a provider kept out of it: the first of the accounts that
 * keep it out that can bill, in store order. Undefined when the provider is not kept out or nothing there bills.
 */
export function needsOkAccountOf(
  store: AuthProfileStore,
  answer: ProviderRoutability,
  modelId?: string,
  provider?: string,
): string | undefined {
  return answer.routable
    ? undefined
    : answer.keptOut.find((profileId) => storedProfileCanBillEitherWay(store, profileId, modelId, provider));
}

/** Whether one stored account (or model on it) can add to a bill. Unknown accounts fail closed as able to bill. */
export function storedProfileCanBill(
  store: AuthProfileStore,
  profileId: string,
  modelId?: string,
  provider?: string,
): boolean {
  return store.profiles?.[profileId]
    ? phraseCanBill(billingPhraseOfStoredProfile(store, profileId, modelId, provider))
    : true;
}

/**
 * Whether a use with no yes behind it can bill: as the provider the key is stored under, or as the one the model runs
 * on. For an account that is kept out, so that allowing a plan's model never lifts a key that is switched off, and a
 * plan's key never serves the vendor's per-use models unasked. An account whose every use waits for the operator counts
 * as one that can, so allowing a model never lifts it either.
 */
export function storedProfileCanBillEitherWay(
  store: AuthProfileStore,
  profileId: string,
  modelId?: string,
  provider?: string,
): boolean {
  return (
    everyUseWaits(store, profileId) ||
    storedProfileCanBill(store, profileId, modelId) ||
    storedProfileCanBill(store, profileId, modelId, provider)
  );
}

/**
 * Whether Player One may pick this provider by itself: it has no account the
 * rule can judge (a keyless or local endpoint, one with no stored account), or
 * at least one of its accounts is routable. Only an account that serves the
 * kind has a say: a sign-in is no answer for a kind only a key serves (xAI's
 * SuperGrok beside a key kept out of transcription keeps the provider out).
 */
export function providerRoutability(params: {
  store: AuthProfileStore;
  provider: string;
  kind: RoutableKind;
  modelId?: string;
  /** The accounts of the pool the chat pays from: no other account has a say. Absent: every account of the provider. */
  poolAccounts?: ReadonlySet<string>;
  now?: number;
}): ProviderRoutability {
  // A fixture provider has no account to judge and is never used by itself (canon/fixture-providers.ts). It bills
  // nothing, so a model the operator allows of it is used automatically.
  if (isFixtureProvider(params.provider)) {
    return { routable: false, reason: "placed_not_routable", keptOut: [], canBill: false };
  }
  const verdicts = resolveProviderAccountRoutability(params);
  if (params.poolAccounts) {
    for (const profileId of verdicts.keys()) {
      if (!params.poolAccounts.has(profileId)) {
        verdicts.delete(profileId);
      }
    }
  }
  // An account serves a call's own lists as its Live calls use (canon `accountUseOf`).
  const use = accountUseOf(params.kind);
  let droppedRouterConnection = false;
  for (const profileId of verdicts.keys()) {
    const entry = params.store.profiles?.[profileId];
    const servesKind = servedKindsOfStoredProfile(params.store, profileId).includes(use);
    // Keep main's "serves the kind" filter: judge an unserved non-machine profile
    // only when it already has an explicit "routable" place for this kind, never
    // merely because ownerBilling exists or an unserved not_routable place was recorded.
    // Derived router accounts skip this escape hatch: when a derived account stops
    // serving a kind (e.g. an Antigravity twin that previously had a stale
    // image-generation place), its hidden stored place must not keep the provider
    // routable for that kind.
    // A router connection skips it too: a routable image place stored on it before it stopped serving images is
    // kept, but no longer counts.
    const hasExplicitRoutablePlace =
      entry?.type !== "machine" &&
      !isVirtualAccountCredential(entry) &&
      storedAccountPlace(params.store, profileId, use) === "routable" &&
      !isRouterConnectionProfile(params.store, profileId);
    if (!servesKind && !hasExplicitRoutablePlace) {
      verdicts.delete(profileId);
      droppedRouterConnection ||= use === "image-generation" && isRouterConnectionProfile(params.store, profileId);
    }
  }
  if (params.modelId && verdicts.size > 0) {
    const nonServing = virtualProfilesNotServingModel({
      profiles: params.store.profiles,
      profileIds: [...verdicts.keys()],
      modelId: params.modelId,
    });
    for (const profileId of nonServing) {
      verdicts.delete(profileId);
    }
    // Every remaining profile on this provider was filtered out because it does not serve `modelId`;
    // fail closed (`canBill: true`) so neither the keyless `{ routable: true }` branch nor an
    // operator `allowed` model switch can lift a model no profile serves.
    if (nonServing.length > 0 && verdicts.size === 0) {
      return { routable: false, reason: "placed_not_routable", keptOut: [], canBill: true };
    }
  }
  if (verdicts.size === 0) {
    // Accounts the provider has, all off in Arc, are no "nothing to judge": the provider is out, and fails closed as
    // able to bill so an allowed model cannot lift it (Use in Arc, T-1206).
    if (providerAccountsAllOffInArc(params.store, params.provider)) {
      return { routable: false, reason: "placed_not_routable", keptOut: [], canBill: true, notUsedInArc: true };
    }
    // Likewise when every stored account is off in Arc or paused in its router (`disabled_upstream`): never treat
    // that provider as keyless ("nothing to judge").
    const allAccounts = profileIdsOfProvider(params.store, params.provider);
    if (
      allAccounts.length > 0 &&
      allAccounts.every(
        (profileId) =>
          accountUseRefusal(params.store, profileId) !== undefined ||
          isProfileDisabledUpstream(params.store, profileId),
      )
    ) {
      return { routable: false, reason: "placed_not_routable", keptOut: [], canBill: true };
    }
    // A router connection asked for making images (its copies make them, never the connection) is no keyless endpoint
    // with nothing to judge: it fails closed, whatever place is still stored on it. Other kinds keep main's answer.
    if (droppedRouterConnection) {
      return { routable: false, reason: "placed_not_routable", keptOut: [], canBill: true };
    }
    return { routable: true };
  }
  const keptOut: string[] = [];
  let canBill = false;
  for (const [profileId, verdict] of verdicts) {
    if (verdict.routable) {
      return { routable: true };
    }
    keptOut.push(profileId);
    canBill ||= storedProfileCanBillEitherWay(params.store, profileId, params.modelId, params.provider);
  }
  return { routable: false, reason: "placed_not_routable", keptOut, canBill };
}

/**
 * The vendor's per-use provider whose models of `kind` run on a key stored as its coding plan's (`volcengine` on a
 * `volcengine-plan` key), or undefined for any other account. The key's own billing says nothing of those models.
 */
export function perUseProviderOnPlanKey(
  store: AuthProfileStore,
  profileId: string,
  kind: RoutableKind,
): string | undefined {
  const own = store.profiles?.[profileId]?.provider;
  if (!own) {
    return undefined;
  }
  const vendor = normalizeProviderIdForAuth(own);
  return vendor !== normalizeProviderId(own) &&
    !storedProfileCanBill(store, profileId) &&
    storedProfileCanBill(store, profileId, undefined, vendor) &&
    kindsServedByAccount({ provider: vendor, signIn: false }).includes(accountUseOf(kind))
    ? vendor
    : undefined;
}

/**
 * Whether the provider has accounts and every one of them is off in Arc. Every account counts, whatever kinds it serves:
 * an account off in Arc serves nothing, so a provider with only such accounts has nothing left to judge.
 */
export function providerAccountsAllOffInArc(store: AuthProfileStore, provider: string): boolean {
  const accounts = profileIdsOfProvider(store, provider);
  return accounts.length > 0 && accounts.every((profileId) => accountUseRefusal(store, profileId) !== undefined);
}

/**
 * Router parent connections (`cliproxy:default`) that have derived accounts in
 * the store (`metadata.routerDerivedFrom` pointing at them). Used only to keep
 * the parent router connection out of `accountUsedFor`'s display `coveredBy`
 * list once derived accounts represent the sign-ins behind it; `planCoverage`
 * itself keeps the parent so add-time placement stays conservative during a
 * restart window or when no derived sign-in inherits flat rate.
 */
function routerParentProfileIds(profiles: Readonly<Record<string, unknown>>): Set<string> {
  const parents = new Set<string>();
  for (const entry of Object.values(profiles)) {
    if (isVirtualAccountCredential(entry as AuthProfileStore["profiles"][string] | undefined)) {
      const via = (entry as { via: { connectionProfileId: string } }).via;
      const from = via.connectionProfileId.trim();
      if (from) {
        parents.add(from);
      }
    }
  }
  return parents;
}

/**
 * The plan accounts that cover each kind: a subscription or included account,
 * other than `excludeProfileId`, that serves the kind, is eligible or lapsed (a
 * sign-in that needs reconnecting is still the account the operator chose), is
 * on in Arc, is not switched off, and is routable for the kind. A cooling plan
 * account counts. A free provider is no plan and covers nothing, and the trial
 * never covers web search (an own key goes first). Profile ids in store order.
 */
export function planCoverage(params: {
  store: AuthProfileStore;
  excludeProfileId?: string;
  now?: number;
}): Map<RoutableKind, string[]> {
  const now = params.now ?? Date.now();
  const covered = new Map<RoutableKind, string[]>();
  for (const [profileId, credential] of Object.entries(params.store.profiles ?? {})) {
    if (profileId === params.excludeProfileId) {
      continue;
    }
    const kind = accountKindOfStoredProfile(params.store, profileId);
    if (kind !== "subscription" && kind !== "included") {
      continue;
    }
    if (isOperatorDisableActive(params.store.operatorDisabled?.[profileId], now)) {
      continue;
    }
    if (accountUseRefusal(params.store, profileId) !== undefined) {
      continue;
    }
    if (isProfileDisabledUpstream(params.store, profileId)) {
      continue;
    }
    const eligibility = evaluateStoredCredentialEligibility({ credential, now });
    if (!eligibility.eligible && eligibility.reasonCode !== "expired") {
      continue;
    }
    for (const served of servedKindsOfStoredProfile(params.store, profileId)) {
      const givesWay = served === "web-search" && isPlayerOneTrialAccount(profileId);
      if (givesWay || readAccountPlace(params.store, profileId, served) === "not_routable") {
        continue;
      }
      covered.set(served, [...(covered.get(served) ?? []), profileId]);
    }
  }
  return covered;
}

/** The kinds a plan covers ({@link planCoverage}): what the add-time rule asks, for each kind. */
export function planCoveredKinds(params: {
  store: AuthProfileStore;
  excludeProfileId?: string;
  now?: number;
}): Set<RoutableKind> {
  return new Set(planCoverage(params).keys());
}

/** Whether a plan account, other than `excludeProfileId`, serves chat: the phase 1 question, one kind of {@link planCoveredKinds}. */
export function otherPlanAccountServesChat(params: {
  store: AuthProfileStore;
  excludeProfileId?: string;
  now?: number;
}): boolean {
  return planCoveredKinds(params).has("chat");
}

/**
 * The kinds each stored account serves now that its stored places have no entry for, while it can bill: the kinds it
 * gained after its places were decided, held until the operator's yes (canon `placeOfUnstoredKind`). For the boot
 * census, which says how many there are on an instance. Chat keeps its own field and is never counted.
 */
export function gainedBillingKinds(
  store: AuthProfileStore,
): Array<{ profileId: string; provider: string; kinds: RoutableKind[] }> {
  return Object.entries(store.profiles ?? {}).flatMap(([profileId, credential]) => {
    const record = store.accountKindPlaces?.[profileId];
    if (!record || !storedProfileCanBill(store, profileId)) {
      return [];
    }
    const kinds = servedKindsOfStoredProfile(store, profileId).filter(
      (kind) => kind !== "chat" && record.places?.[kind] === undefined,
    );
    return kinds.length > 0 ? [{ profileId, provider: credential.provider, kinds }] : [];
  });
}

/**
 * Whether a stored API key is a local endpoint's stand-in: it bills nothing. Asked about a model, it is false for one the
 * endpoint passes on to Ollama Cloud, which bills whatever the key here says.
 */
export function isKeylessStoredProfile(store: AuthProfileStore, profileId: string, modelId?: string): boolean {
  if (runsOnOllamaCloud(modelId)) {
    return false;
  }
  const credential = store.profiles?.[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  return (
    credential?.type === "api_key" && typeof credential.key === "string" && isNonSecretApiKeyMarker(credential.key)
  );
}

/**
 * The kinds a plan covers for an account being added. The free trial gives way to the person's own account, so it does
 * not count for chat where the last step of adding asks them (`asks`): chat is proposed on there, and held until they
 * confirm it. An add with no such step counts the trial, so it never makes a key that bills automatic by itself.
 */
function planCoveredKindsForNewAccount(params: {
  store: AuthProfileStore;
  profileId: string;
  asks: boolean;
  now?: number;
}): Set<RoutableKind> {
  const coverage = planCoverage({ store: params.store, excludeProfileId: params.profileId, now: params.now });
  if (params.asks && coverage.get("chat")?.every((profileId) => isPlayerOneTrialAccount(profileId))) {
    coverage.delete("chat");
  }
  return new Set(coverage.keys());
}

/**
 * Where a newly added account goes, for each kind it serves (canon
 * `placementsForNewAccount`), read from the store the account was just written
 * to. With `holdBillingUses`, a use that can bill is held off until the last
 * step of adding confirms it.
 */
export function newAccountPlacements(params: {
  store: AuthProfileStore;
  profileId: string;
  holdBillingUses?: boolean;
  now?: number;
}): NewAccountPlacement[] {
  const credential = params.store.profiles?.[params.profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  if (!credential) {
    return [];
  }
  const accountKind = accountKindForCredential(credential.provider, credential);
  return placementsForNewAccount({
    accountKind,
    keyless: isKeylessStoredProfile(params.store, params.profileId),
    chargedApart: credentialDrawsPaidExtra(credential),
    servedKinds: servedKindsOfStoredProfile(params.store, params.profileId),
    planCoveredKinds: planCoveredKindsForNewAccount({
      store: params.store,
      profileId: params.profileId,
      asks: params.holdBillingUses === true,
      now: params.now,
    }),
    holdBillingUses: params.holdBillingUses === true,
  });
}

/**
 * Store a newly added API key's places, one for each kind it serves, decided
 * once. Mutates the store in hand (the writer holds the lock). A key that
 * already has a place is left as it is: the add is a reconnect. Returns the
 * placements written. A use the add switches on records the operator's yes
 * only when the caller says the add is the operator's (`yes`): the gateway's
 * connect for the operator's own connection, the command line's and the setup
 * flows' adds. Any other add (a plugin through the SDK, the managed platform
 * key) records none, so a use of it that bills waits for the operator's OK.
 * With `holdEveryUse` every use waits for the operator's answer in the last
 * step, one that cannot bill included: how the account bills is theirs to say.
 */
export function writeNewAccountPlacements(params: {
  store: AuthProfileStore;
  profileId: string;
  holdBillingUses?: boolean;
  holdEveryUse?: boolean;
  /** The add is the operator's own: the uses it switches on carry their yes. */
  yes?: YesSource;
  now?: number;
}): NewAccountPlacement[] {
  const { store, profileId } = params;
  if (store.accountPlace?.[profileId] !== undefined || store.accountKindPlaces?.[profileId] !== undefined) {
    return [];
  }
  const placements = newAccountPlacements(params);
  const places: Partial<Record<Exclude<RoutableKind, "chat">, AccountPlace>> = {};
  let chatPlace: AccountPlace = "routable";
  for (const placement of placements) {
    const place = params.holdEveryUse ? "not_routable" : placement.place;
    if (placement.kind === "chat") {
      chatPlace = place;
    } else {
      places[placement.kind] = place;
    }
  }
  const stepOpen =
    params.holdEveryUse === true ||
    lastStepIsOpen({
      placements,
      holdBillingUses: params.holdBillingUses === true,
      routerConnection: isRouterConnectionProfile(store, profileId),
    });
  store.accountPlace = { ...store.accountPlace, [profileId]: chatPlace };
  store.accountKindPlaces = {
    ...store.accountKindPlaces,
    [profileId]: {
      places,
      ...(stepOpen ? { stepOpenAt: params.now ?? Date.now() } : {}),
      ...(params.holdEveryUse ? { everyUseWaits: true as const } : {}),
      settledAt: params.now ?? Date.now(),
    },
  };
  if (params.yes && !params.holdEveryUse) {
    const source = { ...params.yes, now: params.yes.now ?? params.now ?? Date.now() };
    const phrase = billingPhraseOfStoredProfile(store, profileId);
    for (const placement of placements) {
      if (placement.place === "routable") {
        writeYesInStore(store, profileId, placement.kind, yesRecord(source, phrase));
      }
    }
  }
  return placements;
}

/** What a page or a tool says about one stored account's place for a kind. */
export type ProfileKindRoutability = {
  kind: RoutableKind;
  /** Where the account was placed for this kind, when it was. */
  place?: AccountPlace;
  routable: boolean;
  reason?: NotRoutableReason;
  /** The account is off in Arc (Use in Arc, T-1206): it serves nothing, picked or not, whatever its place. */
  notUsedInArc?: true;
};

/** One account's verdict as an automatic choice for `kind` reads it: its stored place for the kind. */
export function profileRoutabilityOfKind(params: {
  store: AuthProfileStore;
  profileId: string;
  kind: RoutableKind;
  modelId?: string;
  /** The provider the model runs on ({@link readAccountPlace}). */
  provider?: string;
}): ProfileKindRoutability | undefined {
  if (!params.store.profiles?.[params.profileId]) {
    return undefined;
  }
  const place = readAccountPlace(params.store, params.profileId, params.kind, params.modelId, params.provider);
  if (accountUseRefusal(params.store, params.profileId)) {
    return {
      kind: params.kind,
      ...(place ? { place } : {}),
      routable: false,
      reason: "placed_not_routable",
      notUsedInArc: true,
    };
  }
  if (isProfileDisabledUpstream(params.store, params.profileId)) {
    return {
      kind: params.kind,
      ...(place ? { place } : {}),
      routable: false,
      reason: "placed_not_routable",
    };
  }
  const verdict = resolveAccountRoutability({ kind: params.kind, place });
  return {
    kind: params.kind,
    ...(place ? { place } : {}),
    routable: verdict.routable,
    ...(verdict.routable ? {} : { reason: verdict.reason }),
  };
}

/** What a page or a tool says about one stored account's place for chat. */
export type ProfileChatRoutability = Omit<ProfileKindRoutability, "kind">;

/** One account's verdict as an automatic choice for chat reads it: its stored place. */
export function chatRoutabilityOfProfile(params: {
  store: AuthProfileStore;
  profileId: string;
}): ProfileChatRoutability | undefined {
  const answer = profileRoutabilityOfKind({ ...params, kind: "chat" });
  if (!answer) {
    return undefined;
  }
  const { kind: _kind, ...rest } = answer;
  return rest;
}

/** One row of an account's Used for answer: a kind it serves, where it is placed, and how the use bills. */
export type AccountUsedForRow = {
  kind: RoutableKind;
  /** Where the account is placed for the kind now: the stored place, routable when never stored. */
  place: AccountPlace;
  /** Whether the account is used automatically for the kind (place is routable). */
  routable: boolean;
  /** How the use bills. */
  phrase: BillingPhrase;
  /** The phrase can add to a bill. */
  canBill: boolean;
  /** Models of the account set to Pay per use start with the use ({@link startsPerUseModels}). */
  startsPerUseModels?: true;
  /** What the default proposes for the kind, for the last step of adding while its uses that can bill are held. */
  proposed?: AccountPlace;
  /** The use is held off until the last step of adding confirms it. */
  held?: true;
  /** The last step is open beside the free trial, which ends once this account is on for chat. */
  endsTrial?: true;
  reason?: NotRoutableReason;
  /** The level of the rule that decided the row (canon `DecidingLevel`): the account's place, or nothing above it. */
  decidedBy?: Extract<DecidingLevel, "account" | "nothing">;
  /**
   * Why a use is off, for the page's words: the last step of adding holds it,
   * a plan account covers the kind (`coveredBy` names which), or it was placed
   * off and no plan covers the kind.
   */
  why?: UsedForWhy;
  /** The plan accounts that cover the kind, when `why` is `plan_covers`. */
  coveredBy?: string[];
  /** The operator's yes to this use, when one is recorded: who, when, from where and how it billed then. */
  allowed?: AccountYes;
  /**
   * The plan whose models run on this key and are used automatically for the kind, while the key's other models bill
   * per use and wait for a yes. For the page's words and switch only: `routable`, `phrase` and `canBill` stay the
   * key's own, and every check of a yes reads those.
   */
  planInUse?: PlanInUse;
  /**
   * The key is stored as this plan's, and the vendor's per-use models on it have no yes: switching the use on asks
   * about those apart, since the row itself cannot bill.
   */
  perUseAsk?: { plan: string };
};

/** A plan that runs on a key stored under the vendor's ordinary provider: its provider id and the name people see. */
export type PlanInUse = { provider: string; label: string };

/** The plan of {@link AccountUsedForRow.planInUse} for one account and kind, if one is in use. */
function planInUseOnKey(store: AuthProfileStore, profileId: string, kind: RoutableKind): PlanInUse | undefined {
  const own = store.profiles?.[profileId]?.provider;
  if (!own || !readAccountYes(store, profileId, kind)) {
    return undefined;
  }
  const provider = curatedProviderIds().find(
    (id) =>
      normalizeProviderId(id) !== normalizeProviderId(own) &&
      normalizeProviderIdForAuth(id) === normalizeProviderIdForAuth(own) &&
      kindsServedByAccount({ provider: id, signIn: false }).includes(kind) &&
      !storedProfileCanBill(store, profileId, undefined, id) &&
      readAccountPlace(store, profileId, kind, undefined, id) === "routable",
  );
  return provider ? { provider, label: providerConsumerLabel(provider) } : undefined;
}

/**
 * Why a use is off: the last step of adding holds it; it can bill and waits for the operator's OK (placed, or never
 * placed, but with no recorded yes, or gained after its places were stored); a plan covers the kind; or it was placed
 * off. Stored nowhere: the page's words read it.
 */
export const USED_FOR_WHYS = ["held", "needs_ok", "plan_covers", "placed_off", "not_used_in_arc"] as const;
export type UsedForWhy = (typeof USED_FOR_WHYS)[number];

/**
 * The Used for answer for one account: a row for each kind it serves, in the
 * canon's order. While the last step of adding is open, `proposed` says what
 * the default proposes for each use that is held, so the step can show its
 * switches already set; `held` marks the uses that bill. The page draws the
 * rows and derives none of them.
 */
export function accountUsedFor(params: {
  store: AuthProfileStore;
  profileId: string;
  now?: number;
}): AccountUsedForRow[] | undefined {
  const { store, profileId } = params;
  const credential = store.profiles?.[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  if (!credential) {
    return undefined;
  }
  const stepOpen = isPlaceStepOpen(store, profileId);
  const ownPhrase = billingPhraseOfStoredProfile(store, profileId);
  const proposals = stepOpen
    ? new Map(
        newAccountPlacements({ store, profileId, holdBillingUses: true, now: params.now }).map((entry) => [
          entry.kind,
          entry.proposed,
        ]),
      )
    : undefined;
  const endsTrial = stepOpen && Object.keys(store.profiles).some((id) => isPlayerOneTrialAccount(id));
  const coverage = planCoverage({ store, excludeProfileId: profileId, now: params.now });
  const routerParents = routerParentProfileIds(store.profiles ?? {});
  // An account off in Arc is used for nothing, automatically or not (T-1207: `used_for` said "used automatically"
  // beside an off switch). Its place is kept and shown, so turning it back on finds it as it was.
  const offInArc = accountUseRefusal(store, profileId) !== undefined;
  return servedKindsOfStoredProfile(store, profileId).map((kind) => {
    const place = readAccountPlace(store, profileId, kind) ?? "routable";
    const yes = readAccountYes(store, profileId, kind);
    // A plan's key the person also allowed for the vendor's per-use models bills for those.
    const phrase =
      yes && phraseCanBill(yes.phrase) && place === "routable" && perUseProviderOnPlanKey(store, profileId, kind)
        ? yes.phrase
        : ownPhrase;
    const canBill = phraseCanBill(phrase);
    const placeVerdict = resolveAccountRoutability({ kind, place });
    const verdict: AccountRoutability =
      offInArc && placeVerdict.routable ? { routable: false, reason: "placed_not_routable" } : placeVerdict;
    const proposed = proposals?.get(kind);
    const held =
      stepOpen && (canBill || everyUseWaits(store, profileId)) && proposed === "routable" && place === "not_routable";
    // Off only for want of the operator's yes: nothing stored keeps it out, and it can bill.
    const needsOk =
      !verdict.routable && !held && canBill && storedAccountPlace(store, profileId, kind) !== "not_routable";
    // A key stored as the plan's: whether the vendor's per-use models on it still wait for a yes of their own.
    const perUse = perUseProviderOnPlanKey(store, profileId, kind);
    const perUseWaits =
      perUse !== undefined &&
      !resolveAccountRoutability({ kind, place: readAccountPlace(store, profileId, kind, undefined, perUse) }).routable;
    const ownPlan = {
      provider: normalizeProviderId(credential.provider),
      label: providerConsumerLabel(credential.provider),
    };
    const planInUse = offInArc
      ? undefined
      : verdict.routable
        ? perUseWaits
          ? ownPlan
          : undefined
        : planInUseOnKey(store, profileId, kind);
    // The rule's own answer for the row at the account's level: its place decides, or nothing above it does.
    const decidedBy = resolveRowRoutability({
      kind,
      modelKey: profileId,
      accountReason: verdict.routable ? undefined : verdict.reason,
    }).decidedBy as Extract<DecidingLevel, "account" | "nothing">;
    // A plan account the operator switched off (off in Arc or placed not_routable for this kind) covers nothing of it
    // here; never list the account itself or a parent router connection whose derived accounts represent the sign-ins
    // behind it.
    const coveredBy = (coverage.get(kind) ?? []).filter(
      (planProfileId) =>
        planProfileId !== profileId &&
        !routerParents.has(planProfileId) &&
        accountUseRefusal(store, planProfileId) === undefined &&
        readAccountPlace(store, planProfileId, kind) !== "not_routable",
    );
    const why: UsedForWhy | undefined = verdict.routable
      ? undefined
      : offInArc
        ? "not_used_in_arc"
        : held
          ? "held"
          : needsOk
            ? "needs_ok"
            : coveredBy.length > 0
              ? "plan_covers"
              : "placed_off";
    return {
      kind,
      place,
      routable: verdict.routable,
      phrase,
      canBill,
      ...(startsPerUseModels(store, profileId) ? { startsPerUseModels: true as const } : {}),
      ...(proposed ? { proposed } : {}),
      ...(held ? { held: true as const } : {}),
      ...(endsTrial && kind === "chat" && place === "not_routable" ? { endsTrial: true as const } : {}),
      ...(placeVerdict.routable ? {} : { reason: placeVerdict.reason }),
      decidedBy,
      ...(why ? { why } : {}),
      ...(why === "plan_covers" ? { coveredBy } : {}),
      ...(yes ? { allowed: yes } : {}),
      ...(planInUse ? { planInUse } : {}),
      ...(perUseWaits ? { perUseAsk: { plan: ownPlan.label } } : {}),
    };
  });
}
