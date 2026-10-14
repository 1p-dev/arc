import { describe, expect, it } from "vitest";
import { billingImpliedByAccount } from "../catalog/catalogue-format.js";
import {
  ACCOUNT_KIND_LABELS,
  accountKindOf,
  accountKindTitle,
  type BillingFacts,
  type CredentialFacts,
  impliedBilling,
  providerAccountKind,
} from "./account-kind.js";

// Provider shapes, one per way a catalogue file bills. The account blocks are
// the real ones' shapes (catalog/models/*.jsonc), with no provider named.
const PER_TOKEN: BillingFacts = { billing: { perToken: true, plan: false } }; // secret-scan-ok -- typed runtime value, not a literal secret
const PLAN_ONLY: BillingFacts = { billing: { perToken: false, plan: true }, account: { plan: "always" } };
const SIGN_IN_IS_PLAN: BillingFacts = { billing: { perToken: true, plan: true }, account: { plan: "oauth" } };
const MARKED_ON_PLAN: BillingFacts = { billing: { perToken: true, plan: true }, account: { accountPlan: true } };
const PLAN_UNLESS_DECLINED: BillingFacts = {
  billing: { perToken: true, plan: true },
  account: { plan: "always", planUnlessDeclined: true },
};
const INCLUDED: BillingFacts = { included: true };
/** A voice-only file: no `billing`, no `account` block. */
const NO_BILLING: BillingFacts = {};

const API_KEY: CredentialFacts = { signIn: false, onPlan: false, declinedPlan: false, apiKey: true }; // secret-scan-ok -- typed runtime value, not a literal secret
const SIGN_IN: CredentialFacts = { signIn: true, onPlan: false, declinedPlan: false, apiKey: false };
/** A credential that is neither a sign-in nor a key: a keyless local endpoint's config row. */
const KEYLESS: CredentialFacts = { signIn: false, onPlan: false, declinedPlan: false, apiKey: false };
const ON: CredentialFacts = { signIn: false, onPlan: true, declinedPlan: false, apiKey: true };
const DECLINED: CredentialFacts = { signIn: false, onPlan: false, declinedPlan: true, apiKey: true };

describe("accountKindOf: one account", () => {
  it("is API on a provider that bills per token only, whatever the credential", () => {
    expect(accountKindOf(PER_TOKEN, API_KEY)).toBe("api");
    expect(accountKindOf(PER_TOKEN, SIGN_IN)).toBe("api");
    expect(accountKindOf(PER_TOKEN, undefined)).toBe("api");
  });

  it("is Subscription on a provider that bills by plan only, whatever the credential", () => {
    expect(accountKindOf(PLAN_ONLY, API_KEY)).toBe("subscription");
    expect(accountKindOf(PLAN_ONLY, undefined)).toBe("subscription");
  });

  it("on a provider that bills both ways, an API key is API and a sign-in is a Subscription", () => {
    expect(accountKindOf(SIGN_IN_IS_PLAN, API_KEY)).toBe("api");
    expect(accountKindOf(SIGN_IN_IS_PLAN, SIGN_IN)).toBe("subscription");
    // An env key states nothing, so it is the API key it is.
    expect(accountKindOf(SIGN_IN_IS_PLAN, undefined)).toBe("api");
  });

  it("on a provider whose accounts say which, an account marked on a plan is a Subscription", () => {
    expect(accountKindOf(MARKED_ON_PLAN, ON)).toBe("subscription");
    expect(accountKindOf(MARKED_ON_PLAN, API_KEY)).toBe("api");
    // A sign-in proves nothing here: the switch is the provider's rule.
    expect(accountKindOf(MARKED_ON_PLAN, SIGN_IN)).toBe("api");
  });

  it("on a provider on a plan unless declined, only an account the operator unticked is API", () => {
    expect(accountKindOf(PLAN_UNLESS_DECLINED, DECLINED)).toBe("api");
    expect(accountKindOf(PLAN_UNLESS_DECLINED, API_KEY)).toBe("subscription");
    expect(accountKindOf(PLAN_UNLESS_DECLINED, undefined)).toBe("subscription");
    // Declining means nothing where every account is on the plan.
    expect(accountKindOf(PLAN_ONLY, DECLINED)).toBe("subscription");
  });

  it("is Included for the platform's own provider", () => {
    expect(accountKindOf(INCLUDED, undefined)).toBe("included");
    expect(accountKindOf({ ...INCLUDED, billing: { perToken: true, plan: false } }, API_KEY)).toBe("included");
  });

  it("bills a file with no billing the way its account block implies: per token when it has none", () => {
    expect(accountKindOf(NO_BILLING, API_KEY)).toBe("api");
    expect(accountKindOf({ account: { plan: "oauth" } }, SIGN_IN)).toBe("subscription");
    expect(accountKindOf({ account: { plan: "always" } }, undefined)).toBe("subscription");
  });

  it("with no catalogue file, is API for an API key and has no answer for anything else", () => {
    // A custom provider the operator added with a key: they pay for it per use.
    expect(accountKindOf(undefined, API_KEY)).toBe("api");
    // A sign-in or a token says nothing about a plan without a file.
    expect(accountKindOf(undefined, SIGN_IN)).toBeUndefined();
    expect(accountKindOf(undefined, KEYLESS)).toBeUndefined();
    // Nor does an account that states nothing (an env key).
    expect(accountKindOf(undefined, undefined)).toBeUndefined();
  });
});

describe("providerAccountKind: every account stored for the provider", () => {
  it("with no catalogue file, is API only when every stored account is an API key", () => {
    expect(providerAccountKind(undefined, [API_KEY])).toBe("api");
    expect(providerAccountKind(undefined, [API_KEY, API_KEY])).toBe("api");
    expect(providerAccountKind(undefined, [API_KEY, SIGN_IN])).toBeUndefined();
    expect(providerAccountKind(undefined, [SIGN_IN, API_KEY])).toBeUndefined();
    expect(providerAccountKind(undefined, [])).toBeUndefined();
  });

  it("is a Subscription when a named sign-in sits beside an API key (#524)", () => {
    expect(providerAccountKind(SIGN_IN_IS_PLAN, [API_KEY, SIGN_IN])).toBe("subscription");
    expect(providerAccountKind(SIGN_IN_IS_PLAN, [SIGN_IN, API_KEY])).toBe("subscription");
  });

  it("is API when every account is an API key", () => {
    expect(providerAccountKind(SIGN_IN_IS_PLAN, [API_KEY, API_KEY])).toBe("api");
    expect(providerAccountKind(MARKED_ON_PLAN, [API_KEY])).toBe("api");
  });

  it("reads an env key (nothing stored) as an account that states nothing", () => {
    expect(providerAccountKind(SIGN_IN_IS_PLAN, [])).toBe("api");
    expect(providerAccountKind(PLAN_UNLESS_DECLINED, [])).toBe("subscription");
    expect(providerAccountKind(PER_TOKEN, [])).toBe("api");
  });

  it("stays on the plan until every stored account of a plan-unless-declined provider declined it", () => {
    expect(providerAccountKind(PLAN_UNLESS_DECLINED, [DECLINED, API_KEY])).toBe("subscription");
    expect(providerAccountKind(PLAN_UNLESS_DECLINED, [DECLINED, DECLINED])).toBe("api");
  });

  it("is Included, and nothing for an unknown provider, whatever is stored", () => {
    expect(providerAccountKind(INCLUDED, [])).toBe("included");
    expect(providerAccountKind(INCLUDED, [API_KEY])).toBe("included");
    expect(providerAccountKind(undefined, [])).toBeUndefined();
    expect(providerAccountKind(undefined, [SIGN_IN])).toBeUndefined();
  });
});

describe("the words", () => {
  it("are exactly API, Subscription and Included, with what each means", () => {
    expect(ACCOUNT_KIND_LABELS).toEqual({ api: "API", subscription: "Subscription", included: "Included" });
    expect(accountKindTitle("api")).toBe("API: an API key, billed per token by the provider.");
    expect(accountKindTitle("subscription")).toBe("Subscription: a plan or sign-in, not a pay-per-token key.");
    expect(accountKindTitle("included")).toBe("Included: provided with Player One, at no cost to you.");
  });
});

describe("impliedBilling", () => {
  it("states the publish gate's own rule (billingImpliedByAccount) for every account shape", () => {
    const shapes: BillingFacts["account"][] = [
      undefined,
      {},
      { plan: "always" },
      { plan: "always", planUnlessDeclined: true },
      { plan: "oauth" },
      { accountPlan: true },
      { accountPlan: false },
      { plan: "oauth", accountPlan: true },
    ];
    for (const account of shapes) {
      expect(impliedBilling(account), JSON.stringify(account)).toEqual(billingImpliedByAccount(account));
    }
  });
});
