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

const { accountPlanZeroesCost, accountServesOnPlan, applyAccountPlanCost } = await import("./account-plan-cost.js");

// The fixture's priced provider with the plan switch, and one without the switch.
const PLAN = () => fixtureModel("plan-priced");
const NO_SWITCH = () => fixtureModel("notes-default");
// A priced provider whose OAuth sign-in is a plan, and one every account of which is.
const OAUTH_PLAN = () => fixtureModel("oauth-priced");
const ALWAYS = () => fixtureModel("always-default");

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

/** A store of credentials of the given types, one per label. */
function storeOfTypes(provider: string, accounts: Record<string, "oauth" | "api_key" | "token">): AuthProfileStore {
  const profiles: AuthProfileStore["profiles"] = {};
  for (const [label, type] of Object.entries(accounts)) {
    profiles[`${provider}:${label}`] = { type, provider } as AuthProfileStore["profiles"][string];
  }
  return { version: 1, profiles };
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

describe("a provider's plan kind prices its turns at $0 (operator ruling: record $0)", () => {
  useFixtureCatalogue();
  beforeEach(() => {
    storeLoads.calls = 0;
    storeLoads.store = undefined;
  });

  it('a sign-in on an "oauth" provider costs nothing; an API key pays', () => {
    const provider = OAUTH_PLAN().provider;
    expect(accountPlanZeroesCost(provider, { type: "oauth" })).toBe(true);
    // A static sign-in token (a Claude setup token) draws on the subscription too.
    expect(accountPlanZeroesCost(provider, { type: "token" })).toBe(true);
    expect(accountPlanZeroesCost(provider, { type: "api_key" })).toBe(false);
    expect(accountPlanZeroesCost(provider, undefined)).toBe(false);
    // An OAuth credential proves nothing on a provider whose catalogue says no plan.
    expect(accountPlanZeroesCost(NO_SWITCH().provider, { type: "oauth" })).toBe(false);
    // Nor does the per-account answer, on a provider that does not ask for one.
    expect(accountPlanZeroesCost(provider, { type: "api_key", metadata: accountPlanMetadata(true) })).toBe(false);
  });

  it('prices each account of an "oauth" provider as itself, across a failover', () => {
    const model = modelFor(OAUTH_PLAN());
    const store = storeOfTypes(model.provider, { signin: "oauth", key: "api_key", pat: "token" });

    const signin = applyAccountPlanCost(model, { profileId: `${model.provider}:signin` }, { store });
    expect(signin.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(calculateCost(signin, usage()).total).toBe(0);
    expect(applyAccountPlanCost(model, { profileId: `${model.provider}:key` }, { store })).toBe(model);
    // A setup token is stored as `type: "token"`: a sign-in, so its turns cost nothing.
    expect(applyAccountPlanCost(model, { profileId: `${model.provider}:pat` }, { store }).cost.output).toBe(0);
    // An environment key has no stored account, so it is per token.
    expect(applyAccountPlanCost(model, { profileId: undefined }, { store })).toBe(model);
  });

  it('"always": every account is on a plan, with no account and no store read needed', () => {
    // The provider's own rows cost zero; a priced copy shows the zeroing.
    const handle = ALWAYS();
    const model = { ...modelFor(handle), cost: { input: 5, output: 5, cacheRead: 5, cacheWrite: 5 } } as Model<Api>;
    expect(accountPlanZeroesCost(model.provider, undefined)).toBe(true);
    expect(accountServesOnPlan(model.provider, undefined, { agentDir: "/x" })).toBe(true);
    expect(applyAccountPlanCost(model, { profileId: undefined }, { agentDir: "/x" }).cost.input).toBe(0);
    expect(applyAccountPlanCost(model, { profileId: `${model.provider}:any` }, { agentDir: "/x" }).cost.output).toBe(0);
    expect(storeLoads.calls).toBe(0);
  });

  it('reads the store for an "oauth" provider only when there is an account to ask about', () => {
    const model = modelFor(OAUTH_PLAN());
    storeLoads.store = storeOfTypes(model.provider, { signin: "oauth" });
    expect(applyAccountPlanCost(model, { profileId: undefined }, { agentDir: "/x" })).toBe(model);
    expect(storeLoads.calls).toBe(0);
    expect(applyAccountPlanCost(model, { profileId: `${model.provider}:signin` }, { agentDir: "/x" }).cost.input).toBe(
      0,
    );
    expect(storeLoads.calls).toBe(1);
  });
});

describe("a provider on a plan unless declined (Ollama Cloud's shape, operator ruling 2026-09-25)", () => {
  useFixtureCatalogue();
  beforeEach(() => {
    storeLoads.calls = 0;
    storeLoads.store = undefined;
  });
  const DECLINABLE = () => fixtureModel("declinable-default");

  it("keeps every account on the plan until the operator unticks it", () => {
    const model = modelFor(DECLINABLE());
    const provider = model.provider;
    storeLoads.store = storeWith(provider, { unanswered: undefined, marked: "on", declined: "off" });
    // Never asked (an older connection), or answered on: on the plan, at $0.
    expect(applyAccountPlanCost(model, { profileId: `${provider}:unanswered` }, { agentDir: "/x" }).cost.input).toBe(0);
    expect(applyAccountPlanCost(model, { profileId: `${provider}:marked` }, { agentDir: "/x" }).cost.input).toBe(0);
    // Unticked: priced at the row's rate.
    expect(applyAccountPlanCost(model, { profileId: `${provider}:declined` }, { agentDir: "/x" })).toBe(model);
    expect(accountPlanZeroesCost(provider, { metadata: accountPlanMetadata(false) })).toBe(false);
    expect(accountPlanZeroesCost(provider, undefined)).toBe(true);
  });

  it("keeps a key with no stored account (an env key) on the plan, with no store read", () => {
    const model = modelFor(DECLINABLE());
    expect(accountServesOnPlan(model.provider, { profileId: undefined }, { agentDir: "/x" })).toBe(true);
    expect(applyAccountPlanCost(model, { profileId: undefined }, { agentDir: "/x" }).cost.output).toBe(0);
    expect(storeLoads.calls).toBe(0);
  });

  it("prices one account as declined and the next as on the plan, across a failover", () => {
    const model = modelFor(DECLINABLE());
    const store = storeWith(model.provider, { declined: "off", other: undefined });
    const declined = calculateCost(
      applyAccountPlanCost(model, { profileId: `${model.provider}:declined` }, { store }),
      usage(),
    );
    const other = calculateCost(
      applyAccountPlanCost(model, { profileId: `${model.provider}:other` }, { store }),
      usage(),
    );
    expect(declined.total).toBeGreaterThan(0);
    expect(other.total).toBe(0);
  });
});
