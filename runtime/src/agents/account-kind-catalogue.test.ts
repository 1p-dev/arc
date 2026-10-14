/**
 * The account kind read from a catalogue file (curatedProviderBillingFacts)
 * and one account's credential (accountKindForCredential). The real catalogue
 * is read by role, never by id: every provider it ships has facts, they carry
 * its file's own `billing`, and a provider billed one way gives every account
 * the same kind. The fixture's included provider is "Included".
 */
import { describe, expect, it } from "vitest";
import { realCatalogue, useFixtureCatalogue } from "../../test/helpers/models.js";
import {
  curatedProviderAccount,
  curatedProviderBilling,
  curatedProviderBillingFacts,
} from "../catalog/curated-models.js";
import { accountKindForCredential } from "./account-plan-predicate.js";

const API_KEY = { type: "api_key" };
const SIGN_IN = { type: "oauth" };
const SETUP_TOKEN = { type: "token" };

describe("the shipped catalogue's billing facts", () => {
  it("has facts for every provider it ships, carrying the file's billing and plan rule", () => {
    const providers = realCatalogue.providers();
    expect(providers.length).toBeGreaterThan(0);
    for (const provider of providers) {
      const facts = curatedProviderBillingFacts(provider);
      expect(facts, provider).toBeDefined();
      const billing = curatedProviderBilling(provider);
      expect(facts?.billing, provider).toEqual(
        billing ? { perToken: billing.perToken, plan: billing.plan } : undefined, // secret-scan-ok -- typed runtime value, not a literal secret
      );
      expect(facts?.account?.plan, provider).toBe(curatedProviderAccount(provider)?.plan);
    }
  });

  it("gives every account of a provider billed one way the same kind, and splits one billed both ways by credential", () => {
    for (const provider of realCatalogue.providers()) {
      const billing = curatedProviderBilling(provider);
      if (!billing) {
        continue;
      }
      const kinds = [API_KEY, SIGN_IN, SETUP_TOKEN, undefined].map((credential) =>
        accountKindForCredential(provider, credential),
      );
      if (billing.perToken && !billing.plan) {
        expect(kinds, provider).toEqual(["api", "api", "api", "api"]);
      } else if (billing.plan && !billing.perToken) {
        expect(kinds, provider).toEqual(["subscription", "subscription", "subscription", "subscription"]);
      } else if (curatedProviderAccount(provider)?.plan === "oauth") {
        // A sign-in (OAuth, or a setup token) is the plan; an API key and an env key are per token.
        expect(kinds, provider).toEqual(["api", "subscription", "subscription", "api"]);
      }
    }
  });

  it("has no facts for a provider it has no file for, so only an API key gives a kind", () => {
    expect(curatedProviderBillingFacts("self-hosted-endpoint")).toBeUndefined();
    expect(accountKindForCredential("self-hosted-endpoint", API_KEY)).toBe("api");
    expect(accountKindForCredential("self-hosted-endpoint", { type: "oauth" })).toBeUndefined();
    expect(accountKindForCredential("self-hosted-endpoint", { type: "token" })).toBeUndefined();
    expect(accountKindForCredential("self-hosted-endpoint", undefined)).toBeUndefined();
  });
});

describe("the fixture's included provider", () => {
  useFixtureCatalogue();

  it("is Included for any account, its facts saying so", () => {
    expect(curatedProviderBillingFacts("player-one-fixture-l18")).toEqual({ included: true });
    expect(accountKindForCredential("player-one-fixture-l18", API_KEY)).toBe("included");
    expect(accountKindForCredential("player-one-fixture-l18", undefined)).toBe("included");
  });
});
