import { describe, expect, it } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";
import { SIGN_IN_KINDS } from "../canon/routing-kinds.js";
import { newAccountPreview } from "./new-account-preview.js";
import { kindsServedByAccount } from "./provider-offers.js";

/**
 * What the Add an account dialog is told about a provider before it is added:
 * what a new key and a new sign-in would serve (the canon's own answer) and how
 * each would bill when first stored, never more generously than it will.
 */

useFixtureCatalogue();

const OAUTH_PLAN = "player-one-fixture-l5-oauth";
const DECLINABLE = "player-one-fixture-l9-declinable";

describe("newAccountPreview", () => {
  it("serves what the canon says an account of that kind serves", () => {
    const api = fixtureModel("api-flagship").provider;
    const preview = newAccountPreview(api);
    expect(preview.key.serves).toEqual(kindsServedByAccount({ provider: api, signIn: false }));
    expect(preview.key.serves).toContain("chat");
    expect(preview.signIn.serves).toEqual(kindsServedByAccount({ provider: api, signIn: true }));
    for (const kind of preview.signIn.serves) {
      expect(SIGN_IN_KINDS).toContain(kind);
    }
  });

  it("bills a per-token provider's key per use", () => {
    expect(newAccountPreview(fixtureModel("api-flagship").provider).key.phrase).toBe("pay_per_use");
  });

  it("puts a sign-in on the plan where the catalogue says a sign-in is one, and the same provider's key per use", () => {
    const preview = newAccountPreview(OAUTH_PLAN);
    expect(preview.signIn.phrase).toBe("in_your_plan");
    expect(preview.key.phrase).toBe("pay_per_use");
  });

  it("puts a key on the plan where every account is, unless declined", () => {
    expect(newAccountPreview(DECLINABLE).key.phrase).toBe("in_your_plan");
  });

  it("bills a key per use where the operator has to mark it on a plan, since a new key is not marked yet", () => {
    expect(newAccountPreview(fixtureModel("plan-default").provider).key.phrase).toBe("pay_per_use");
  });

  it("names a custom endpoint's key by the canon's kinds and never calls it free", () => {
    const preview = newAccountPreview("custom");
    expect(preview.key.serves).toEqual(["chat", "image-generation"]);
    expect(preview.key.phrase).toBe("pay_per_use");
  });
});
