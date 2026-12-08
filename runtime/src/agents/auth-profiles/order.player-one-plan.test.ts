// Player One AI (A-1201-11, trust review of #782, P3-1 and the lead's money fix): the plan row sends the in-use plan's
// real model id and is priced at $0, so while a trial plan's model is offered only that plan's account serves Player
// One Trial: not another plan's key. The operator's own key is Player One Provider's, and serves that provider's own
// rows, which a plan no longer touches (T-1207 two extensions).
import { afterEach, describe, expect, it } from "vitest";
import { setPlayerOnePlanIdInUse } from "../providers/player-one-plan-in-use.js";
import { resolveAuthProfileOrder } from "./order.js";
import type { AuthProfileStore } from "./types.js";

const planKey = (planId: string) => ({
  type: "api_key" as const,
  provider: "player-one-trial",
  keyRef: { source: "vault" as const, provider: "player-one", id: `item-${planId}` },
  metadata: { vaultManaged: "player-one-plan-v1", playerOnePlanId: planId },
});

const store: AuthProfileStore = {
  version: 1,
  profiles: {
    "player-one-trial:plan-trial": planKey("trial"),
    "player-one-trial:plan-pro": planKey("pro"),
    "player-one-provider:default": {
      type: "api_key",
      provider: "player-one-provider",
      key: "operator-fixture", // secret-scan-ok: inert fixture
    },
  },
  usageStats: {
    "player-one-trial:plan-pro": { lastUsed: 0 },
    "player-one-trial:plan-trial": { lastUsed: 10 },
    "player-one-provider:default": { lastUsed: 20 },
  },
};

afterEach(() => setPlayerOnePlanIdInUse(undefined));

describe("the account order of Player One Trial with plan accounts", () => {
  it("serves the plan row from the in-use plan's account, never another plan's", () => {
    expect(resolveAuthProfileOrder({ store, provider: "player-one-trial" })).toEqual([
      "player-one-trial:plan-pro",
      "player-one-trial:plan-trial",
    ]);
    setPlayerOnePlanIdInUse("trial");
    expect(resolveAuthProfileOrder({ store, provider: "player-one-trial" })).toEqual(["player-one-trial:plan-trial"]);
    expect(
      resolveAuthProfileOrder({
        store: { ...store, order: { "player-one-trial": ["player-one-trial:plan-pro"] } },
        provider: "player-one-trial",
      }),
    ).toEqual([]);
  });

  // T-1207 two extensions: Player One Provider's own rows stay offered while a plan holds a model, so its order is
  // left as it is and the operator's key keeps serving them.
  it("leaves Player One Provider's order, the operator's own key, as it is while a plan's model is offered", () => {
    setPlayerOnePlanIdInUse("trial");
    expect(resolveAuthProfileOrder({ store, provider: "player-one-provider" })).toEqual([
      "player-one-provider:default",
    ]);
  });
});
