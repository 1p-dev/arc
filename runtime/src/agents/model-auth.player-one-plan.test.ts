// Player One AI (A-1201-11, #782, the lead's money fix): while a plan's model is on offer, the
// player-one-trial/player-one-ai row is served only by the plan's own account. An operator's own Player One Provider key (or any other account of the
// provider that is not the in-use plan's) is never ordered, selected or handed out for it, so a turn priced at $0 never
// runs on a key that bills per use. With no plan account able to serve, the row fails like any row with no account.
// And whenever that key does serve (no plan model on offer), it bills at list price. Against the bundled catalogue.
import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
  PLAYER_ONE_AI_MODEL_ID,
  PLAYER_ONE_PROVIDER_ID,
  PLAYER_ONE_TRIAL_PROVIDER_ID,
} from "../canon/player-one-plans.js";
import { curatedRowsForProvider } from "../catalog/curated-models.js";
import { applyAccountPlanCost } from "./account-plan-cost.js";
import type { AuthProfileStore } from "./auth-profiles.js";
import { resolveAuthProfileOrder } from "./auth-profiles/order.js";
import { selectAuthProfile } from "./auth-profiles/select.js";
import { getApiKeyForModel } from "./model-auth.js";
import { applyPlayerOnePlanModel } from "./providers/player-one-plan-models.js";

/** Player One Trial: the plan row's provider, whose accounts are the (untiered) plans'. */
const TRIAL = PLAYER_ONE_TRIAL_PROVIDER_ID;
/** Player One Provider: the operator's own key, and its own catalogue rows. */
const PROVIDER = PLAYER_ONE_PROVIDER_ID;
const PLAN = `${TRIAL}:plan-trial`;
const OTHER_PLAN = `${TRIAL}:plan-pro`;
const OPERATOR = `${PROVIDER}:default`;
const PLAN_KEY = "fixture-plan-key"; // secret-scan-ok: inert fixture
const OPERATOR_KEY = "fixture-operator-key"; // secret-scan-ok: inert fixture

const planCredential = (planId: string) => ({
  type: "api_key" as const,
  provider: TRIAL,
  key: PLAN_KEY,
  metadata: { vaultManaged: "player-one-plan-v1", playerOnePlanId: planId },
});
const operatorCredential = { type: "api_key" as const, provider: PROVIDER, key: OPERATOR_KEY };

/** The operator's key used least recently, so a plain round robin would pick it first. */
function accounts(withPlan = true): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      ...(withPlan ? { [PLAN]: planCredential("trial"), [OTHER_PLAN]: planCredential("pro") } : {}),
      [OPERATOR]: operatorCredential,
    },
    usageStats: { [OPERATOR]: { lastUsed: 0 }, [OTHER_PLAN]: { lastUsed: 5 }, [PLAN]: { lastUsed: 10 } },
  } as AuthProfileStore;
}

function planRow(): Model<Api> {
  return {
    id: PLAYER_ONE_AI_MODEL_ID,
    name: "Player One AI",
    api: "anthropic-messages",
    provider: TRIAL,
    baseUrl: "https://providers.1p.dev",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 8_192,
  } as Model<Api>;
}

const offerPlanModel = () =>
  applyPlayerOnePlanModel({
    planId: "trial",
    displayName: "Player One AI",
    model: { ref: "anthropic/claude-haiku-5-5", tools: [] },
  });

afterEach(() => {
  applyPlayerOnePlanModel(undefined);
});

describe("the player-one-ai row is served by the plan's account alone", () => {
  it("orders only the in-use plan's account, never the operator's key or another plan's", () => {
    offerPlanModel();
    expect(resolveAuthProfileOrder({ store: accounts(), provider: TRIAL })).toEqual([PLAN]);
    expect(resolveAuthProfileOrder({ store: accounts(), provider: TRIAL, routableFor: "chat" })).toEqual([PLAN]);
    const pinned = { ...accounts(), order: { [TRIAL]: [OPERATOR, PLAN] } } as AuthProfileStore;
    expect(resolveAuthProfileOrder({ store: pinned, provider: TRIAL })).toEqual([PLAN]);
  });

  it("selects the plan's account for the run even when the chat's user pin names the operator's key", () => {
    offerPlanModel();
    const picked = selectAuthProfile({
      store: accounts(),
      provider: TRIAL,
      preferredProfile: OPERATOR,
      preferredSource: "user",
      routableFor: "chat",
    });
    expect(picked.profileId).toBe(PLAN);
    expect(picked.order).toEqual([PLAN]);
  });

  it("hands out the plan's key for the row, and refuses the operator's key even when the run names it", async () => {
    offerPlanModel();
    await expect(
      getApiKeyForModel({ model: planRow(), store: accounts(), allowProviderPlugins: false }),
    ).resolves.toMatchObject({ profileId: PLAN });
    await expect(
      getApiKeyForModel({ model: planRow(), store: accounts(), profileId: OPERATOR, allowProviderPlugins: false }),
    ).rejects.toThrow(/Player One AI/u);
  });

  it("fails like a row with no usable account when no plan account can serve, never falling back to the key", async () => {
    offerPlanModel();
    expect(resolveAuthProfileOrder({ store: accounts(false), provider: TRIAL })).toEqual([]);
    await expect(
      getApiKeyForModel({ model: planRow(), store: accounts(false), allowProviderPlugins: false }),
    ).rejects.toThrow();
  });
});

// Point 2: the plan row is Player One Trial's, so the operator's key never serves it; the key serves Player One
// Provider's own rows, which bill at list price.
describe("the operator's own Player One Provider key", () => {
  // T-1207 two extensions: Player One Provider's rows stay offered while a plan holds a model; the plan row is under
  // player-one-trial, and the operator's key keeps serving its own provider's rows.
  it("keeps its provider's own rows while the plan row is offered under player-one-trial", () => {
    offerPlanModel();
    expect(curatedRowsForProvider(TRIAL).map((row) => row.id)).toEqual([PLAYER_ONE_AI_MODEL_ID]);
    const own = curatedRowsForProvider(PROVIDER).map((row) => row.id);
    expect(own).toContain("claude-haiku-5-5");
    expect(own).not.toContain(PLAYER_ONE_AI_MODEL_ID);
    expect(resolveAuthProfileOrder({ store: accounts(), provider: PROVIDER })).toEqual([OPERATOR]);
  });

  it("serves the provider's rows at list price, never $0", () => {
    const rows = curatedRowsForProvider(PROVIDER);
    expect(rows.some((row) => row.id === PLAYER_ONE_AI_MODEL_ID)).toBe(false);
    expect(resolveAuthProfileOrder({ store: accounts(), provider: PROVIDER })).toContain(OPERATOR);
    for (const row of rows.filter((candidate) => (candidate.cost?.input ?? 0) > 0)) {
      const model = {
        ...planRow(),
        provider: PROVIDER,
        id: row.id,
        name: row.name,
        cost: row.cost!,
      } as Model<Api>;
      expect(applyAccountPlanCost(model, { profileId: OPERATOR }, { store: accounts() }).cost).toEqual(row.cost);
    }
    expect(rows.filter((candidate) => (candidate.cost?.input ?? 0) > 0).length).toBeGreaterThan(0);
  });
});
