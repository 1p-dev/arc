import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";
import type { EasyConfig } from "../config/config.js";

// The plan answer is the one account-plan predicate's; stub it so a fixture
// provider can be "served on a plan" without an auth store.
const isSubscriptionServed = vi.fn<(provider: string) => boolean>();
vi.mock("./tools/model-billing.js", () => ({
  isSubscriptionServed: (provider: string) => isSubscriptionServed(provider),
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
