/**
 * providers_info's account rows say what kind of account each is ("API",
 * "Subscription" or "Included"), from its provider's catalogue file and the
 * row's own credential: the same rule every label in the UI reads. Fixture
 * providers only.
 */
import { describe, expect, it } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import { withAccountKind } from "./providers.js";

useFixtureCatalogue();

const SIGN_IN_PLAN = () => fixtureModel("oauth-priced").provider;
const SWITCH = () => fixtureModel("plan-priced").provider;
const DECLINABLE = () => fixtureModel("declinable-default").provider;
const PER_TOKEN = () => fixtureModel("api-flagship").provider;

describe("providers_info account rows", () => {
  it("name each account's own kind, a sign-in and an API key of one provider apart", () => {
    const provider = SIGN_IN_PLAN();
    expect(withAccountKind({ id: `${provider}:frank`, provider, type: "oauth" })).toMatchObject({
      account: "Subscription",
    });
    expect(withAccountKind({ id: `${provider}:setup`, provider, type: "token" })).toMatchObject({
      account: "Subscription",
    });
    expect(withAccountKind({ id: `${provider}:default`, provider, type: "api_key" })).toMatchObject({ account: "API" });
    expect(
      withAccountKind({ id: "env:KEY", provider: "env-spelling", canonicalProvider: provider, source: "env" }),
    ).toMatchObject({
      account: "API",
    });
  });

  it("read the operator's plan answer where the provider asks for one", () => {
    expect(withAccountKind({ provider: SWITCH(), type: "api_key", accountPlan: true })).toMatchObject({
      account: "Subscription",
    });
    expect(withAccountKind({ provider: SWITCH(), type: "api_key" })).toMatchObject({ account: "API" });
    expect(withAccountKind({ provider: DECLINABLE(), type: "api_key", accountPlanDeclined: true })).toMatchObject({
      account: "API",
    });
    expect(withAccountKind({ provider: DECLINABLE(), type: "api_key" })).toMatchObject({ account: "Subscription" });
    expect(withAccountKind({ provider: PER_TOKEN(), type: "oauth" })).toMatchObject({ account: "API" });
  });

  it("call the platform's own provider Included", () => {
    expect(withAccountKind({ provider: "player-one-fixture-l18", type: "api_key" })).toMatchObject({
      account: "Included",
    });
  });

  it("call an API key on a provider the catalogue knows nothing of API, and leave anything else there as it came", () => {
    // A custom provider the operator added with a key, from the store or from the config.
    expect(withAccountKind({ provider: "moonshot-kimi-api", type: "api_key" })).toMatchObject({ account: "API" });
    expect(withAccountKind({ provider: "moonshot-kimi-api", source: "config", type: " API_KEY " })).toMatchObject({
      account: "API",
    });
    // A keyless local endpoint's config row, a sign-in and a token say nothing about the kind.
    for (const unknown of [
      { provider: "local-llm", source: "config", type: "api_key", keyless: true },
      { provider: "self-hosted-endpoint", type: "oauth" },
      { provider: "self-hosted-endpoint", type: "token" },
      { provider: "self-hosted-endpoint", source: "env" },
    ]) {
      expect(withAccountKind(unknown)).toBe(unknown);
    }
  });
});
