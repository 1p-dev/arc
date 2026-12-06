import { beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";

// The need tier reads the account's own "Unattended work" switch from the auth store the runtime holds in memory
// (T-1206), beside the provider's terms. Stub the store and the plan predicates as `model-picks.test.ts` does.
vi.mock("./subscription-served.js", () => ({ isSubscriptionServedByStore: () => false }));
vi.mock("./account-plan-predicate.js", () => ({ accountPlanZeroesCost: () => false }));
const storeState = vi.hoisted(() => ({ store: { version: 1, profiles: {} } as Record<string, unknown> }));
vi.mock("./auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => storeState.store,
}));

const { accountAllowsJob, pickFor, resetModelPicksForTests } = await import("./model-picks.js");

useFixtureCatalogue();

const API = fixtureModel("l7-flagship").provider;
const OFF = { allowed: false, by: "operator", at: "2026-12-06T17:00:00.000Z" };

beforeEach(() => {
  resetModelPicksForTests();
  storeState.store = {
    version: 1,
    profiles: {
      "api:off": { type: "api_key", provider: API, key: "sk-fixture-off" }, // secret-scan-ok: inert fixture
      "api:on": { type: "api_key", provider: API, key: "sk-fixture-on" }, // secret-scan-ok: inert fixture
    },
    unattendedUse: { "api:off": OFF },
  };
});

describe("a pick by need and the account's Unattended work switch (T-1206)", () => {
  it("refuses a job no person watches on an account whose switch is off, naming the switch", () => {
    const pick = pickFor("cheap", { cfg: {}, account: { provider: API, profileId: "api:off" }, attended: false });
    expect(pick.source).toBe("none");
    expect(pick.source === "none" ? pick.refusedBy : undefined).toBe("background-use");
    expect(pick.source === "none" ? pick.refused : "").toContain('"Unattended work" switch is off');
  });

  it("keeps picking for an attended job on that account, and for an unattended one on an account left on", () => {
    expect(
      pickFor("cheap", { cfg: {}, account: { provider: API, profileId: "api:off" }, attended: true }).source,
    ).toBe("catalogue");
    expect(
      pickFor("cheap", { cfg: {}, account: { provider: API, profileId: "api:on" }, attended: false }).source,
    ).toBe("catalogue");
  });

  it("accountAllowsJob reads the account's switch for an unattended job, and nothing when no account is named", () => {
    expect(accountAllowsJob(API, false, "api:off")).toBe(false);
    expect(accountAllowsJob(API, true, "api:off")).toBe(true);
    expect(accountAllowsJob(API, false, "api:on")).toBe(true);
    expect(accountAllowsJob(API, false)).toBe(true);
  });
});
