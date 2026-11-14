import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";
import type { PlayerOneConfig } from "../config/config.js";

// The plan answer comes from the auth store the runtime holds in memory: the
// account's own credential when it names a profile, else the provider's. Stub
// the store and both predicates, so a fixture account can be "on a plan" and
// the test can count the reads.
const isSubscriptionServed = vi.fn<(provider: string) => boolean>();
vi.mock("./subscription-served.js", () => ({
  isSubscriptionServedByStore: (provider: string) => isSubscriptionServed(provider),
}));
const accountPlanZeroesCost = vi.fn<(provider: string, credential: unknown) => boolean>();
vi.mock("./account-plan-predicate.js", () => ({
  accountPlanZeroesCost: (provider: string, credential: unknown) => accountPlanZeroesCost(provider, credential),
}));
const ensureAuthProfileStore = vi.fn(() => ({
  version: 1,
  profiles: { "api:work": { type: "api_key", provider: "player-one-fixture-l7" } } as Record<string, unknown>,
}));
vi.mock("./auth-profiles/store.js", () => ({
  ensureAuthProfileStore: () => ensureAuthProfileStore(),
}));

const {
  accountAllowsJob,
  cheapestFor,
  configuredModelPick,
  fastestFor,
  pickChainEntries,
  pickFor,
  resetModelPicksForTests,
} = await import("./model-picks.js");

useFixtureCatalogue();

const API = fixtureModel("l7-flagship").provider;
const PLAN = fixtureModel("plan-strong").provider;
const TRIAL = fixtureModel("trial-free").provider;

const cfgWith = (modelPicks: Record<string, string>) =>
  ({ agents: { defaults: { modelPicks } } }) as unknown as PlayerOneConfig;

const refs = (pick: ReturnType<typeof pickFor>) => (pick.ref ? pickChainEntries(pick) : []);

beforeEach(() => {
  resetModelPicksForTests();
  isSubscriptionServed.mockReset().mockReturnValue(false);
  accountPlanZeroesCost.mockReset().mockReturnValue(false);
  ensureAuthProfileStore.mockClear();
});

afterEach(() => {
  resetModelPicksForTests();
});

describe("a pick by need", () => {
  it("ranks the account's own rows only, each at the effort a pick runs it at", () => {
    const pick = pickFor("cheap", { cfg: {}, account: { provider: API }, attended: true });
    expect(pick.source).toBe("catalogue");
    expect(refs(pick)).toEqual([`${API}/l7-small`, `${API}/l7-mini[low]`, `${API}/l7-flagship[low]`]);
    expect(refs(pickFor("cheap", { cfg: {}, account: { provider: PLAN }, attended: true }))).toEqual([
      `${PLAN}/plan-quick`,
      `${PLAN}/plan-strong[low]`,
    ]);
  });

  it("never picks a model kept out of automatic use, but takes the next, and keeps the operator's own pick", () => {
    const base = pickFor("cheap", { cfg: {}, account: { provider: API }, attended: true });
    const [top, ...rest] = refs(base);
    const kept = new Set([`${API}/l7-small`]);
    const routable = (ref: { provider: string; model: string }) => !kept.has(`${ref.provider}/${ref.model}`);
    const next = pickFor("cheap", { cfg: {}, account: { provider: API }, attended: true, routable });
    expect(top).toBe(`${API}/l7-small`);
    expect(refs(next)).toEqual(rest);
    // A need the operator set by hand is a choice on purpose: it stays even when it is in the list.
    const configured = pickFor("cheap", {
      cfg: cfgWith({ cheap: `${API}/l7-small` }),
      account: { provider: API },
      attended: true,
      routable,
    });
    expect(configured.source).toBe("modelPicks");
    expect(refs(configured)[0]).toBe(`${API}/l7-small`);
  });

  it("names the same methods for each need", () => {
    const params = { cfg: {}, attended: true };
    expect(cheapestFor({ provider: API }, params)).toEqual(pickFor("cheap", { ...params, account: { provider: API } }));
    expect(fastestFor({ provider: API }, params)).toEqual(pickFor("fast", { ...params, account: { provider: API } }));
  });

  it("asks the account's own credential whether it is on a plan, and the provider's without a profile", () => {
    pickFor("cheap", { cfg: {}, account: { provider: API, profileId: "api:work" }, attended: true, now: 1_000 });
    expect(accountPlanZeroesCost).toHaveBeenCalledWith(API, { type: "api_key", provider: API });
    expect(isSubscriptionServed).not.toHaveBeenCalled();
    pickFor("cheap", { cfg: {}, account: { provider: PLAN }, attended: true, now: 1_000 });
    expect(isSubscriptionServed).toHaveBeenCalledWith(PLAN);
  });

  it("asks once per account within its window, and again after it", () => {
    pickFor("fast", { cfg: {}, account: { provider: API }, attended: true, now: 1_000 });
    pickFor("cheap", { cfg: {}, account: { provider: API }, attended: true, now: 5_000 });
    expect(isSubscriptionServed).toHaveBeenCalledTimes(1);
    pickFor("cheap", { cfg: {}, account: { provider: API }, attended: true, now: 12_000 });
    expect(isSubscriptionServed).toHaveBeenCalledTimes(2);
  });

  it("leads with the operator's own pick, level and all, from any account, the account's ranking behind it", () => {
    const cfg = cfgWith({ cheap: `${PLAN}/plan-strong[medium]` });
    expect(configuredModelPick(cfg, "cheap")).toBe(`${PLAN}/plan-strong[medium]`);
    expect(configuredModelPick(cfg, "fast")).toBeUndefined();
    const pick = pickFor("cheap", { cfg, account: { provider: API }, attended: true });
    expect(pick.source).toBe("modelPicks");
    expect(refs(pick)).toEqual([`${PLAN}/plan-strong[medium]`, `${API}/l7-small`, `${API}/l7-mini[low]`]);
    // One it cannot use falls through to the account's own ranking.
    const unusable = pickFor("cheap", {
      cfg,
      account: { provider: API },
      attended: true,
      usable: (ref) => ref.provider === API,
    });
    expect(unusable.source).toBe("catalogue");
    expect(configuredModelPick(cfgWith({ cheap: "  " }), "cheap")).toBeUndefined();
  });

  it("drops what the caller cannot use, and never reaches another account for it", () => {
    const pick = pickFor("cheap", {
      cfg: {},
      account: { provider: API },
      attended: true,
      usable: (ref) => ref.model !== "l7-small",
    });
    expect(refs(pick)).toEqual([`${API}/l7-mini[low]`, `${API}/l7-flagship[low]`]);
  });
});

describe("when the account has nothing for the need", () => {
  const sessionModel = { ref: { provider: TRIAL, model: "trial-free" } };

  it("runs an attended job on its chat's own model, and says why", () => {
    const pick = pickFor("fast", { cfg: {}, account: { provider: TRIAL }, sessionModel, attended: true });
    expect(pick.source).toBe("session-model");
    expect(pick.ref).toEqual(sessionModel.ref);
    expect(pick.source === "session-model" && pick.fellBack).toContain("terms don't allow background use");
  });

  it("gives an unattended job on an account whose terms rule out background use no pick, with the reason", () => {
    const pick = pickFor("fast", { cfg: {}, account: { provider: TRIAL }, sessionModel, attended: false });
    expect(pick.source).toBe("none");
    expect(pick.ref).toBeUndefined();
    expect(pick.source === "none" && pick.refused).toContain("terms don't allow background use");
  });

  it("runs any other job on the session's model, and refuses only when there is none", () => {
    const unknown = { provider: "player-one-fixture-ungraded-provider" };
    const own = { ref: { provider: unknown.provider, model: "m" } };
    const fallback = pickFor("cheap", { cfg: {}, account: unknown, sessionModel: own, attended: false });
    expect(fallback.source).toBe("session-model");
    expect(fallback.source === "session-model" && fallback.fellBack).toContain("no model that clears");
    expect(pickFor("cheap", { cfg: {}, account: unknown, attended: true }).source).toBe("none");
  });

  it("says whether a job may run on an account at all", () => {
    expect(accountAllowsJob(TRIAL, true)).toBe(true);
    expect(accountAllowsJob(TRIAL, false)).toBe(false);
    expect(accountAllowsJob(API, false)).toBe(true);
  });
});
