import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";
import type { EasyConfig } from "../config/config.js";

// The plan answer is the one account-plan predicate's, read from the auth store
// the runtime holds in memory; stub both so a fixture provider can be "served on
// a plan" with no auth store, and so the test can count the store reads.
const isSubscriptionServed = vi.fn<(provider: string) => boolean>();
vi.mock("./subscription-served.js", () => ({
  isSubscriptionServedByStore: (provider: string) => isSubscriptionServed(provider),
}));
const ensureAuthProfileStore = vi.fn(() => ({ version: 1, profiles: {} }));
vi.mock("./auth-profiles/store.js", () => ({
  ensureAuthProfileStore: () => ensureAuthProfileStore(),
}));

const { configuredModelPick, needChainEntries, resetModelPicksForTests } = await import("./model-picks.js");

useFixtureCatalogue();

const API = fixtureModel("l7-flagship").provider;
const PLAN = fixtureModel("plan-strong").provider;

const cfgWith = (modelPicks: Record<string, string>) =>
  ({ agents: { defaults: { modelPicks } } }) as unknown as EasyConfig;

beforeEach(() => {
  resetModelPicksForTests();
  isSubscriptionServed.mockReset();
  isSubscriptionServed.mockReturnValue(false);
  ensureAuthProfileStore.mockClear();
});

afterEach(() => {
  resetModelPicksForTests();
});

describe("a need's chain entries", () => {
  it("are the catalogue's ranking in the chain-entry grammar, each with its effort", () => {
    expect(needChainEntries({ cfg: {}, need: "cheap", orderedProviders: [API, PLAN] })).toEqual([
      `${PLAN}/plan-quick`,
      `${API}/l7-small`,
      `${PLAN}/plan-strong[low]`,
      `${API}/l7-mini[low]`,
      `${API}/l7-flagship[low]`,
    ]);
  });

  it("count a provider the account-plan predicate serves on a plan as costing nothing", () => {
    isSubscriptionServed.mockImplementation((provider) => provider === API);
    expect(needChainEntries({ cfg: {}, need: "cheap", orderedProviders: [API, PLAN] })[0]).toBe(`${API}/l7-mini[low]`);
  });

  it("ask the predicate once per provider within its window, and again after it", () => {
    needChainEntries({ cfg: {}, need: "fast", orderedProviders: [API, PLAN], now: 1_000 });
    needChainEntries({ cfg: {}, need: "cheap", orderedProviders: [API, PLAN], now: 5_000 });
    expect(isSubscriptionServed).toHaveBeenCalledTimes(2);
    needChainEntries({ cfg: {}, need: "cheap", orderedProviders: [API, PLAN], now: 12_000 });
    expect(isSubscriptionServed).toHaveBeenCalledTimes(4);
  });

  it("take the plan answer from the in-memory auth store, fetched once a call and not at all when every answer is fresh", () => {
    needChainEntries({ cfg: {}, need: "cheap", orderedProviders: [API, PLAN], now: 1_000 });
    expect(ensureAuthProfileStore).toHaveBeenCalledTimes(1);
    needChainEntries({ cfg: {}, need: "cheap", orderedProviders: [API, PLAN], now: 2_000 });
    expect(ensureAuthProfileStore).toHaveBeenCalledTimes(1);
  });

  it("lead with the operator's own pick, level and all, and keep the ranking behind it without a repeat", () => {
    const cfg = cfgWith({ cheap: `${API}/l7-mini[medium]` });
    expect(configuredModelPick(cfg, "cheap")).toBe(`${API}/l7-mini[medium]`);
    expect(configuredModelPick(cfg, "fast")).toBeUndefined();
    expect(needChainEntries({ cfg, need: "cheap", orderedProviders: [API, PLAN] })).toEqual([
      `${API}/l7-mini[medium]`,
      `${PLAN}/plan-quick`,
      `${API}/l7-small`,
      `${PLAN}/plan-strong[low]`,
      `${API}/l7-flagship[low]`,
    ]);
    // The other need is untouched.
    expect(needChainEntries({ cfg, need: "fast", orderedProviders: [API, PLAN] })[0]).toBe(`${PLAN}/plan-quick`);
  });

  it("are empty with nothing connected that can serve the need, and ignore a blank pick", () => {
    expect(needChainEntries({ cfg: cfgWith({ cheap: "  " }), need: "cheap", orderedProviders: [] })).toEqual([]);
  });
});
