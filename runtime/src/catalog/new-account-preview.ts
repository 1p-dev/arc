import { accountKindOf } from "../canon/account-kind.js";
import { billingPhraseOfRow, type BillingPhrase } from "../canon/billing-phrase.js";
import type { RoutingKind } from "../canon/routing-kinds.js";
import { curatedProviderBillingFacts } from "./curated-models.js";
import { kindsServedByAccount } from "./provider-offers.js";

/**
 * What a new account of a provider would serve and how it would bill, before it
 * is added: the Add an account dialog groups its cards by the kinds and shows the
 * phrase on each, so it never works out what a sign-in serves or how a key bills
 * itself (the canon owns both: `kindsServedByAccount`, `accountKindOf`,
 * `billingPhraseOfRow`).
 *
 * `key` is an API key, `signIn` a sign-in, as each is first stored: a key the
 * operator has not marked on a plan, which bills per use unless the catalogue
 * puts every account of the provider on its plan. The last step of adding then
 * shows the runtime's own answer, use by use (`providers.usedFor`).
 */
export type NewAccountPreview = {
  /** The routing kinds the account would serve, in the canon's order. */
  serves: RoutingKind[];
  /** How it would bill. */
  phrase: BillingPhrase;
  /** Connecting this way ends the operator's stored free Player One AI trial at once. */
  endsTrialOnConnect?: true;
  /** Connecting with the card's "on a plan" switch enabled ends the operator's stored free Player One AI trial. */
  endsTrialIfOnPlan?: true;
  /** Arc could not read its account store to tell whether connecting this way ends a free Player One AI trial. */
  endsTrialUnknown?: true;
  /** Arc could not read its account store to tell whether connecting with "on a plan" ends a free AI trial. */
  endsTrialUnknownIfOnPlan?: true;
};

export function newAccountPreview(provider: string): { key: NewAccountPreview; signIn: NewAccountPreview } {
  const facts = curatedProviderBillingFacts(provider);
  const preview = (signIn: boolean): NewAccountPreview => ({
    serves: kindsServedByAccount({ provider, signIn }),
    phrase: billingPhraseOfRow({
      accountKind: accountKindOf(facts, { signIn, onPlan: false, declinedPlan: false, apiKey: !signIn }),
    }),
  });
  return { key: preview(false), signIn: preview(true) };
}
