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
 * accounts), and the answer says which. A coding plan and its vendor share the
 * key, so each of the two is judged by itself: its models stay while another
 * key is still on for them.
 */

import { accountPlanMetadata } from "../../canon/account-plan.js";
import {
  type AccountPlace,
  type AccountYesVia,
  resolveAccountRoutability,
  type RoutableKind,
} from "../../canon/account-routability.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
import { type BillingPhrase, phraseCanBill } from "../../canon/billing-phrase.js";
import { isFixtureProvider } from "../../canon/fixture-providers.js";
import { findOwnerBillingModelEntry, OWNER_BILLING_MAX_MODELS_PER_ACCOUNT } from "../../canon/owner-billing.js";
import type { AccountGoesOn } from "../../canon/permission-requests-account-goes-on.js";
import { providerConsumerLabel } from "../../canon/provider-account-subject.js";
import { accountUseOf, ROUTING_KIND_LABELS } from "../../canon/routing-kinds.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { describeConnectionUnavailable } from "../providers/provider-access-message.js";
import { resetKeptOutProviderCache } from "../routing/kept-out-providers.js";
import { isListedKind, LISTED_KIND_PAGES } from "../routing/kind-resolver.js";
import { clearAllowedModelsOfProvider, isRoutingStoreReadable } from "../routing/store.js";
import { accountUsableInArc, accountUseSubject } from "./account-use-refusal.js";
import {
  dropModelYesInStore,
  dropYesInStore,
  forgetModelYesEntryInStore,
  hasRoomForModelYes,
  writeModelYesInStore,
  writeYesInStore,
  yesRecord,
  type YesSource,
} from "./account-yes.js";
import {
  accountForAllowedModel,
  accountsModelYesCovers,
  type AllowedModel,
  goesFurtherThanCard,
} from "./allowed-model-account.js";
import { accountOwnerBillingSetting } from "./owner-billing-read.js";
import {
  accountUsedFor,
  billingPhraseOfStoredProfile,
  modelBillsApart,
  modelWaitsForYes,
  perUseProviderOnPlanKey,
  planQuestionOpen,
  profileIdsOfProvider,
  readAccountPlace,
  readAccountYes,
  savedPlanAnswer,
  servedKindsOfStoredProfile,
  storedAccountPlace,
  storedProfileCanBill,
} from "./routability.js";
import { AccountsNotSavedError, saveAccounts } from "./save-accounts.js";
import { updateAuthProfileStoreWithLock } from "./store.js";
import type { AuthProfileStore } from "./types.js";

/** What a place write did: whether the account exists, and the models the cascade switched off. */
export type PlaceWriteResult = { found: boolean; clearedAllowed: string[] };

export type { YesSource };

/**
 * Put one account's place for one kind into the store in hand (the caller holds the lock). `undefined` takes it back
 * to the default. THE ONE WRITER of the operator's yes too (production sweep, phase 2): a use switched on with `yes`
 * records who, when, from where and how it bills now; a use moved down or back to the default loses its yes, so
 * switching it on again asks again; a use switched on without `yes` keeps the yes it has, if any. The yes of each
 * Pay per use model on the account goes the same way.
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
  if (use === "chat" && place === "routable") {
    markHarnessesWaitForChat(store, profileId, false);
  }
  if (place !== "routable") {
    dropYesInStore(store, profileId, use);
    dropModelYesInStore(store, profileId, use);
  } else if (yes) {
    writeYesInStore(store, profileId, use, yesRecord(yes, yesPhrase ?? billingPhraseOfStoredProfile(store, profileId)));
  }
}

function markHarnessesWaitForChat(store: AuthProfileStore, profileId: string, waits: boolean): void {
  const { harnessesWaitForChat: was, ...rest } = store.accountKindPlaces?.[profileId] ?? {};
  if ((was === true) === waits) {
    return;
  }
  store.accountKindPlaces = {
    ...store.accountKindPlaces,
    [profileId]: { ...rest, ...(waits ? { harnessesWaitForChat: true as const } : {}) },
  };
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

/** Close the last step of adding an account. Returns whether it was open; every place stays as stored. */
function closeStepInStore(store: AuthProfileStore, profileId: string, now: number = Date.now()): boolean {
  const entry = store.accountKindPlaces?.[profileId];
  if (entry?.stepOpenAt === undefined) {
    return false;
  }
  const { stepOpenAt: _closed, everyUseWaits: everyUseWaited, ...rest } = entry;
  store.accountKindPlaces = { ...store.accountKindPlaces, [profileId]: { ...rest, settledAt: now } };
  if (everyUseWaited) {
    clearModelsOfUsesLeftOff(store, profileId, now);
  }
  return true;
}

/**
 * The operator corrected an answer about this account: a grant from before it is not for it (`settledAt`), whether or
 * not the last step was open. An account with no stored places gets each use stored as it reads, since a use missing
 * from an entry is judged as one the account gained later.
 */
function settleCorrectionInStore(store: AuthProfileStore, profileId: string, now: number = Date.now()): void {
  const entry = store.accountKindPlaces?.[profileId];
  const places =
    entry?.places ??
    Object.fromEntries(
      servedKindsOfStoredProfile(store, profileId)
        .filter((kind) => kind !== "chat")
        .map((kind) => [kind, readAccountPlace(store, profileId, kind) ?? "routable"]),
    );
  store.accountKindPlaces = { ...store.accountKindPlaces, [profileId]: { ...entry, places, settledAt: now } };
}

/**
 * The answer for an account whose every use waited covers the models allowed one by one before: each use left off
 * takes them with it, as its Used for switch does. Runs before the answer is saved and throws when the models can't be
 * read, so the step then stays open and every use goes on waiting.
 */
function clearModelsOfUsesLeftOff(store: AuthProfileStore, profileId: string, now: number): void {
  const provider = store.profiles[profileId]?.provider;
  const off = servedKindsOfStoredProfile(store, profileId).filter(
    (kind) => storedAccountPlace(store, profileId, kind) === "not_routable",
  );
  if (!provider || off.length === 0) {
    return;
  }
  if (!isRoutingStoreReadable()) {
    throw new Error("routing store unavailable");
  }
  for (const kind of off) {
    clearAllowedModelsOfProvider(kind, provider, (id) => providerHasAccountOn(store, id, kind, now));
  }
}

/**
 * `saveAccounts` for an answer whose write may throw for a reason of its own (the models can't be read): the locked
 * update swallows that throw and saves nothing, so it is passed on in place of "not saved".
 */
async function updateStoreOrThrow(params: {
  agentDir?: string;
  updater: (store: AuthProfileStore) => boolean;
}): Promise<AuthProfileStore> {
  const failures: unknown[] = [];
  try {
    return await saveAccounts({
      agentDir: params.agentDir,
      updater: (store) => {
        try {
          return params.updater(store);
        } catch (err) {
          failures.push(err);
          throw err;
        }
      },
    });
  } catch (err) {
    throw failures.length > 0 ? failures[0] : err;
  }
}

/**
 * Take these accounts out of automatic use for every kind, withdraw the operator's yes to each, and open their last
 * step again: nothing uses one by itself, a use that cannot bill included, until the operator answers it.
 */
export function holdAccountsForOperator(
  store: AuthProfileStore,
  profileIds: readonly string[],
  now: number = Date.now(),
): void {
  for (const profileId of profileIds) {
    const stored = Object.keys(store.accountKindPlaces?.[profileId]?.places ?? {}) as RoutableKind[];
    for (const kind of new Set<RoutableKind>(["chat", ...stored, ...servedKindsOfStoredProfile(store, profileId)])) {
      writePlaceInStore(store, profileId, kind, "not_routable");
    }
    store.accountKindPlaces = {
      ...store.accountKindPlaces,
      [profileId]: { ...store.accountKindPlaces?.[profileId], stepOpenAt: now, everyUseWaits: true },
    };
  }
}

/**
 * Whether any account is still on for the kind on the provider's own models:
 * not switched off by the operator, and not placed out. A lapsed sign-in still
 * counts; an account the operator disabled does not.
 */
function providerHasAccountOn(store: AuthProfileStore, provider: string, kind: RoutableKind, now: number): boolean {
  return profileIdsOfProvider(store, provider).some(
    (id) =>
      !isOperatorDisableActive(store.operatorDisabled?.[id], now) &&
      resolveAccountRoutability({ kind, place: readAccountPlace(store, id, kind, undefined, provider) }).routable,
  );
}

/**
 * Place one account for one kind (chat when not said). `place` undefined takes
 * the account back to the default for the kind. Returns whether the account
 * exists, and, when this switched the provider's last account off for the kind,
 * the models that were allowed one by one and are now switched off with it.
 * A use the operator switches on from the page answers the last step of adding
 * the account, so an open step closes; a held use they left alone stays off. A
 * write by anyone else leaves the step open.
 */
export async function placeAccountForKind(params: {
  profileId: string;
  kind?: RoutableKind;
  place: AccountPlace | undefined;
  /** The operator's yes, when this write is theirs: recorded with a use switched on. */
  yes?: YesSource;
  /** What they confirmed for the vendor's per-use models on a plan's key (`perUseProviderOnPlanKey`): recorded there. */
  confirmedPerUse?: true;
  /** Optional check evaluated atomically inside the locked store update before writing. */
  beforeWrite?: (store: AuthProfileStore) => boolean;
  agentDir?: string;
  now?: number;
}): Promise<PlaceWriteResult> {
  const kind = params.kind ?? "chat";
  let found = false;
  const saved = await updateStoreOrThrow({
    agentDir: params.agentDir,
    updater: (store) => {
      if (!Object.hasOwn(store.profiles, params.profileId)) {
        return false;
      }
      if (params.beforeWrite && !params.beforeWrite(store)) {
        return false;
      }
      found = true;
      const perUse = params.confirmedPerUse && perUseProviderOnPlanKey(store, params.profileId, kind);
      writePlaceInStore(
        store,
        params.profileId,
        kind,
        params.place,
        params.yes,
        perUse ? billingPhraseOfStoredProfile(store, params.profileId, undefined, perUse) : undefined,
      );
      if (params.place === "routable" && params.yes?.via === "page") {
        closeStepInStore(store, params.profileId, params.now);
      }
      return true;
    },
  });
  resetKeptOutProviderCache();
  const provider = saved.profiles[params.profileId]?.provider;
  if (!found || !provider || params.place !== "not_routable") {
    return { found, clearedAllowed: [] };
  }
  // Only now that the account is off: a routing store that can't be read must not undo that.
  const now = params.now ?? Date.now();
  const clearedAllowed = clearAllowedModelsOfProvider(kind, provider, (id) =>
    providerHasAccountOn(saved, id, kind, now),
  );
  return { found, clearedAllowed };
}

/**
 * Switch on the uses the operator allowed on a card, with their yes, in one write: all of them or none. Returns false
 * when the account does not exist.
 */
export async function switchOnUsesTogether(params: {
  profileId: string;
  kinds: readonly RoutableKind[];
  yes: YesSource;
  agentDir?: string;
}): Promise<boolean> {
  let found = false;
  await saveAccounts({
    agentDir: params.agentDir,
    updater: (store) => {
      found = Object.hasOwn(store.profiles, params.profileId);
      if (found) {
        for (const kind of params.kinds) {
          writePlaceInStore(store, params.profileId, kind, "routable", params.yes);
        }
      }
      return found;
    },
  });
  resetKeptOutProviderCache();
  return found;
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

/** Thrown when the model's billing on an account a card or a page's question named changed since: nothing is written. */
export class ModelBillingChangedError extends Error {
  constructor() {
    super("The model's billing changed since this was asked.");
    this.name = "ModelBillingChangedError";
  }
}

/**
 * Thrown when the model would no longer run on the accounts a card or a page's question named (removed, no longer used,
 * or another one serves instead): nothing is written.
 */
export class NamedAccountsChangedError extends Error {
  /** `several`: the question named more than one account. */
  constructor(readonly several: boolean) {
    super("The accounts this was asked about have changed since this was asked.");
    this.name = "NamedAccountsChangedError";
  }
}

/** Thrown when the account a yes is for already has as many models with a billing of their own as it may: nothing is written. */
export class ModelYesNoRoomError extends Error {
  /** `account`: the one with no room, as `accountUseSubject` names it. */
  constructor(account: string) {
    super(
      `Nothing was changed. The ${account} account already has ${OWNER_BILLING_MAX_MODELS_PER_ACCOUNT} models with a billing setting of their own, and it can't hold more. In its window on the Accounts page, under “Per-model billing”, set one of them back to “Default”, then try again.`,
    );
    this.name = "ModelYesNoRoomError";
  }
}

/** Thrown when a page allows a model that would get a yes to bill, and names no account it asked about: nothing is written. */
export class ModelYesNotAskedError extends Error {
  constructor() {
    super("Allowing this model lets it bill, and no account was asked about.");
    this.name = "ModelYesNotAskedError";
  }
}

/**
 * An account a card or a page's question named for one model: `setAt` is when the model's billing on it was set, as
 * shown. Absent where nobody set it and the model bills all the same (one a local Ollama passes on to Ollama Cloud).
 */
export type NamedModelAccount = { profileId: string; setAt?: string };

/** The first of these accounts that can't keep a yes for the model, as a sentence names it. */
function accountWithNoRoom(
  store: AuthProfileStore,
  accounts: readonly NamedModelAccount[],
  modelId: string | undefined,
): string | undefined {
  const full = accounts.find(({ profileId }) => !hasRoomForModelYes(store, profileId, modelId));
  return full && accountUseSubject(store, full.profileId);
}

function modelBillingAsShown(
  store: AuthProfileStore,
  { profileId, setAt }: NamedModelAccount,
  modelId: string | undefined,
  provider: string,
): boolean {
  return (
    findOwnerBillingModelEntry(accountOwnerBillingSetting(store, profileId), modelId)?.at === setAt &&
    modelBillsApart(store, profileId, modelId, provider)
  );
}

/** What the operator reads when a model's allow couldn't be saved. */
const MODEL_NOT_SAVED =
  "Arc couldn't save the account's settings, so this model wasn't allowed. Try again in a moment.";

/** Thrown when allowing a model would switch on more than the card the operator approved said. Nothing was written. */
export class AllowedModelCardStaleError extends Error {
  constructor() {
    super(
      "Nothing was changed. The account has changed since this was asked, so approving would switch on more than the card says. Tell the agent to ask again.",
    );
    this.name = "AllowedModelCardStaleError";
  }
}

/**
 * Thrown when the accounts that could serve an allowed model wait for the operator's own answer (`everyUseWaits`). A yes
 * to one model switches none of them on. For a router moved to another address the words say where the use is; while an
 * account's window asks whether it is on a plan, they name it (`asked`) and say that it waits for that answer. The
 * answer can leave the use off, or the model blocked, so they also say to allow the model again.
 */
export class AccountWaitsForAnswerError extends Error {
  readonly code = "account_waits_for_answer" as const;
  constructor(provider: string, asked?: string) {
    super(
      asked
        ? `The ${asked} account waits for your answer in its window on the Accounts page, so nothing was switched on. Answer there, then allow the model again.`
        : describeConnectionUnavailable(provider, "kept-out"),
    );
    this.name = "AccountWaitsForAnswerError";
  }
}

/**
 * Whether a yes to one model also answers the account's open last step: only on an account that can't bill, whose key
 * runs no per-use models of its vendor's, and only a yes to a model that can't bill either (a local Ollama's account is
 * free, its Ollama Cloud models are not).
 */
function modelYesAnswersStep(store: AuthProfileStore, profileId: string, yesPhrase: BillingPhrase): boolean {
  return (
    !phraseCanBill(yesPhrase) &&
    !storedProfileCanBill(store, profileId) &&
    !servedKindsOfStoredProfile(store, profileId).some((kind) => perUseProviderOnPlanKey(store, profileId, kind))
  );
}

/**
 * What stayed on when a model couldn't be allowed and its account couldn't be switched back off, and how to stop it.
 * On an account that bills, a yes to a model that doesn't (set to Flat rate or Free) covers no other: the account's
 * window shows the use as off, so the way out is the model's own switch, where the kind's models are listed.
 */
function accountStayedOn(store: AuthProfileStore, profileId: string, kind: RoutableKind): string {
  const use = accountUseOf(kind);
  const label = ROUTING_KIND_LABELS[use];
  const account = accountUseSubject(store, profileId);
  const shown = accountUsedFor({ store, profileId })?.find((row) => row.kind === use);
  if (!shown || shown.routable || shown.planInUse) {
    return `This model wasn't allowed, but Arc now uses ${account} by itself for ${label}. To stop that, switch ${label} off in the account's window on the Accounts page.`;
  }
  const stop = isListedKind(kind)
    ? `choose “Stop using automatically” in the model's options (Admin → ${LISTED_KIND_PAGES[kind]})`
    : "switch the model off under “Also used automatically” (Admin → Routing & Models → Chat & Rules)";
  return `This model wasn't allowed, but Arc may now use it by itself for ${label}, through ${account}. To stop that, ${stop}.`;
}

/**
 * The same where the accounts were on already and only the model got its yes, which couldn't be taken back. Whatever
 * asks for the model may use that yes, whatever the model's own switch says: switching the use off drops it.
 */
function modelYesStayed(store: AuthProfileStore, profileIds: readonly string[], kind: RoutableKind): string {
  const label = ROUTING_KIND_LABELS[accountUseOf(kind)];
  const names = profileIds.map((id) => accountUseSubject(store, id));
  const accounts = new Intl.ListFormat("en-GB", { type: "conjunction" }).format(names);
  const [window, its] = names.length > 1 ? ["each account's window", "their"] : ["the account's window", "its"];
  return `This model wasn't allowed, but Arc may now use it by itself for ${label}, through ${accounts}. To stop that, switch ${label} off in ${window} on the Accounts page. That stops ${its} other models for ${label} too.`;
}

/**
 * When the operator allows a model for a kind (its "always" switch), the account it bills is placed for the kind too,
 * so a kind's page and the account's Used for panel can never disagree (Frank, 2026-11-16: Jev listed as used
 * automatically for Decisions while TypeSafe's account was not placed for Decisions). The operator answered the
 * page's billing question before the allow is written. When an account of the provider is already on for the kind, no
 * place is written; otherwise the provider's first matching account, in the account order, is placed. Either way a model
 * that bills apart from its account ({@link modelBillsApart}) gets the yes for itself, on the accounts the card or the
 * page's question named and on no other: one that was removed, switched off or bills another way since is left out, and
 * with none left nothing is written. A page that named none though there is one to ask about writes nothing.
 * A provider with no active account, and a fixture provider (never used by itself), are left. Returns the account
 * placed, or the first given the model's yes, if any.
 * The allow answers the last step of adding the account placed only when neither the account itself nor the model can bill
 * ({@link modelYesAnswersStep}): a yes to one model says nothing of the account's other uses. An account whose
 * every use waits for the operator is never placed here ({@link AccountWaitsForAnswerError}).
 */
export async function placeAccountForAllowedModel(
  params: AllowedModel & {
    /** Where the operator allowed the model: the model-allow card, or the kind page's switch. */
    via: Extract<AccountYesVia, "model-allow" | "page">;
    /** What the approved card said of the account: the write never goes further. Left out where no card was read. */
    card?: { accountGoesOn: AccountGoesOn | undefined };
    /** The accounts the card or the page's question named, with when the model's billing on each was set. */
    named?: readonly NamedModelAccount[];
    /** Runs after placement; if it throws, the placed account's prior place and yes are restored, or the error says not. */
    commit?: () => void;
    agentDir?: string;
    now?: number;
  },
): Promise<string | undefined> {
  const provider = normalizeProviderIdForAuth(params.provider);
  if (!provider || isFixtureProvider(provider)) {
    params.commit?.();
    return undefined;
  }
  let placed: string | undefined;
  let noMatch = false;
  let waits = false;
  let asked: string | undefined;
  let cardStale = false;
  let undo: ((store: AuthProfileStore) => void) | undefined;
  /** The accounts that were on already and got only the model's own yes. */
  let onlyAllowed: string[] = [];
  const { modelId } = params;
  // A yes covers the accounts the question named and no other: one that named none gives the model none.
  const askedAbout = params.named ?? [];
  /** Those of `askedAbout` the question still holds for: one that changed since is left out, and the yes goes to the rest. */
  let named = askedAbout;
  const isNamed = (id: string) => named.some((account) => account.profileId === id);
  let billingChanged = false;
  let accountsChanged = false;
  let notAsked = false;
  let noRoom: string | undefined;
  /** Gives the model its own yes on this account where it waits for one; returns how to take that back. */
  const allowModel = (
    store: AuthProfileStore,
    id: string,
    now: number,
  ): ((store: AuthProfileStore) => void) | undefined => {
    if (!modelId || !isNamed(id) || !modelWaitsForYes(store, id, params.kind, modelId, params.provider)) {
      return undefined;
    }
    const hadEntry = findOwnerBillingModelEntry(accountOwnerBillingSetting(store, id), modelId) !== undefined;
    writeModelYesInStore(store, id, modelId, params.kind, { at: now, via: params.via });
    return (s) =>
      hadEntry
        ? dropModelYesInStore(s, id, params.kind, modelId)
        : forgetModelYesEntryInStore(s, id, params.kind, modelId);
  };
  const saved = await saveAccounts(
    {
      agentDir: params.agentDir,
      updater: (store) => {
        const now = params.now ?? Date.now();
        const connected = askedAbout.filter(({ profileId }) => Object.hasOwn(store.profiles, profileId));
        named = connected.filter((account) => modelBillingAsShown(store, account, modelId, params.provider));
        if (askedAbout.length > 0 && named.length === 0) {
          billingChanged = connected.length > 0;
          accountsChanged = !billingChanged;
          return false;
        }
        const fromPage = params.via === "page";
        if (
          fromPage &&
          askedAbout.length === 0 &&
          accountsModelYesCovers(store, { ...params, rowPhrase: () => params.rowPhrase }, now).length > 0
        ) {
          notAsked = true;
          return false;
        }
        const answer = accountForAllowedModel(store, params, now);
        if (answer.outcome === "nothing") {
          named = named.filter(({ profileId }) => answer.on.includes(profileId));
          // None of the accounts the question named is on for the use any more, or can serve at all: that another is on,
          // or that none is left, is not what was allowed.
          if (askedAbout.length > 0 && named.length === 0) {
            accountsChanged = true;
            return false;
          }
          noRoom = accountWithNoRoom(store, named, modelId);
          if (noRoom) {
            return false;
          }
          const allowed = answer.on.flatMap((id) => {
            const takeBack = allowModel(store, id, now);
            return takeBack ? [{ id, takeBack }] : [];
          });
          placed = allowed[0]?.id;
          onlyAllowed = allowed.map(({ id }) => id);
          undo = (s) => allowed.forEach(({ takeBack }) => takeBack(s));
          return allowed.length > 0;
        }
        if (answer.outcome !== "place") {
          noMatch = answer.outcome === "no_match";
          waits = answer.outcome === "waits";
          if (answer.outcome === "waits" && answer.planQuestionOf) {
            const several = profileIdsOfProvider(store, provider).length > 1;
            asked = several ? accountUseSubject(store, answer.planQuestionOf) : providerConsumerLabel(params.provider);
          }
          return false;
        }
        // A question that named accounts switches on one of those or none: another may have come first since it was shown.
        // The page names the one account it switches on, so several were on then and none is now.
        if (askedAbout.length > 0 && !(isNamed(answer.profileId) && (!fromPage || askedAbout.length === 1))) {
          accountsChanged = true;
          return false;
        }
        named = named.filter(({ profileId }) => profileId === answer.profileId);
        noRoom = accountWithNoRoom(store, named, modelId);
        if (noRoom) {
          return false;
        }
        // Flagged and thrown below: the locked update swallows a throw, and the model would then be allowed all the same.
        if (params.card && goesFurtherThanCard(answer, params.card.accountGoesOn)) {
          cardStale = true;
          return false;
        }
        placed = answer.profileId;
        const target = placed;
        const use = accountUseOf(params.kind);
        const prevPlace = storedAccountPlace(store, target, params.kind);
        const prevYes = readAccountYes(store, target, params.kind);
        const prevKindEntry = store.accountKindPlaces?.[target];
        const hadKindEntry = Boolean(prevKindEntry);
        const harnessesWaited = prevKindEntry?.harnessesWaitForChat === true;
        let closedStep = false;
        let takeModelYesBack: ((store: AuthProfileStore) => void) | undefined;
        undo = (s) => {
          if (closedStep && Object.hasOwn(s.profiles, target)) {
            // The step as it was, beside whatever was written to the account since.
            s.accountKindPlaces = {
              ...s.accountKindPlaces,
              [target]: {
                ...prevKindEntry,
                ...s.accountKindPlaces?.[target],
                settledAt: prevKindEntry?.settledAt,
              },
            };
          }
          writePlaceOnly(s, target, use, prevPlace);
          if (harnessesWaited) {
            markHarnessesWaitForChat(s, target, true);
          }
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
          takeModelYesBack?.(s);
        };
        writePlaceInStore(store, placed, params.kind, "routable", { via: params.via, now }, answer.yesPhrase);
        takeModelYesBack = allowModel(store, placed, now);
        if (
          modelYesAnswersStep(store, placed, answer.yesPhrase) &&
          !storedProfileCanBill(store, placed, modelId, params.provider)
        ) {
          closedStep = closeStepInStore(store, placed, now);
        }
        return true;
      },
    },
    MODEL_NOT_SAVED,
  );
  if (accountsChanged) {
    throw new NamedAccountsChangedError(askedAbout.length > 1);
  }
  if (billingChanged) {
    throw new ModelBillingChangedError();
  }
  if (notAsked) {
    throw new ModelYesNotAskedError();
  }
  if (noRoom) {
    throw new ModelYesNoRoomError(noRoom);
  }
  if (waits) {
    throw new AccountWaitsForAnswerError(params.provider, asked);
  }
  if (noMatch) {
    throw new NoMatchingAccountForModelError(params.provider);
  }
  if (cardStale) {
    throw new AllowedModelCardStaleError();
  }
  resetKeptOutProviderCache();
  try {
    params.commit?.();
  } catch (err) {
    if (undo && placed) {
      const undone = await updateAuthProfileStoreWithLock({
        agentDir: params.agentDir,
        updater: (s) => (undo!(s), true),
      });
      resetKeptOutProviderCache();
      if (!undone) {
        const stayed =
          onlyAllowed.length > 0
            ? modelYesStayed(saved, onlyAllowed, params.kind)
            : accountStayedOn(saved, placed, params.kind);
        throw new AccountsNotSavedError(stayed, { cause: err });
      }
    }
    throw err;
  }
  return placed;
}

/**
 * The operator's yes to one Pay per use model for one use, on the accounts a card named and no other. `setAt` is when
 * the model's billing was set on each. No place or model switch changes. An account that is gone, no longer used in Arc,
 * or whose billing of the model was set again since is left out; with none left, nothing is written. Throws when one has
 * no room for the yes ({@link ModelYesNoRoomError}).
 */
export async function allowModelOnAccounts(params: {
  accounts: readonly NamedModelAccount[];
  provider: string;
  modelId: string;
  kind: RoutableKind;
  via: Extract<AccountYesVia, "model-allow" | "page">;
  agentDir?: string;
  now?: number;
}): Promise<"recorded" | "gone" | "billing"> {
  const { provider, modelId, kind } = params;
  let outcome: "recorded" | "gone" | "billing" = "gone";
  let noRoom: string | undefined;
  await saveAccounts(
    {
      agentDir: params.agentDir,
      updater: (store) => {
        const now = params.now ?? Date.now();
        const usable = params.accounts.filter(
          ({ profileId }) =>
            Object.hasOwn(store.profiles, profileId) &&
            accountUsableInArc(store, profileId) &&
            !isOperatorDisableActive(store.operatorDisabled?.[profileId], now),
        );
        const accounts = usable.filter((account) => modelBillingAsShown(store, account, modelId, provider));
        if (accounts.length === 0) {
          outcome = usable.length > 0 ? "billing" : "gone";
          return false;
        }
        noRoom = accountWithNoRoom(store, accounts, modelId);
        if (noRoom) {
          return false;
        }
        outcome = "recorded";
        const record = { at: now, via: params.via };
        for (const { profileId } of accounts) {
          writeModelYesInStore(store, profileId, modelId, kind, record);
        }
        return true;
      },
    },
    MODEL_NOT_SAVED,
  );
  if (noRoom) {
    throw new ModelYesNoRoomError(noRoom);
  }
  resetKeptOutProviderCache();
  return outcome;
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
  await saveAccounts({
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

/** The kinds this account serves that it isn't used for by itself now: placed off, or waiting for the operator's yes. */
export function usesOffNow(store: AuthProfileStore, profileId: string): RoutableKind[] {
  return servedKindsOfStoredProfile(store, profileId).filter(
    (kind) => readAccountPlace(store, profileId, kind) === "not_routable",
  );
}

/**
 * The account was corrected to be on a plan: the uses that were off (`usesOffNow`, read before) are stored off, and with
 * Chat among them the coding harnesses leave the account alone too.
 */
export function keepUsesOffOnPlan(store: AuthProfileStore, profileId: string, off: readonly RoutableKind[]): void {
  for (const kind of off) {
    writePlaceInStore(store, profileId, kind, "not_routable");
  }
  settleCorrectionInStore(store, profileId);
  markHarnessesWaitForChat(store, profileId, off.includes("chat"));
}

/**
 * Switch off the models allowed one by one for the uses a corrected answer leaves off. Returns which. Called on the
 * locked store before the save: when one of the two can't be written, no model is left that starts by itself.
 */
export function clearModelsAllowedForUsesLeftOff(
  store: AuthProfileStore,
  profileId: string,
  leftOff: readonly RoutableKind[],
  now: number = Date.now(),
): string[] {
  const provider = store.profiles[profileId]?.provider;
  return provider
    ? leftOff.flatMap((kind) =>
        clearAllowedModelsOfProvider(kind, provider, (id) => providerHasAccountOn(store, id, kind, now)),
      )
    : [];
}

/** What confirming the last step of adding an account did. */
export type ConfirmPlacesResult = {
  found: boolean;
  /** The step was open and is now closed. */
  closed: boolean;
  /**
   * Nothing was written: whether the account is on a plan was not answered, was answered though nobody asked, or was
   * corrected from an answer that is no longer the saved one.
   */
  planAnswer?: "needed" | "not_asked" | "changed";
  /** The models allowed one by one that a corrected answer switched off, with a use it leaves off. */
  clearedAllowed: string[];
  /** The places as they stand for each kind the account serves. */
  places: Partial<Record<RoutableKind, AccountPlace>>;
};

/**
 * Confirm the last step of adding an account: the places the person set for
 * the kinds it serves are stored, a held use that the person did not switch on
 * stays off, and the step closes. A use the person left out of `places` that
 * was not held keeps the place it has. Where every use waited, a use left off
 * also loses its models allowed one by one ({@link clearModelsOfUsesLeftOff}).
 * Returns what stands. Throws when the accounts can't be saved.
 */
export async function confirmAccountPlaces(params: {
  profileId: string;
  places: Partial<Record<RoutableKind, AccountPlace>>;
  /** Where the operator confirmed: the last step of adding, or the use_for card while that step was open. */
  via: Extract<AccountYesVia, "add" | "page" | "use-for">;
  /** Their answer to "this account is on a plan", stored with the places: how each use bills follows from it. */
  accountPlan?: boolean;
  /**
   * They correct a saved answer: the one they were shown. A use they leave on is their yes at how it bills with the new
   * answer; one left out of `places` goes off where it bills now. A correction starts nothing by itself: a use that is
   * off stays off, with the models allowed one by one for it, and to a plan with Chat off, so do the coding harnesses.
   */
  accountPlanWas?: boolean;
  agentDir?: string;
  now?: number;
}): Promise<ConfirmPlacesResult> {
  let found = false;
  let closed = false;
  let planAnswer: ConfirmPlacesResult["planAnswer"];
  let clearedAllowed: string[] = [];
  const standing: Partial<Record<RoutableKind, AccountPlace>> = {};
  await updateStoreOrThrow({
    agentDir: params.agentDir,
    updater: (store) => {
      if (!Object.hasOwn(store.profiles, params.profileId)) {
        return false;
      }
      found = true;
      const corrects = params.accountPlanWas !== undefined;
      if (corrects && savedPlanAnswer(store, params.profileId) !== params.accountPlanWas) {
        planAnswer = "changed";
        return false;
      }
      const answerChanges = corrects && params.accountPlan !== params.accountPlanWas;
      const asked = corrects || planQuestionOpen(store, params.profileId);
      if (asked !== (params.accountPlan !== undefined)) {
        planAnswer = asked ? "needed" : "not_asked";
        return false;
      }
      // A correction switches nothing on by itself: a use that is off now, or only waits for a yes, is stored off.
      const offNow = corrects ? usesOffNow(store, params.profileId) : [];
      const credential = store.profiles[params.profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
      if (credential && params.accountPlan !== undefined) {
        store.profiles[params.profileId] = {
          ...credential,
          metadata: { ...credential.metadata, ...accountPlanMetadata(params.accountPlan) },
        } as typeof credential;
      }
      const billsNow = answerChanges && storedProfileCanBill(store, params.profileId);
      for (const kind of servedKindsOfStoredProfile(store, params.profileId)) {
        const chosen = params.places[kind] ?? (billsNow || offNow.includes(kind) ? "not_routable" : undefined);
        if (chosen) {
          writePlaceInStore(store, params.profileId, kind, chosen, { via: params.via, now: params.now });
        }
        standing[kind] = readAccountPlace(store, params.profileId, kind) ?? "routable";
      }
      if (corrects) {
        settleCorrectionInStore(store, params.profileId, params.now);
        const leftOff = (Object.keys(standing) as RoutableKind[]).filter(
          (kind) => standing[kind] === "not_routable" && (answerChanges || !offNow.includes(kind)),
        );
        clearedAllowed = clearModelsAllowedForUsesLeftOff(store, params.profileId, leftOff, params.now);
      }
      if (answerChanges) {
        markHarnessesWaitForChat(
          store,
          params.profileId,
          params.accountPlan === true && standing.chat === "not_routable",
        );
      }
      closed = closeStepInStore(store, params.profileId, params.now);
      return true;
    },
  });
  resetKeptOutProviderCache();
  return { found, closed, places: standing, clearedAllowed, ...(planAnswer ? { planAnswer } : {}) };
}
