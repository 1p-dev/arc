// Player One AI (A-1201-11, trust review of #782, P1-2): a plan account comes with the plan. It is "Included", its
// uses never ask for a billing yes, and the turns it serves cost the customer nothing. Keyed on the plan account's own
// credential (provider and the plan check's marker), never on a base URL or router: an operator's own Player One
// Provider key and a customer's own router keep paying per use. Against the bundled catalogue.
import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { billingPhraseOfRow, phraseCanBill } from "../canon/billing-phrase.js";
import {
  PLAYER_ONE_PLAN_PROFILE_MARKER,
  PLAYER_ONE_PROVIDER_ID,
  PLAYER_ONE_TRIAL_PROVIDER_ID,
} from "../canon/player-one-plans.js";
import { accountServesOnPlan, applyAccountPlanCost } from "./account-plan-cost.js";
import { accountKindForCredential, accountPlanZeroesCost } from "./account-plan-predicate.js";
import type { AuthProfileStore } from "./auth-profiles.js";

// T-1207 two extensions: the trial plan account is Player One Trial's; the operator's own key stays Player One Provider's.
const TRIAL = PLAYER_ONE_TRIAL_PROVIDER_ID;
const P1 = PLAYER_ONE_PROVIDER_ID;
const PLAN_PROFILE = `${TRIAL}:plan-trial`;
const OPERATOR_PROFILE = `${P1}:default`;

/** A plan account's credential as the plan check writes it (`player-one-plans.ts` planCredential). */
const planCredential = {
  type: "api_key" as const,
  provider: TRIAL,
  keyRef: { source: "vault" as const, provider: "player-one", id: "item-1" },
  metadata: {
    vaultCutover: "player-one-vault-v1",
    vaultCutoverMode: "secure",
    vaultManaged: PLAYER_ONE_PLAN_PROFILE_MARKER,
    playerOnePlanId: "trial",
    displayName: "Player One · Free trial",
  },
};
const operatorKey = {
  type: "api_key" as const,
  provider: P1,
  key: "operator-pasted-fixture", // secret-scan-ok: inert fixture
};

const store = {
  version: 1,
  profiles: { [PLAN_PROFILE]: planCredential, [OPERATOR_PROFILE]: operatorKey },
} as unknown as AuthProfileStore;

function pricedModel(provider: string = TRIAL): Model<Api> {
  return {
    id: "player-one-ai",
    name: "Player One AI",
    api: "anthropic-messages",
    provider,
    baseUrl: "https://providers.1p.dev",
    reasoning: true,
    input: ["text"],
    cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
    contextWindow: 200_000,
    maxTokens: 8_192,
  } as Model<Api>;
}

describe("a Player One AI plan account bills as Included", () => {
  it("is an Included account whose uses can never add to a bill", () => {
    const kind = accountKindForCredential(TRIAL, planCredential);
    expect(kind).toBe("included");
    const phrase = billingPhraseOfRow({ accountKind: kind });
    expect(phrase).toBe("included");
    expect(phraseCanBill(phrase)).toBe(false);
  });

  it("costs nothing per token: the turn it serves is priced at zero and the run records it as on the plan", () => {
    expect(accountPlanZeroesCost(TRIAL, planCredential)).toBe(true);
    expect(accountServesOnPlan(TRIAL, { profileId: PLAN_PROFILE }, { store })).toBe(true);
    expect(applyAccountPlanCost(pricedModel(), { profileId: PLAN_PROFILE }, { store }).cost).toEqual({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });
});

describe("only the plan account: never a base URL, a router or a marker on another account", () => {
  it("keeps an operator's own Player One Provider key paying per use, priced as listed", () => {
    expect(accountKindForCredential(P1, operatorKey)).toBe("api");
    expect(accountPlanZeroesCost(P1, operatorKey)).toBe(false);
    expect(applyAccountPlanCost(pricedModel(P1), { profileId: OPERATOR_PROFILE }, { store }).cost.input).toBe(1);
  });

  it("keeps a customer's router key paying per use, even one carrying the plan's marker", () => {
    const routerKey = { ...planCredential, provider: "cliproxy" };
    expect(accountKindForCredential("cliproxy", routerKey)).not.toBe("included");
    expect(accountPlanZeroesCost("cliproxy", routerKey)).toBe(false);
  });

  it("takes no credential with a malformed plan id or another marker for a plan's", () => {
    const badId = { ...planCredential, metadata: { ...planCredential.metadata, playerOnePlanId: "../x" } };
    const otherMarker = { ...planCredential, metadata: { ...planCredential.metadata, vaultManaged: "x" } };
    expect(accountKindForCredential(TRIAL, badId)).toBe("api");
    expect(accountKindForCredential(TRIAL, otherMarker)).toBe("api");
  });
});
