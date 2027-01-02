import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import {
  clearAccountPlace,
  confirmAccountPlaces,
  placeAccountForKind,
  switchOnUsesTogether,
} from "../../agents/auth-profiles/account-place.js";
import { storedProfileBill } from "../../agents/auth-profiles/may-bill.js";
import {
  accountUsedFor,
  billingPhraseOfStoredProfile,
  everyUseWaits,
  isPlaceStepOpen,
  perUseProviderOnPlanKey,
  planAccountsCovering,
  planQuestionOpen,
  savedPlanAnswer,
  type AccountUsedForRow,
} from "../../agents/auth-profiles/routability.js";
import { dropHarnessYes } from "../../agents/auth-profiles/router-moved.js";
import { AccountsNotSavedError, notSavedOr } from "../../agents/auth-profiles/save-accounts.js";
import { ensureAuthProfileStore, getAuthStoreLoadError } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { clearModelPicksPlanCache } from "../../agents/model-picks.js";
import { emitCatalogChanged } from "../../agents/providers/events.js";
import { chatUseEndsTrial, readSwitchedOffProviderIds } from "../../agents/providers/player-one-plans-own-chat.js";
import { readTurnedOffModelsOfProvider } from "../../agents/routing/store.js";
import { authProfileKeyUnchecked } from "../../canon/account-key-check.js";
import { accountPlanMetadata, authProfileDeclinedPlan, authProfileOnPlan } from "../../canon/account-plan.js";
import type { AccountPlace, RoutableKind } from "../../canon/account-routability.js";
import { phraseCanBill, type BillingPhrase } from "../../canon/billing-phrase.js";
import { ownSignInHarnessOfProvider } from "../../canon/harnesses/index.js";
import { machineSignInHarnessOfProvider } from "../../canon/machine-sign-in.js";
import type { PlanQuestion } from "../../canon/permission-requests.js";
import { providerFromProfileId } from "../../canon/provider-account-subject.js";
import { curatedProviderAccount, curatedProviderBilling } from "../../catalog/curated-models.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { harnessListBills } from "../harness-pool/own-list-bills.js";
import { afterChatUseMayHaveStarted, isRoutableOwnChatAccountNow } from "../player-one-plans-own-account.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateProvidersConfirmPlacesParams,
  validateProvidersRedeemPlaceGrantParams,
  validateProvidersSetAccountPlaceParams,
  validateProvidersUsedForParams,
} from "../protocol/index.js";
import { redeemRoutableGrant } from "../routable-keys-notice.js";
import { isOperatorCaller } from "./agent-config-writer.js";
import { currentProviderOrders, forgetProviderOrders, providerModelsOff, providerPosition } from "./kind-positions.js";
import { BILLING_CHANGED_MESSAGE, OUTDATED_PAGE_BILLING_MESSAGE } from "./shown-billing-messages.js";
import type { GatewayRequestHandlers } from "./types.js";
import { billingModelsUsedByItself } from "./used-for-billing-models.js";

/**
 * An account's place for each kind: set it, read what an account is used for,
 * confirm the last step of adding it, and the grant an agent redeems
 * (routing experience, section 05; routable model lists plan, phase 1).
 *
 * WHO MAY MOVE ONE UP. Moving an account DOWN is open to an agent (the
 * `providers` tool's set_place). Moving one UP (a place of "routable", or null,
 * which takes it back to the default, and the default is routable) makes a
 * per-token key a failover, or an automatic use, whenever it can: the
 * operator's call, from Admin → Accounts, for ONE kind at a time. An
 * agent makes a key routable for chat only through `providers.redeemPlaceGrant`,
 * with the one-time grant the notice's chat holds; no grant covers any other kind.
 */

const placeLog = createSubsystemLogger("gateway/providers");

const OPERATOR_ONLY_UP =
  "making an account routable is the operator's: they do it in Admin → Accounts & Pools, or hand an agent the notice's grant";

const OPERATOR_ONLY_CONFIRM =
  "confirming what an account is used for is the operator's: they do it in the last step of adding it, on the Accounts page";

const GRANT_NOT_FOR_ACCOUNT =
  "that grant does not cover this account: the operator makes a key routable with the notice's button or on the Accounts page";

/** What the provider of this account asks about, after "whether this account", in its own words where it has them. */
const planAsks = (profileId: string) => planWordsOf(profileId)?.asks ?? "is on a plan";

const TRIAL_NEEDS_OPERATOR =
  "Using this account for chat ends the operator's Player One free trial, so they allow it on a card: ask with providers(action=use_for). Nothing was changed.";

const planAnswerNeeded = (profileId: string) =>
  `Say first whether this account ${planAsks(profileId)}, in its window on the Accounts page or on the card in the chat. Nothing was changed.`;

const planNotAsked = (profileId: string) =>
  `Whether this account ${planAsks(profileId)} isn't asked now. Reload the page. Nothing was changed.`;

const PLAN_ANSWER_CHANGED =
  "The saved answer about this account's plan changed since this page showed it. Reload the page. Nothing was changed.";

const HARNESS_LISTS_NOT_UPDATED =
  "Arc couldn't update the coding harnesses' account lists, so the answer wasn't changed. Try again in a moment.";

export type ShownBillingParam = BillingPhrase | "not_asked" | undefined;

/**
 * Checks whether a move up on `providers.setAccountPlace` matches the account's current billing terms.
 * Judges by `billingPhraseOfStoredProfile` so uses stored under another row (such as `realtime` and
 * `call-listening` under `live-voice`) are checked identically; unknown accounts pass through so the
 * write step still reports `"unknown provider account"`.
 */
export function checkShownBillingTerms(
  authStore: AuthProfileStore,
  profileId: string,
  kind: RoutableKind,
  shown: ShownBillingParam,
): { ok: true } | { ok: false; phrase: BillingPhrase } {
  if (!authStore.profiles?.[profileId]) {
    return { ok: true };
  }
  const phrase = billingPhraseOfStoredProfile(authStore, profileId);
  const canBill = phraseCanBill(phrase);
  if (!canBill) {
    return { ok: true };
  }
  if (!shown || shown === "not_asked") {
    return { ok: false, phrase };
  }
  if (cardTermsVerdict([{ kind, phrase, canBill }], [kind], shown) !== "holds") {
    return { ok: false, phrase };
  }
  return { ok: true };
}

function billingChangedError(kind: RoutableKind, phrase: BillingPhrase, shown: ShownBillingParam) {
  const message = shown === undefined ? OUTDATED_PAGE_BILLING_MESSAGE : BILLING_CHANGED_MESSAGE;
  return errorShape(ErrorCodes.INVALID_REQUEST, message, {
    details: { reason: "billing_changed", kind, phrase },
  });
}

function store() {
  return ensureAuthProfileStore(resolvePlayerOneCodingAgentDir(), { allowKeychainPrompt: false });
}

/** An account missing from `store()` may only be unreadable: a file that can't be read gives an empty store. */
function throwIfAccountsUnreadable(): void {
  if (getAuthStoreLoadError(resolvePlayerOneCodingAgentDir())) {
    throw new AccountsNotSavedError();
  }
}

/**
 * The Used for rows with where the account's provider comes in each kind's
 * order, for a use that is on ("First choice"): the kind resolver's order, as
 * every kind's page reads it.
 */
/**
 * A Used for row with what the kind's page adds for this provider: its place in the kind's provider order, and the
 * models of the provider the operator turned off for the kind (`turnedOff`), which serve nothing there while the
 * account still serves the kind's other models. `modelsOff`: the use is on, but the operator's switches leave none of
 * the provider's models in the kind's automatic list, so nothing of the account is used by itself there.
 * `billingModels`: the row can't bill, and these models of it, set to Pay per use, are used by itself all the same.
 * `harnessBills`: on chat's row, whatever its place, a coding harness pays with the account (`own-list-bills.ts`);
 * `harnessUnread`: it may, but pools can't be read. `chargesPastPlan`: the row reads as in the plan, and the provider
 * charges for use beyond what the plan includes.
 */
type UsedForRowWithList = AccountUsedForRow & {
  position?: number;
  turnedOff?: string[];
  modelsOff?: true;
  billingModels?: string[];
  harnessBills?: true;
  harnessUnread?: true;
  chargesPastPlan?: true;
};

async function withPositions(
  profileId: string,
  rows: AccountUsedForRow[],
  authStore: ReturnType<typeof store> = store(),
): Promise<UsedForRowWithList[]> {
  const provider = authStore.profiles?.[profileId]?.provider ?? providerFromProfileId(profileId); // secret-scan-ok -- typed runtime value, not a literal secret
  if (!provider) {
    return rows;
  }
  // Chat has no off of its own (a model the operator never wants there is ignored).
  const marked: UsedForRowWithList[] = rows.map((row) => {
    if (row.kind === "chat") {
      const harness = harnessListBills({ store: authStore, profileId, chatCanBill: row.canBill });
      return {
        ...row,
        ...(harness === "bills" ? { harnessBills: true as const } : {}),
        ...(harness === "unread" ? { harnessUnread: true as const } : {}),
      };
    }
    const turnedOff = readTurnedOffModelsOfProvider(row.kind, provider);
    return turnedOff.length > 0 ? { ...row, turnedOff } : row;
  });
  if (!marked.some((row) => row.routable)) {
    return marked;
  }
  const orders = await currentProviderOrders();
  const chargesPastPlan =
    storedProfileBill(authStore, profileId) === "may_bill" && curatedProviderBilling(provider)?.overage === "per-token";
  return marked.map((listed) => {
    if (!listed.routable) {
      return listed;
    }
    const billingModels = listed.canBill
      ? []
      : billingModelsUsedByItself({ store: authStore, profileId, kind: listed.kind, orders });
    const row = {
      ...listed,
      ...(billingModels.length > 0 ? { billingModels } : {}),
      ...(chargesPastPlan ? { chargesPastPlan: true as const } : {}),
    };
    const position = providerPosition(orders, row.kind, provider);
    if (position) {
      return { ...row, position };
    }
    return providerModelsOff(orders, row.kind, provider) ? { ...row, modelsOff: true as const } : row;
  });
}

async function usedForRows(profileId: string): Promise<UsedForRowWithList[]> {
  const authStore = store();
  return await withPositions(profileId, accountUsedFor({ store: authStore, profileId }) ?? [], authStore);
}

/**
 * The operator said Allow on an `account-place` card (the `providers` tool's use_for): the account is used
 * automatically for those kinds, written exactly as the last step of adding it writes them while that step is open
 * (the step then closes, and a held use the card did not name stays off), or as its Used for switches do once it is
 * closed. Returns false when the account is gone.
 */
/**
 * Whether the terms a use_for card showed still hold at Allow, for every kind it switches on. A kind holds when its
 * account still bills it as the card said, or when it cannot add to a bill now: the operator's yes on paying terms
 * covers a use that no longer costs anything (use_for switches such a use on with no card at all). So an Allow after
 * the account was set to Flat rate or Free goes through, and a kind on the card that never billed (the card names one
 * phrase, its billing kinds') does not refuse it. A change towards billing, or to another way of billing, is
 * `billing`; a kind the account no longer serves is `uses`. Either way the card asks again (A-1201, Frank on mai
 * 1 Dec 23:02).
 */
export function cardTermsVerdict(
  rows: readonly Pick<AccountUsedForRow, "kind" | "phrase" | "canBill">[],
  kinds: readonly string[],
  shownPhrase: string | undefined,
): "holds" | "billing" | "uses" {
  if (!kinds.every((kind) => rows.some((row) => row.kind === kind))) {
    return "uses";
  }
  return kinds.every((kind) =>
    rows.some((row) => row.kind === kind && (!shownPhrase || row.phrase === shownPhrase || row.canBill === false)),
  )
    ? "holds"
    : "billing";
}

function chatEndsTrialNow(authStore: AuthProfileStore, profileId: string): boolean {
  return chatUseEndsTrial(authStore, profileId, {
    switchedOffProviders: readSwitchedOffProviderIds(),
    now: Date.now(),
  });
}

/** The accounts as they would read with that question answered. */
function storeIfAnswered(authStore: AuthProfileStore, profileId: string, onPlan: boolean): AuthProfileStore {
  const credential = authStore.profiles[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  const answered = { ...credential, metadata: { ...credential?.metadata, ...accountPlanMetadata(onPlan) } };
  return { ...authStore, profiles: { ...authStore.profiles, [profileId]: answered as typeof credential } };
}

function planWordsOf(profileId: string): PlanQuestion["words"] {
  const provider = store().profiles[profileId]?.provider ?? providerFromProfileId(profileId); // secret-scan-ok -- typed runtime value, not a literal secret
  return provider ? curatedProviderAccount(provider)?.planWords : undefined;
}

/** The saved answer to that question, with what the operator needs to correct it. */
function planAnswerOf(authStore: AuthProfileStore, profileId: string) {
  const onPlan = savedPlanAnswer(authStore, profileId);
  if (onPlan === undefined) {
    return undefined;
  }
  const coveredBy = planAccountsCovering(authStore, profileId);
  const words = planWordsOf(profileId);
  const credential = authStore.profiles[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  return {
    onPlan,
    answered: authProfileOnPlan(credential) || authProfileDeclinedPlan(credential),
    on: billingPhraseOfStoredProfile(storeIfAnswered(authStore, profileId, true), profileId),
    off: billingPhraseOfStoredProfile(storeIfAnswered(authStore, profileId, false), profileId),
    ...(Object.keys(coveredBy).length > 0 ? { coveredBy } : {}),
    ...(words ? { words } : {}),
  };
}

/** How the account would bill with either answer, and the uses it would start with, as any new account does. */
function planQuestionOf(authStore: AuthProfileStore, profileId: string): PlanQuestion {
  const answers = {
    on: storeIfAnswered(authStore, profileId, true),
    off: storeIfAnswered(authStore, profileId, false),
  };
  const rowsOf = (answered: AuthProfileStore) => accountUsedFor({ store: answered, profileId }) ?? [];
  const startsOn = (rows: readonly AccountUsedForRow[]) =>
    rows.filter((row) => row.proposed === "routable").map((row) => row.kind);
  const offRows = rowsOf(answers.off);
  const words = planWordsOf(profileId);
  const coveredBy = offRows.flatMap((row) => (row.coveredBy?.length ? [[row.kind, row.coveredBy] as const] : []));
  return {
    on: billingPhraseOfStoredProfile(answers.on, profileId),
    off: billingPhraseOfStoredProfile(answers.off, profileId),
    onKinds: startsOn(rowsOf(answers.on)),
    offKinds: startsOn(offRows),
    ...(coveredBy.length > 0 ? { coveredBy: Object.fromEntries(coveredBy) } : {}),
    ...(words ? { words } : {}),
  };
}

export async function switchOnAccountUses(
  profileId: string,
  kinds: readonly RoutableKind[],
  /**
   * `accountPlan`: the operator's answer on a card that asked whether the account is on a plan. `endsTrial`: the card
   * said that switching chat on ends the free trial.
   */
  shown?: { phrase?: string; accountPlan?: boolean; endsTrial?: boolean },
): Promise<"ok" | "gone" | "billing" | "uses" | "trial"> {
  const agentDir = resolvePlayerOneCodingAgentDir();
  const wasRoutableForChat = isRoutableOwnChatAccountNow(profileId);
  // Asked again at Allow: the card was raised a while ago, and the account under its id may have changed since.
  const rows = accountUsedFor({ store: store(), profileId });
  if (!rows) {
    throwIfAccountsUnreadable();
    return "gone";
  }
  const verdict = cardTermsVerdict(rows, kinds, shown?.phrase);
  if (verdict !== "holds") {
    return verdict;
  }
  // An answer goes with a card that asked, and a card that did not ask answers nothing for an account that waits for one.
  if (planQuestionOpen(store(), profileId) !== (shown?.accountPlan !== undefined)) {
    return "billing";
  }
  // The trial may have come, or the account been switched back on, since the card was raised without a word of it.
  if (kinds.includes("chat") && shown?.endsTrial !== true && chatEndsTrialNow(store(), profileId)) {
    return "trial";
  }
  if (store().accountKindPlaces?.[profileId]?.stepOpenAt !== undefined) {
    const places = Object.fromEntries(kinds.map((kind) => [kind, "routable" as const]));
    const result = await confirmAccountPlaces({
      profileId,
      places,
      via: "use-for",
      agentDir,
      ...(shown?.accountPlan !== undefined ? { accountPlan: shown.accountPlan } : {}),
    });
    if (!result.found) {
      return "gone";
    }
    if (result.planAnswer) {
      return "billing";
    }
  } else {
    if (!(await switchOnUsesTogether({ profileId, kinds, yes: { via: "use-for" }, agentDir }))) {
      return "gone";
    }
  }
  if (shown?.accountPlan !== undefined) {
    clearModelPicksPlanCache();
  }
  forgetProviderOrders();
  emitCatalogChanged("permission.account-place");
  afterChatUseMayHaveStarted({ profileId, wasRoutableForChat });
  placeLog.info(
    `evt=account_place provider=${providerFromProfileId(profileId) ?? "unknown"} kind=${kinds.join(",")} place=routable via=card`,
  );
  return "ok";
}

export const providerPlacesHandlers: GatewayRequestHandlers = {
  "providers.setAccountPlace": async ({ params, respond, client }) => {
    if (!validateProvidersSetAccountPlaceParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.setAccountPlace params: ${formatValidationErrors(
            validateProvidersSetAccountPlaceParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { profileId, place, shown } = params as {
      profileId: string;
      place: AccountPlace | null;
      shown?: ShownBillingParam;
    };
    const kind: RoutableKind = params.kind ?? "chat";
    const currentStore = store();
    const currentRows = accountUsedFor({ store: currentStore, profileId });
    // A use that cannot add to a bill (in a plan, included, free) is anyone's to switch on (`providers` use_for),
    // except while every use of the account waits for the operator, or models of it that bill would start with it.
    const anyones =
      place === "routable" &&
      currentRows?.some((row) => row.kind === kind && !row.canBill && !row.startsPerUseModels) === true &&
      !everyUseWaits(currentStore, profileId);
    if (place !== "not_routable" && !anyones && !isOperatorCaller(client)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_ONLY_UP));
      return;
    }
    const asksForTrial = place === "routable" && kind === "chat" && !isOperatorCaller(client);
    if (asksForTrial && chatEndsTrialNow(currentStore, profileId)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, TRIAL_NEEDS_OPERATOR));
      return;
    }
    if (place !== "not_routable" && planQuestionOpen(currentStore, profileId)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, planAnswerNeeded(profileId)));
      return;
    }
    if (place !== "not_routable") {
      const termsCheck = checkShownBillingTerms(currentStore, profileId, kind, shown);
      if (!termsCheck.ok) {
        respond(false, undefined, billingChangedError(kind, termsCheck.phrase, shown));
        return;
      }
    }
    try {
      const agentDir = resolvePlayerOneCodingAgentDir();
      const wasRoutableForChat = isRoutableOwnChatAccountNow(profileId);
      let lockedRefusal: BillingPhrase | null = null;
      let endsTrial = false;
      const beforeWrite =
        place !== "not_routable"
          ? (lockedStore: AuthProfileStore) => {
              endsTrial = asksForTrial && chatEndsTrialNow(lockedStore, profileId);
              if (endsTrial) {
                return false;
              }
              const check = checkShownBillingTerms(lockedStore, profileId, kind, shown);
              if (!check.ok) {
                lockedRefusal = check.phrase;
                return false;
              }
              return true;
            }
          : undefined;
      let clearedAllowed: string[] = [];
      if (place === null) {
        await clearAccountPlace({ profileId, kind, beforeWrite, agentDir });
        if (lockedRefusal !== null) {
          respond(false, undefined, billingChangedError(kind, lockedRefusal, shown));
          return;
        }
      } else {
        // The operator's switch is their yes; anyone else may only switch on a use that cannot bill, which needs none.
        const written = await placeAccountForKind({
          profileId,
          kind,
          place,
          ...(place === "routable" && isOperatorCaller(client) ? { yes: { via: "page" as const } } : {}),
          // They said yes to per-use billing on a plan's key: that covers the vendor's per-use models on it too.
          ...(shown === "pay_per_use" && perUseProviderOnPlanKey(currentStore, profileId, kind)
            ? { confirmedPerUse: true as const }
            : {}),
          ...(beforeWrite ? { beforeWrite } : {}),
          agentDir,
        });
        if (lockedRefusal !== null) {
          respond(false, undefined, billingChangedError(kind, lockedRefusal, shown));
          return;
        }
        if (endsTrial) {
          respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, TRIAL_NEEDS_OPERATOR));
          return;
        }
        if (!written.found) {
          respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown provider account: ${profileId}`));
          return;
        }
        clearedAllowed = written.clearedAllowed;
      }
      forgetProviderOrders();
      emitCatalogChanged("providers.setAccountPlace");
      if (kind === "chat") {
        afterChatUseMayHaveStarted({ profileId, wasRoutableForChat });
      }
      placeLog.info(
        `evt=account_place provider=${providerFromProfileId(profileId) ?? "unknown"} kind=${kind} place=${place ?? "default"} cleared_allowed=${clearedAllowed.length}`,
      );
      respond(true, { ok: true, profileId, kind, place, clearedAllowed }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, notSavedOr(err)));
    }
  },

  // What an account is used for, kind by kind, with how each use bills.
  "providers.usedFor": async ({ params, respond }) => {
    if (!validateProvidersUsedForParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.usedFor params: ${formatValidationErrors(validateProvidersUsedForParams.errors)}`,
        ),
      );
      return;
    }
    const { profileId } = params;
    try {
      const authStore = store();
      // A sign-in held on a computer serves no kind: only its own harness's agents use it (canon `machine-sign-in.ts`).
      const credential = authStore.profiles[profileId]; // secret-scan-ok: a typed runtime value, not a literal
      if (credential?.type === "machine") {
        const onlyHarness =
          ownSignInHarnessOfProvider(credential.provider) ?? machineSignInHarnessOfProvider(credential.provider);
        respond(
          true,
          { ok: true, profileId, stepOpen: false, rows: [], ...(onlyHarness ? { onlyHarness } : {}) },
          undefined,
        );
        return;
      }
      const rows = accountUsedFor({ store: authStore, profileId });
      if (!rows) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown provider account: ${profileId}`));
        return;
      }
      const stepOpen = authStore.accountKindPlaces?.[profileId]?.stepOpenAt !== undefined;
      const planAnswer = planAnswerOf(authStore, profileId);
      respond(
        true,
        {
          ok: true,
          profileId,
          stepOpen,
          ...(planQuestionOpen(authStore, profileId) ? { planQuestion: planQuestionOf(authStore, profileId) } : {}),
          ...(planAnswer ? { planAnswer } : {}),
          ...(chatEndsTrialNow(authStore, profileId) ? { chatEndsTrial: true as const } : {}),
          rows: await withPositions(profileId, rows, authStore),
          ...(authProfileKeyUnchecked(credential) ? { keyUnchecked: true } : {}),
        },
        undefined,
      );
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  // The last step of adding an account: the person's switches are stored and the
  // step closes. It is the operator's alone: switching a use on (one that can
  // bill, or one the operator moved down) is their yes, and an account an agent
  // connected stays held, with the step offered again, until they confirm it.
  "providers.confirmPlaces": async ({ params, respond, client }) => {
    if (!isOperatorCaller(client)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_ONLY_CONFIRM));
      return;
    }
    if (!validateProvidersConfirmPlacesParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.confirmPlaces params: ${formatValidationErrors(validateProvidersConfirmPlacesParams.errors)}`,
        ),
      );
      return;
    }
    const { profileId } = params;
    if (params.accountPlanWas !== undefined && params.accountPlan === undefined) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "accountPlanWas goes with accountPlan"));
      return;
    }
    try {
      const current = accountUsedFor({ store: store(), profileId });
      if (!current) {
        throwIfAccountsUnreadable();
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown provider account: ${profileId}`));
        return;
      }
      if (
        params.accountPlanWas === true &&
        params.accountPlan === false &&
        savedPlanAnswer(store(), profileId) === true
      ) {
        // Before the answer is saved: no harness goes on billing on a yes of its own from an earlier time.
        try {
          await dropHarnessYes([profileId], HARNESS_LISTS_NOT_UPDATED);
        } catch {
          respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, HARNESS_LISTS_NOT_UPDATED));
          return;
        }
      }
      const wasRoutableForChat = isRoutableOwnChatAccountNow(profileId);
      const places: Partial<Record<RoutableKind, AccountPlace>> = {};
      for (const entry of params.places) {
        places[entry.kind] = entry.place;
      }
      const result = await confirmAccountPlaces({
        profileId,
        places,
        via: params.accountPlanWas === undefined ? "add" : "page",
        agentDir: resolvePlayerOneCodingAgentDir(),
        ...(params.accountPlan !== undefined ? { accountPlan: params.accountPlan } : {}),
        ...(params.accountPlanWas !== undefined ? { accountPlanWas: params.accountPlanWas } : {}),
      });
      if (result.planAnswer) {
        const message = {
          needed: planAnswerNeeded(profileId),
          not_asked: planNotAsked(profileId),
          changed: PLAN_ANSWER_CHANGED,
        }[result.planAnswer];
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
        return;
      }
      if (!result.found) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown provider account: ${profileId}`));
        return;
      }
      if (params.accountPlan !== undefined) {
        clearModelPicksPlanCache();
      }
      forgetProviderOrders();
      emitCatalogChanged("providers.confirmPlaces");
      afterChatUseMayHaveStarted({ profileId, wasRoutableForChat });
      placeLog.info(
        `evt=account_places_confirmed provider=${providerFromProfileId(profileId) ?? "unknown"} closed=${result.closed} on=${
          Object.values(result.places).filter((place) => place === "routable").length
        }`,
      );
      const { closed, clearedAllowed } = result;
      respond(
        true,
        {
          ok: true,
          profileId,
          closed,
          ...(clearedAllowed.length > 0 ? { clearedAllowed } : {}),
          rows: await usedForRows(profileId),
        },
        undefined,
      );
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, notSavedOr(err)));
    }
  },

  // An agent may not move an API key into the routable list on its own: it
  // billed per token whenever a subscription is at its limit. The chat the
  // routable-keys notice's button opens holds a one-time grant for exactly the
  // accounts the notice named; this redeems it and places the account, for chat.
  // An account whose last step is open was added after the notice named its id, so
  // the notice's yes is not for it: refused, and used up, so it can't answer later.
  "providers.redeemPlaceGrant": async ({ params, respond }) => {
    if (!validateProvidersRedeemPlaceGrantParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.redeemPlaceGrant params: ${formatValidationErrors(
            validateProvidersRedeemPlaceGrantParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { profileId, grant } = params as { profileId: string; grant: string };
    try {
      if (planQuestionOpen(store(), profileId)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, planAnswerNeeded(profileId)));
        return;
      }
      if (chatEndsTrialNow(store(), profileId)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, TRIAL_NEEDS_OPERATOR));
        return;
      }
      // Check first, use it up only once the account is placed: an unknown account
      // must not burn the grant.
      const settledAt = store().accountKindPlaces?.[profileId]?.settledAt;
      const stepWasOpen = isPlaceStepOpen(store(), profileId);
      if (
        !(await redeemRoutableGrant({
          token: grant,
          profileId,
          ...(settledAt !== undefined && !stepWasOpen ? { settledAt } : {}),
          dryRun: true,
        }))
      ) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, GRANT_NOT_FOR_ACCOUNT));
        return;
      }
      let stepOpen = false;
      const wasRoutableForChat = isRoutableOwnChatAccountNow(profileId);
      let endsTrial = false;
      const written = await placeAccountForKind({
        profileId,
        kind: "chat",
        place: "routable",
        yes: { via: "grant" },
        beforeWrite: (lockedStore) => {
          // Answered or added again since the check above counts as open: the grant is not for it either.
          stepOpen =
            isPlaceStepOpen(lockedStore, profileId) ||
            lockedStore.accountKindPlaces?.[profileId]?.settledAt !== settledAt;
          endsTrial = !stepOpen && chatEndsTrialNow(lockedStore, profileId);
          return !stepOpen && !endsTrial;
        },
        agentDir: resolvePlayerOneCodingAgentDir(),
      });
      if (stepOpen) {
        await redeemRoutableGrant({ token: grant, profileId });
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, GRANT_NOT_FOR_ACCOUNT));
        return;
      }
      if (endsTrial) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, TRIAL_NEEDS_OPERATOR));
        return;
      }
      if (!written.found) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown provider account: ${profileId}`));
        return;
      }
      await redeemRoutableGrant({ token: grant, profileId });
      forgetProviderOrders();
      emitCatalogChanged("providers.redeemPlaceGrant");
      afterChatUseMayHaveStarted({ profileId, wasRoutableForChat });
      placeLog.info(
        `evt=account_place provider=${providerFromProfileId(profileId) ?? "unknown"} kind=chat place=routable via=grant`,
      );
      respond(true, { ok: true, profileId, place: "routable" }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, notSavedOr(err)));
    }
  },
};
