import { type Api, calculateCost, type Model, type Usage } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, type ModelHandle, useFixtureCatalogue } from "../../test/helpers/models.js";
import { accountPlanMetadata } from "../canon/account-plan.js";
import type { AuthProfileStore } from "./auth-profiles.js";

const storeLoads = vi.hoisted(() => ({ calls: 0, store: undefined as AuthProfileStore | undefined }));

vi.mock("./auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles.js")>()),
  ensureAuthProfileStore: () => {
    storeLoads.calls += 1;
    return storeLoads.store;
  },
}));

const { accountPlanZeroesCost, applyAccountPlanCost } = await import("./account-plan-cost.js");

// The fixture's priced provider with the plan switch, and one without the switch.
const PLAN = () => fixtureModel("plan-priced");
const NO_SWITCH = () => fixtureModel("notes-default");

function modelFor(handle: ModelHandle): Model<Api> {
  const { row } = handle;
  return {
    id: row.id,
    name: row.name,
    api: row.api as Api,
    provider: row.provider,
    baseUrl: "https://fixture.invalid/v1",
    reasoning: row.reasoning,
    input: ["text"],
    cost: { ...row.cost!, tiers: [{ inputTokensAbove: 1, input: 9, output: 9, cacheRead: 9, cacheWrite: 9 }] },
    contextWindow: row.contextWindow!,
    maxTokens: row.maxTokens!,
  } as Model<Api>;
}

function storeWith(provider: string, accounts: Record<string, "on" | "off" | undefined>): AuthProfileStore {
  const profiles: AuthProfileStore["profiles"] = {};
  for (const [label, plan] of Object.entries(accounts)) {
    profiles[`${provider}:${label}`] = {
      type: "api_key",
      provider,
      ...(plan ? { metadata: accountPlanMetadata(plan === "on") } : {}),
    } as AuthProfileStore["profiles"][string];
  }
  return { version: 1, profiles };
}

function usage(): Usage {
  return {
    input: 1_000_000,
    output: 1_000_000,
    cacheRead: 1_000_000,
    cacheWrite: 1_000_000,
    totalTokens: 4_000_000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

describe("an account on a plan costs nothing per token", () => {
  useFixtureCatalogue();
  beforeEach(() => {
    storeLoads.calls = 0;
    storeLoads.store = undefined;
  });

  it("needs both halves: the catalogue's switch and the operator's answer", () => {
    const provider = PLAN().provider;
    expect(accountPlanZeroesCost(provider, { metadata: accountPlanMetadata(true) })).toBe(true);
    expect(accountPlanZeroesCost(provider, { metadata: accountPlanMetadata(false) })).toBe(false);
    expect(accountPlanZeroesCost(provider, {})).toBe(false);
    expect(accountPlanZeroesCost(provider, undefined)).toBe(false);
    // A stored "on" on a provider whose catalogue does not ask the question is
    // an answer to nothing: the listed price stands.
    expect(accountPlanZeroesCost(NO_SWITCH().provider, { metadata: accountPlanMetadata(true) })).toBe(false);
  });

  it("hands the provider call a complete zero cost for an account marked on, tiers and all", () => {
    const model = modelFor(PLAN());
    const store = storeWith(model.provider, { work: "on" });

    const priced = applyAccountPlanCost(model, { profileId: `${model.provider}:work` }, { store });

    expect(priced).not.toBe(model);
    expect(priced.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(priced).toMatchObject({ id: model.id, provider: model.provider, contextWindow: model.contextWindow });
    // pi-ai's own pricing, the one that fills a message's usage.cost, records nothing.
    expect(calculateCost(priced, usage()).total).toBe(0);
    // The caller's model is not touched: the next attempt starts from the listed price.
    expect(calculateCost(model, usage()).total).toBeGreaterThan(0);
  });

  it("prices each account as itself, so a failover onto another account is priced as that one", () => {
    const model = modelFor(PLAN());
    const store = storeWith(model.provider, { flat: "on", metered: "off", unanswered: undefined });

    expect(applyAccountPlanCost(model, { profileId: `${model.provider}:flat` }, { store }).cost.input).toBe(0);
    expect(applyAccountPlanCost(model, { profileId: `${model.provider}:metered` }, { store })).toBe(model);
    expect(applyAccountPlanCost(model, { profileId: `${model.provider}:unanswered` }, { store })).toBe(model);
    expect(applyAccountPlanCost(model, { profileId: `${model.provider}:gone` }, { store })).toBe(model);
  });

  it("leaves a call with no account alone: an environment key or an inline key is per token", () => {
    const model = modelFor(PLAN());
    const store = storeWith(model.provider, { work: "on" });
    expect(applyAccountPlanCost(model, { profileId: undefined }, { store })).toBe(model);
    expect(applyAccountPlanCost(model, null, { store })).toBe(model);
  });

  it("reads the store only for a provider whose catalogue declares the switch", () => {
    const withoutSwitch = modelFor(NO_SWITCH());
    storeLoads.store = storeWith(withoutSwitch.provider, { work: "on" });
    expect(
      applyAccountPlanCost(withoutSwitch, { profileId: `${withoutSwitch.provider}:work` }, { agentDir: "/x" }),
    ).toBe(withoutSwitch);
    expect(storeLoads.calls).toBe(0);

    const withSwitch = modelFor(PLAN());
    storeLoads.store = storeWith(withSwitch.provider, { work: "on" });
    const priced = applyAccountPlanCost(withSwitch, { profileId: `${withSwitch.provider}:work` }, { agentDir: "/x" });
    expect(priced.cost.output).toBe(0);
    expect(storeLoads.calls).toBe(1);
  });

  it("keeps the listed price when the store cannot be read", () => {
    const model = modelFor(PLAN());
    storeLoads.store = undefined;
    expect(applyAccountPlanCost(model, { profileId: `${model.provider}:work` }, { agentDir: "/x" })).toBe(model);
  });
});
