import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import {
  clearAccountPlace,
  confirmAccountPlaces,
  placeAccountForKind,
} from "../../agents/auth-profiles/account-place.js";
import {
  accountUsedFor,
  billingPhraseOfStoredProfile,
  type AccountUsedForRow,
} from "../../agents/auth-profiles/routability.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { emitCatalogChanged } from "../../agents/providers/events.js";
import { readTurnedOffModelsOfProvider } from "../../agents/routing/store.js";
import type { AccountPlace, RoutableKind } from "../../canon/account-routability.js";
import { phraseCanBill, type BillingPhrase } from "../../canon/billing-phrase.js";
import { ownSignInHarnessOfProvider } from "../../canon/harnesses/index.js";
import { machineSignInHarnessOfProvider } from "../../canon/machine-sign-in.js";
import { providerFromProfileId } from "../../canon/provider-account-subject.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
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
import { currentProviderOrders, forgetProviderOrders, providerPosition } from "./kind-positions.js";
import type { GatewayRequestHandlers } from "./types.js";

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
  "making an account routable is the operator's: they do it in Admin → Accounts, or hand an agent the notice's grant";

const OPERATOR_ONLY_CONFIRM =
  "confirming what an account is used for is the operator's: they do it in the last step of adding it, on the Accounts page";

const BILLING_CHANGED_MESSAGE =
  "This use bills differently now, so it wasn't switched on. Reload the page and try again.";

const OUTDATED_PAGE_BILLING_MESSAGE =
  "This use can add to a bill, and this page is out of date. Reload it and try again.";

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

/**
 * The Used for rows with where the account's provider comes in each kind's
 * order, for a use that is on ("First choice"): the kind resolver's order, as
 * every kind's page reads it.
 */
/**
 * A Used for row with what the kind's page adds for this provider: its place in the kind's provider order, and the
 * models of the provider the operator turned off for the kind (`turnedOff`), which serve nothing there while the
 * account still serves the kind's other models.
 */
type UsedForRowWithList = AccountUsedForRow & { position?: number; turnedOff?: string[] };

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
    const turnedOff = row.kind === "chat" ? [] : readTurnedOffModelsOfProvider(row.kind, provider);
    return turnedOff.length > 0 ? { ...row, turnedOff } : row;
  });
  if (!marked.some((row) => row.routable)) {
    return marked;
  }
  const orders = await currentProviderOrders();
  return marked.map((row) => {
    const position = row.routable ? providerPosition(orders, row.kind, provider) : undefined;
    return position ? { ...row, position } : row;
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

export async function switchOnAccountUses(
  profileId: string,
  kinds: readonly RoutableKind[],
  shown?: { phrase?: string },
): Promise<"ok" | "gone" | "billing" | "uses"> {
  const agentDir = resolvePlayerOneCodingAgentDir();
  const wasRoutableForChat = isRoutableOwnChatAccountNow(profileId);
  // Asked again at Allow: the card was raised a while ago, and the account under its id may have changed since.
  const rows = accountUsedFor({ store: store(), profileId });
  if (!rows) {
    return "gone";
  }
  const verdict = cardTermsVerdict(rows, kinds, shown?.phrase);
  if (verdict !== "holds") {
    return verdict;
  }
  if (store().accountKindPlaces?.[profileId]?.stepOpenAt !== undefined) {
    const places = Object.fromEntries(kinds.map((kind) => [kind, "routable" as const]));
    const result = await confirmAccountPlaces({ profileId, places, via: "use-for", agentDir });
    if (!result.found) {
      return "gone";
    }
  } else {
    for (const kind of kinds) {
      if (
        !(await placeAccountForKind({ profileId, kind, place: "routable", yes: { via: "use-for" }, agentDir })).found
      ) {
        return "gone";
      }
    }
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
    // A use that cannot add to a bill (in a plan, included, free) is anyone's to switch on (`providers` use_for).
    const cannotBill = place === "routable" && currentRows?.find((row) => row.kind === kind)?.canBill === false;
    if (place !== "not_routable" && !cannotBill && !isOperatorCaller(client)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_ONLY_UP));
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
      const beforeWrite =
        place !== "not_routable"
          ? (lockedStore: AuthProfileStore) => {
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
          ...(beforeWrite ? { beforeWrite } : {}),
          agentDir,
        });
        if (lockedRefusal !== null) {
          respond(false, undefined, billingChangedError(kind, lockedRefusal, shown));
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
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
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
      respond(
        true,
        { ok: true, profileId, stepOpen, rows: await withPositions(profileId, rows, authStore) },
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
    try {
      const current = accountUsedFor({ store: store(), profileId });
      if (!current) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown provider account: ${profileId}`));
        return;
      }
      const wasRoutableForChat = isRoutableOwnChatAccountNow(profileId);
      const places: Partial<Record<RoutableKind, AccountPlace>> = {};
      for (const entry of params.places) {
        places[entry.kind] = entry.place;
      }
      const result = await confirmAccountPlaces({
        profileId,
        places,
        via: "add",
        agentDir: resolvePlayerOneCodingAgentDir(),
      });
      if (!result.found) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown provider account: ${profileId}`));
        return;
      }
      forgetProviderOrders();
      emitCatalogChanged("providers.confirmPlaces");
      afterChatUseMayHaveStarted({ profileId, wasRoutableForChat });
      placeLog.info(
        `evt=account_places_confirmed provider=${providerFromProfileId(profileId) ?? "unknown"} closed=${result.closed} on=${
          Object.values(result.places).filter((place) => place === "routable").length
        }`,
      );
      respond(true, { ok: true, profileId, closed: result.closed, rows: await usedForRows(profileId) }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  // An agent may not move an API key into the routable list on its own: it
  // billed per token whenever a subscription is at its limit. The chat the
  // routable-keys notice's button opens holds a one-time grant for exactly the
  // accounts the notice named; this redeems it and places the account, for chat.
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
      // Check first, use it up only once the account is placed: an unknown account
      // must not burn the grant.
      if (!(await redeemRoutableGrant({ token: grant, profileId, dryRun: true }))) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "that grant does not cover this account: the operator makes a key routable with the notice's button or on the Accounts page",
          ),
        );
        return;
      }
      const wasRoutableForChat = isRoutableOwnChatAccountNow(profileId);
      const written = await placeAccountForKind({
        profileId,
        kind: "chat",
        place: "routable",
        yes: { via: "grant" },
        agentDir: resolvePlayerOneCodingAgentDir(),
      });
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
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
};
