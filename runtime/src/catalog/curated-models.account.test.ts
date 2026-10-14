import { describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";

// The accessor resolves a stored spelling through the id normaliser and never
// through the auth fold. The real aliases name real providers, so this file
// teaches the normalisers two fake ones: an older spelling of the notes
// provider, and a coding-plan id that only the auth fold folds into the plan
// provider.
vi.mock("../agents/provider-id.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/provider-id.js")>();
  return {
    ...actual,
    normalizeProviderId: (provider: string) =>
      provider.trim().toLowerCase() === "player-one-fixture-l5-legacy"
        ? "player-one-fixture-l5"
        : actual.normalizeProviderId(provider),
    normalizeProviderIdForAuth: (provider: string) =>
      provider.trim().toLowerCase() === "player-one-fixture-plan-coding"
        ? "player-one-fixture-plan"
        : actual.normalizeProviderIdForAuth(provider),
  };
});

import { curatedProviderAccount } from "./curated-models.js";

useFixtureCatalogue();

const plan = fixtureModel("plan-default").provider;
const notes = fixtureModel("notes-default").provider;

describe("a provider's account block", () => {
  it("is the file's notes and switches, found by the provider id in any case", () => {
    expect(curatedProviderAccount(plan)).toEqual({
      termsNote: "The fixture plan's terms restrict it to interactive coding tools.",
      billingNote: "Usage past the fixture quota is billed at list price.",
      accountPlan: true,
    });
    expect(curatedProviderAccount(`  ${notes.toUpperCase()} `)).toEqual({
      termsNote: "The fixture's terms allow evaluation use only.",
      billingNote: "The fixture bills each request at list price.",
    });
  });

  it("is found through the id normaliser, for an account stored under an older spelling", () => {
    expect(curatedProviderAccount("player-one-fixture-l5-legacy")).toEqual(curatedProviderAccount(notes));
  });

  it("is never found through the auth fold, so a plan's terms never land on another surface", () => {
    expect(curatedProviderAccount("player-one-fixture-plan-coding")).toBeUndefined();
  });

  it("is undefined for a provider whose file declares none, and for one with no file", () => {
    expect(curatedProviderAccount(fixtureModel("api-flagship").provider)).toBeUndefined();
    expect(curatedProviderAccount("player-one-fixture-nowhere")).toBeUndefined();
  });

  it("is a copy, so a caller cannot change the catalogue in hand", () => {
    const account = curatedProviderAccount(plan);
    if (account) {
      account.accountPlan = false;
    }
    expect(curatedProviderAccount(plan)?.accountPlan).toBe(true);
  });
});
