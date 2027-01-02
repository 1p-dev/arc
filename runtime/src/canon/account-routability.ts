/**
 * Canon fact: whether an account may be picked by Player One by itself, for
 * one KIND of use.
 *
 * "Automatic" is any choice Player One makes without being told for that use.
 * "On purpose" is a choice the operator or an agent names for that use. An
 * account that is not used automatically for a kind is never picked for it by
 * itself and never a failover target, and still serves when it is chosen on
 * purpose (a pin, an account named by the user for a chat). Frank, 2026-11-12
 * to 2026-11-14 (private-repo/1p/plans/routable-model-lists, sections 02
 * and 05).
 *
 * AN ACCOUNT'S PLACE IS KEPT FOR EACH KIND IT SERVES (routing experience,
 * section 05): "use this key for speech and never for chat" is two stored
 * values, and each is honoured. {@link resolveAccountRoutability} takes the
 * kind and the place stored for it; `agents/auth-profiles/routability.ts` is
 * the one reader that finds that place in the credential store.
 *
 * THE PLACE IS DECIDED ONCE (Frank, 2026-11-14: "if there's no other kind then
 * it goes in as routable, ONCE - it doesnt automatically do that.. just when
 * they add it"). When an account is added, {@link placementsForNewAccount}
 * answers for each kind it serves, and the answers are stored. They are never
 * evaluated again: removing the subscription later does not make a key
 * routable, and adding one later does not demote it. Only the operator moves an
 * account. An account with no stored place at all (a subscription, an included
 * account, a keyless endpoint, a key added by a path that bypasses the store's
 * add, or one from before Used for existed) is routable for every kind. An
 * account whose places WERE stored, and that serves a kind it has no place for,
 * gained that kind after its places were decided (a catalogue update, a new
 * call voice): a use of it that can bill is not used automatically until the
 * operator's yes ({@link placeOfUnstoredKind}).
 *
 * A PLAN COVERS A KIND when a subscription or an included account that serves
 * the kind is connected and not switched off (a sign-in that has lapsed still
 * counts). A free provider is no plan and keeps nothing out, or a key for
 * search would be kept out by DuckDuckGo.
 *
 * A USE THAT CAN BILL STARTS OFF until the last step of adding the account
 * confirms it ({@link placementsForNewAccount} with `holdBillingUses`): it is
 * stored not routable and the account is marked as awaiting that step, so no
 * path, an agent's connect included, makes a use that bills automatic. A router
 * connection added that way always waits for that step, also where a plan covers
 * the kind and the default is off ({@link lastStepIsOpen}).
 *
 * When nothing routable can serve, routing does not fall back to a not-routable
 * account: the chat's model control reads "Select a model" and the person picks
 * one, which pins it for that chat; any other turn fails with a card naming the
 * fix.
 *
 * The answers Frank gave in phase 1 are each one function or constant here, so
 * another answer changes this file and its test and nothing else:
 *
 *   1. {@link placementForNewAccount}: an API key added where no plan covers the
 *      kind goes in routable; where a plan covers it, in not routable.
 *   2. {@link EXISTING_KEYS_TAKE_NEW_DEFAULT}: the keys already connected are
 *      placed once at the upgrade by the same rule, with one notice.
 *   3. {@link CHAIN_KEYS_STAY_ROUTABLE_AT_UPGRADE}: at the upgrade, a key whose
 *      provider an operator-written chain already names goes in routable.
 */

import type { AccountKind } from "./account-kind.js";
import { type BillingPhrase, billingPhraseOfRow, phraseCanBill } from "./billing-phrase.js";
import type { RoutingKind } from "./routing-kinds.js";

/** The kinds of use that read the rule: the canon's one list (`routing-kinds.ts`). */
export type RoutableKind = RoutingKind;

/** Where an account was placed for a kind. An account never placed for a kind has no entry and is routable for it. */
export const ACCOUNT_PLACES = ["routable", "not_routable"] as const;
export type AccountPlace = (typeof ACCOUNT_PLACES)[number];

export function isAccountPlace(value: unknown): value is AccountPlace {
  return typeof value === "string" && (ACCOUNT_PLACES as readonly string[]).includes(value);
}

/** Why an account is not routable for a kind: it was placed in the not-routable list, when it was added or since. */
export type NotRoutableReason = "placed_not_routable";

export type AccountRoutability = { routable: true } | { routable: false; reason: NotRoutableReason };

/** Answer 2: the API keys already connected are placed once at the upgrade, by the same rule, with one notice. */
export const EXISTING_KEYS_TAKE_NEW_DEFAULT = true;

/** Answer 3: at the upgrade, a key whose provider an operator-written chain names stays routable. */
export const CHAIN_KEYS_STAY_ROUTABLE_AT_UPGRADE = true;

/**
 * Where an account stands for a kind it has no stored place for (the coordinator's item 5 under Frank's rule,
 * 2026-11-16: nothing that can bill is used automatically until the operator said yes, for that use). An account whose
 * places were stored GAINED the kind after they were decided, so a use of it that can bill is held until their yes;
 * one that cannot bill, and an account with no stored places at all (from before Used for existed, or never placed),
 * keep the old answer, routable, so an upgrade holds nothing it did not hold before. Undefined: no place, routable.
 */
export function placeOfUnstoredKind(facts: { hasStoredPlaces: boolean; canBill: boolean }): AccountPlace | undefined {
  return facts.hasStoredPlaces && facts.canBill ? "not_routable" : undefined;
}

/**
 * Where the operator's yes to one account use came from (Frank, 2026-11-16: the operator's yes to every use that
 * bills is recorded): the last step of adding the account (or an add that did not hold its uses), a switch on a page,
 * the use_for card, the model-allow card, the upgrade notice's grant, or the upgrade that recorded every use already
 * automatic, so no instance changed. Stored data: a value is never renamed.
 */
export const ACCOUNT_YES_VIAS = ["add", "page", "use-for", "model-allow", "grant", "upgrade"] as const;
export type AccountYesVia = (typeof ACCOUNT_YES_VIAS)[number];

export function isAccountYesVia(value: unknown): value is AccountYesVia {
  return typeof value === "string" && (ACCOUNT_YES_VIAS as readonly string[]).includes(value);
}

/**
 * The operator's yes to one account's use for one kind, kept beside its place: who (the operator, or the upgrade that
 * recorded what was already automatic), when (ms), from where, and how the use billed when they said it.
 */
export type AccountYes = {
  by: "operator" | "upgrade";
  at: number;
  via: AccountYesVia;
  phrase: BillingPhrase;
};

/**
 * THE RULE for a use that bills, once an instance keeps the operator's yes (`yesKept`, set by the upgrade that
 * recorded every use already automatic): an account placed for a use, or never placed, is used automatically for it
 * only with a recorded yes while the use can bill. Without one it waits for the operator's OK, whatever wrote the
 * place: a key a path stored with no place, a use switched on by something that is not the operator. A yes counts
 * only for what it was given to: one given while the use could bill covers it (a key swapped for a key keeps it, Frank's
 * answer 4), and one given while it could not (a sign-in's) does not cover a use that bills now, so a change in how a
 * use bills asks again; a plan whose provider says that use past it bills is no such change, and its caller answers
 * `canBill` with no. A use that cannot bill needs no yes. Before the records are kept the place alone answers, with
 * `placeOfUnstoredKind` for a kind an account gained later, so the upgrade holds nothing it did not. `canBill` is asked
 * only when it decides.
 */
export function placeWithOperatorYes(facts: {
  place: AccountPlace | undefined;
  yesKept: boolean;
  yes: Pick<AccountYes, "phrase"> | undefined;
  canBill: () => boolean;
}): AccountPlace | undefined {
  if (facts.place === "not_routable" || !facts.yesKept) {
    return facts.place;
  }
  if (facts.yes && phraseCanBill(facts.yes.phrase)) {
    return facts.place;
  }
  return facts.canBill() ? "not_routable" : facts.place;
}

/**
 * The rule for an account's place for one kind: the stored place (the
 * operator's, or the add-time placement) is the whole answer. `kind` names the
 * use the place was stored for; the reader that found `place` asked for it.
 */
export function resolveAccountRoutability(params: { kind: RoutableKind; place?: AccountPlace }): AccountRoutability {
  return params.place === "not_routable" ? { routable: false, reason: "placed_not_routable" } : { routable: true };
}

/**
 * Answer 1: where a newly added account goes for ONE kind. A subscription, an
 * included account and a keyless endpoint are routable. An API key is routable
 * where no plan covers the kind, and not routable where one does. A key for a
 * provider that does not serve the kind is routable (the place only matters for
 * a kind the account serves). Decided once, when the account is added.
 */
export function placementForNewAccount(facts: {
  kind: RoutableKind;
  accountKind: AccountKind | undefined;
  /** The account is a local endpoint's stand-in key: it bills nothing. */
  keyless?: boolean;
  /** The account serves this kind. */
  servesKind: boolean;
  /** A subscription or included account, other than this one, serves this kind. */
  planCoversKind: boolean;
}): AccountPlace {
  if (facts.accountKind !== "api" || facts.keyless || !facts.servesKind) {
    return "routable";
  }
  return facts.planCoversKind ? "not_routable" : "routable";
}

/** One kind of a new account's placements: what the default proposes, and what is stored. */
export type NewAccountPlacement = {
  kind: RoutableKind;
  /** What the default proposes for the kind. */
  proposed: AccountPlace;
  /** What is stored: the proposal, except a use that can bill while the last step is still held. */
  place: AccountPlace;
  /** The proposal is routable but the use can bill, so it is stored off until the last step confirms it. */
  held: boolean;
  phrase: BillingPhrase;
};

/**
 * The placements of a newly added account, one for each kind it serves
 * (`servedKinds`). `planCoveredKinds` are the kinds a subscription or included
 * account other than this one covers. With `holdBillingUses`, a use whose
 * phrase can bill is stored not routable and marked `held`, to be confirmed by
 * the last step of adding (section 05, "Adding a provider"); a subscription's,
 * an included account's and a free provider's uses are on at once.
 */
export function placementsForNewAccount(facts: {
  accountKind: AccountKind | undefined;
  keyless?: boolean;
  /** Its provider said usage past its plan bills (`billing-phrase.ts`, `PAID_EXTRA_METADATA_KEY`). */
  chargedApart?: boolean;
  servedKinds: readonly RoutableKind[];
  planCoveredKinds: ReadonlySet<RoutableKind>;
  holdBillingUses: boolean;
}): NewAccountPlacement[] {
  const phrase = billingPhraseOfRow({
    accountKind: facts.accountKind,
    keyless: facts.keyless,
    chargedApart: facts.chargedApart,
  });
  const canBill = phraseCanBill(phrase);
  return facts.servedKinds.map((kind) => {
    const proposed = placementForNewAccount({
      kind,
      accountKind: facts.accountKind,
      keyless: facts.keyless,
      servesKind: true,
      planCoversKind: facts.planCoveredKinds.has(kind),
    });
    const held = facts.holdBillingUses && canBill && proposed === "routable";
    return { kind, proposed, place: held ? "not_routable" : proposed, held, phrase };
  });
}

/**
 * Whether the last step of adding an account stays open for the operator: a use is held until they confirm it, or the
 * account is a router connection with a use that can bill. A router is asked about every time it is added, whatever
 * else is connected, so a plan that covers the kind decides only how the step's switch starts. Without
 * `holdBillingUses` the add has no last step.
 */
export function lastStepIsOpen(facts: {
  placements: readonly Pick<NewAccountPlacement, "held" | "phrase">[];
  holdBillingUses: boolean;
  routerConnection: boolean;
}): boolean {
  return (
    facts.holdBillingUses &&
    facts.placements.some((placement) => placement.held || (facts.routerConnection && phraseCanBill(placement.phrase)))
  );
}

/** The same rule at the upgrade, for a key already connected: a provider an operator-written chain names stays routable. */
export function placementAtUpgrade(facts: {
  accountKind: AccountKind | undefined;
  servesChat: boolean;
  otherPlanAccountServesChat: boolean;
  providerNamedInWrittenChain: boolean;
}): AccountPlace {
  if (!EXISTING_KEYS_TAKE_NEW_DEFAULT) {
    return "routable";
  }
  if (CHAIN_KEYS_STAY_ROUTABLE_AT_UPGRADE && facts.providerNamedInWrittenChain) {
    return "routable";
  }
  return placementForNewAccount({
    kind: "chat",
    accountKind: facts.accountKind,
    servesKind: facts.servesChat,
    planCoversKind: facts.otherPlanAccountServesChat,
  });
}

/** The reason in a sentence a card, a tool and Simulate print. */
export function describeNotRoutableReason(reason: NotRoutableReason): string {
  switch (reason) {
    case "placed_not_routable":
      return "it was kept out of automatic use, when it was added or since";
  }
}
